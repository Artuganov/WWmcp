import { z } from "zod";
import { oneCGet, oneCServicePost } from "../client.js";
import { refKeySchema } from "../validation.js";

/**
 * Кнопки импортного приобретения 1С УТ — «Заполнить по документам» и «Заполнить ГТД» (ТЗ insider 10484, п. 2.1:
 * «эти же функции публикуются как два инструмента aprovodka, чтобы Claude запускал то же самое, что и бухгалтер»).
 *
 * HTTP-сервис расширения ЛП_ЗаполнениеПТиУ (ONEC_LPZ_SERVICE, по умолчанию /hs/lpzfill):
 *   POST /run {action, ref|number(+date), dt_number, force, detail, wait} — фоновое задание, ждёт до wait секунд;
 *   GET  /job?id=…&wait=… — результат, если первый вызов вернул state=running.
 * Ответ — тот же результат, что видит бухгалтер в окне предпросмотра (ошибка 1С полным текстом, предупреждения,
 * итоги/контрольные равенства, несопоставленные строки, протокол). Исходник — new_tetrapak/app/1с/ЗаполнениеПТиУ.
 */

const purchaseLocator = {
  ref_key: refKeySchema.optional().describe("Ref_Key приобретения (Document_ПриобретениеТоваровУслуг). Либо number."),
  number: z.string().min(1).optional().describe("Номер приобретения, например EX00-000063 (номера повторяются по годам — добавьте date)."),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Дата приобретения YYYY-MM-DD — вместе с number."),
  detail: z.enum(["summary", "full"]).optional().default("summary")
    .describe("summary — итоги, контроль, расхождения, протокол без построчных записей; full — ещё все строки."),
  job_id: z.string().uuid().optional()
    .describe("Забрать результат ранее запущенного задания (ответ был state=running). Остальные параметры не нужны."),
};

export const fillPurchaseByDocumentsSchema = z.object({
  ...purchaseLocator,
  mode: z.enum(["preview", "fill"]).optional().default("preview")
    .describe("preview — только разбор и подбор строк заказов (ничего не пишет); fill — заполнить товары и записать черновик (без проведения)."),
});

export const fillCustomsDeclarationSchema = z.object({
  ...purchaseLocator,
  mode: z.enum(["preview", "check", "write"]).optional().default("preview")
    .describe("preview — найти ДТ, разнести строки, контрольные равенства (ничего не пишет); check — записать в транзакции, " +
      "проверить заполнение декларации и откатить; write — создать/перезаполнить непроведённую декларацию."),
  dt_number: z.string().optional().describe("Номер ДТ (10418010/241126/5282201), если по инвойсу нашлось несколько или ни одной."),
  force: z.boolean().optional().default(false)
    .describe("write при предупреждениях/нарушенных равенствах — только если человек посмотрел preview и согласился."),
});

function lpzService(): string {
  const raw = process.env["ONEC_LPZ_SERVICE"]?.trim() || "/hs/lpzfill";
  return "/" + raw.replace(/^\/+|\/+$/g, "");
}

type Locator = { ref_key?: string; number?: string; date?: string; detail?: string; job_id?: string };

async function run(action: string, p: Locator, extra: Record<string, unknown> = {}): Promise<string> {
  if (p.job_id) {
    const r = await oneCGet(`${lpzService()}/job?id=${encodeURIComponent(p.job_id)}&wait=50`, { timeout: 120_000 });
    return JSON.stringify(r);
  }
  if (!p.ref_key && !p.number) {
    throw new Error("Укажите ref_key или number (+date) приобретения");
  }
  const body = {
    action,
    ref: p.ref_key ?? "",
    number: p.number ?? "",
    date: p.date ?? "",
    detail: p.detail ?? "summary",
    wait: 50,
    ...extra,
  };
  const r = await oneCServicePost(`${lpzService()}/run`, body, 120_000);
  return JSON.stringify(r);
}

export async function handleFillPurchaseByDocuments(p: z.infer<typeof fillPurchaseByDocumentsSchema>): Promise<string> {
  return run(p.mode === "fill" ? "docs_fill" : "docs_preview", p);
}

export async function handleFillCustomsDeclaration(p: z.infer<typeof fillCustomsDeclarationSchema>): Promise<string> {
  const action = p.mode === "write" ? "gtd_write" : p.mode === "check" ? "gtd_check" : "gtd_preview";
  return run(action, p, { dt_number: p.dt_number ?? "", force: p.force ?? false });
}
