import { z } from "zod";
import { oneCServicePost } from "../client.js";
import { refKeySchema } from "../validation.js";

/**
 * Отправка запроса КП поставщикам (Document_ЗапросКоммерческихПредложенийПоставщиков) — №10398.
 *
 * Запись/проведение документа по OData рассылку не запускает: письма участникам уходят по кнопке формы.
 * Тот же путь снаружи — HTTP-сервис расширения RFQ (ONEC_RFQ_SERVICE, по умолчанию /hs/rfqsend/send):
 * RFQ_СинхронизацияСайт.ОтправитьЗапросКПБезФормы — портал, штатное исходящее письмо по шаблону запроса
 * (тег [RfQ #EX00-…] в теме), статусы и дата отправки в строках получателей. Уже отправленным повторно не шлёт.
 * Исходник сервиса — new_tetrapak/app/1с/RFQ/src/HTTPServices/RFQ_Отправка.
 */
export const sendRfqSchema = z.object({
  ref_key: refKeySchema.optional().describe("Ref_Key запроса КП (GUID). Либо number."),
  number: z.string().min(1).optional().describe("Номер запроса КП, например EX00-000098 — если ref_key неизвестен."),
  recipients: z.array(z.string().min(1)).optional()
    .describe("RFQ_ИдентификаторПолучателя строк списка получателей. Пусто — всем, кому ещё не отправлено."),
  dry_run: z.boolean().optional().default(false)
    .describe("true — ничего не отправлять, только показать, кому ушло бы (would_send) и текущие статусы."),
});

function rfqService(): string {
  const raw = process.env["ONEC_RFQ_SERVICE"]?.trim() || "/hs/rfqsend/send";
  return "/" + raw.replace(/^\/+|\/+$/g, "");
}

export async function handleSendRfq(params: z.infer<typeof sendRfqSchema>): Promise<string> {
  if (!params.ref_key && !params.number) {
    throw new Error("Укажите ref_key или number запроса КП");
  }
  const body = {
    ref: params.ref_key ?? "",
    number: params.number ?? "",
    recipients: params.recipients ?? [],
    dry_run: params.dry_run ?? false,
  };
  // отправка писем с вложением идёт дольше обычного запроса — 3 минуты
  const result = await oneCServicePost(rfqService(), body, 180_000);
  return JSON.stringify(result);
}
