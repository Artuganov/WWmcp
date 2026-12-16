import { z } from "zod";
import { oneCGet, oneCServicePost } from "../client.js";

/**
 * «Загрузи выписку через ДиректБанк» из чата (insider 10518 / #qg7oh).
 *
 * HTTP-сервис расширения 1С «БанковскиеВыписки» (ONEC_BANK_SERVICE, по умолчанию /hs/lpbank), модуль БВ_ДиректБанк:
 *   POST /run {action: start|sms, date_from, date_to, banks[], include_currency, dry_run, code|codes, wait}
 *   GET  /job?id=…&wait=… — результат, если первый вызов вернул state=running.
 * Только 1С:ДиректБанк (прямое соединение по логину/паролю). Пароль банка в чат не передаётся: человек один раз
 * сохраняет его в 1С кнопкой «Пароль банка для Claude» (один на настройку обмена, общий для всех пользователей). Код из SMS
 * передаётся этим инструментом и в журнал аудита пишется маской (ключи sms_code/sms_codes/codes — audit.ts SECRET_KEY_RE).
 * Документы создаются БЕЗ проведения, автор — пользователь 1С, под которым идёт вызов. Исходник —
 * new_tetrapak/app/1с/БанковскиеВыписки.
 */

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const bankStatementsStartSchema = z.object({
  date_from: DATE.optional()
    .describe("Начало периода YYYY-MM-DD. По умолчанию — с даты последней загруженной выписки по каждому счёту."),
  date_to: DATE.optional().describe("Конец периода YYYY-MM-DD. По умолчанию — сегодня."),
  banks: z.array(z.string().regex(/^\d{9}$/)).optional()
    .describe("БИК банков, если нужны не все (по умолчанию — все действующие настройки ДиректБанка)."),
  include_currency: z.boolean().optional().default(false)
    .describe("Запрашивать и валютные счета (по умолчанию пропускаются: Райффайзен, ВТБ, Модульбанк валютные выписки через ДиректБанк не отдают)."),
  dry_run: z.boolean().optional().default(false)
    .describe("Только показать, что настроено (банки, счета, период, сохранён ли пароль). В банк ничего не отправляется, SMS не приходит."),
  job_id: z.string().uuid().optional()
    .describe("Забрать результат ранее запущенного задания (ответ был state=running). Остальные параметры не нужны."),
});

export const bankStatementsSmsSchema = z.object({
  sms_code: z.string().regex(/^\s*[0-9A-Za-z-]{3,12}\s*$/).optional()
    .describe("Код из SMS, если код ждёт один банк."),
  codes: z.record(z.string().regex(/^\d{9}$/), z.string().regex(/^\s*[0-9A-Za-z-]{3,12}\s*$/)).optional()
    .describe("Коды из SMS по БИК банка: {\"044525411\": \"123456\"} — если код ждут несколько банков."),
  job_id: z.string().uuid().optional()
    .describe("Только чтобы забрать результат задания bank_statements_sms, вернувшего state=running (без кода). "
      + "С кодом job_id не нужен и игнорируется: код всегда уходит в банк."),
});

function bankService(): string {
  const raw = process.env["ONEC_BANK_SERVICE"]?.trim() || "/hs/lpbank";
  return "/" + raw.replace(/^\/+|\/+$/g, "");
}

export const listBankAccountsSchema = z.object({
  include_closed: z.boolean().optional().default(false).describe("Показать и закрытые счета."),
});

export const getBankSyncStatusSchema = z.object({
  job_id: z.string().uuid().describe("job_id из ответа bank_statements_start / bank_statements_sms."),
});

/** Счета банков организаций со способом обмена (directbank / file), датой последней выписки, SMS и паролем. Только чтение. */
export async function handleListBankAccounts(p: z.infer<typeof listBankAccountsSchema>): Promise<string> {
  const r = await oneCGet(`${bankService()}/accounts${p.include_closed ? "?all=1" : ""}`, { timeout: 60_000 });
  return JSON.stringify(r);
}

export async function handleGetBankSyncStatus(p: z.infer<typeof getBankSyncStatusSchema>): Promise<string> {
  return job(p.job_id);
}

async function job(jobId: string): Promise<string> {
  const r = await oneCGet(`${bankService()}/job?id=${encodeURIComponent(jobId)}&wait=50`, { timeout: 120_000 });
  return JSON.stringify(r);
}

export async function handleBankStatementsStart(p: z.infer<typeof bankStatementsStartSchema>): Promise<string> {
  if (p.job_id) return job(p.job_id);
  const body: Record<string, unknown> = {
    action: "start",
    date_from: p.date_from ?? "",
    date_to: p.date_to ?? "",
    banks: p.banks ?? [],
    include_currency: p.include_currency ?? false,
    dry_run: p.dry_run ?? false,
    wait: 50,
  };
  const r = await oneCServicePost(`${bankService()}/run`, body, 120_000);
  return JSON.stringify(r);
}

export async function handleBankStatementsSms(p: z.infer<typeof bankStatementsSmsSchema>): Promise<string> {
  const code = p.sms_code?.trim() ?? "";
  const codes: Record<string, string> = {};
  for (const [bic, c] of Object.entries(p.codes ?? {})) codes[bic] = c.trim();
  const hasCode = !!code || Object.keys(codes).length > 0;
  // 10518 (#qo4to): 14.12 агент прислал код вместе с job_id задания start — код молча терялся (вернули старый
  // результат «ждёт SMS»). Есть код — отправляем его в банк; job_id без кода — только забрать результат.
  if (!hasCode && p.job_id) return job(p.job_id);
  if (!hasCode) {
    throw new Error("Передайте sms_code (если код ждёт один банк) или codes {БИК: код}");
  }
  // ключи sms_* маскируются в журнале аудита (audit.ts SECRET_KEY_RE)
  const body = { action: "sms", sms_code: code, sms_codes: codes, wait: 50 };
  const r = await oneCServicePost(`${bankService()}/run`, body, 120_000);
  return JSON.stringify(r);
}
