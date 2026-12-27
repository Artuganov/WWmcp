/**
 * Журнал регистрации 1С (только чтение) через HTTP-сервис расширения MCP_Файлы: POST {service}/eventlog
 * (insider #q25l0). Через OData журнала нет; 1С выгружает его штатным ВыгрузитьЖурналРегистрации
 * (в привилегированном режиме — у пользователей по токену права «Журнал регистрации» обычно нет).
 *
 * Время — программы (МСК, как в интерфейсе 1С); 1С сама пересчитывает его во время сервера журнала.
 * Окно — не больше 7 дней, по умолчанию последние 24 часа; записи от новых к старым, limit до 1000.
 * Журнал большой (сотни записей в минуту — фоновые задания, транзакции), поэтому сужайте отбором и окном.
 */

import { z } from "zod";
import { oneCServicePost } from "../client.js";
import { normaliseObjectType } from "./interactions.js";

function service(): string {
  const raw = process.env["ONEC_REPORTS_SERVICE"]?.trim() || "/hs/aprovodka";
  return "/" + raw.replace(/^\/+|\/+$/g, "");
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/;
export const MAX_WINDOW_DAYS = 7;

export const getEventLogSchema = z.object({
  date_from: z.string().regex(DATE, "ГГГГ-ММ-ДД или ГГГГ-ММ-ДДTчч:мм:сс").optional()
    .describe("Начало, время МСК (как в 1С). По умолчанию — date_to минус 24 часа"),
  date_to: z.string().regex(DATE, "ГГГГ-ММ-ДД или ГГГГ-ММ-ДДTчч:мм:сс").optional()
    .describe("Конец, время МСК; дата без времени — до конца дня. По умолчанию — сейчас. Окно не больше 7 дней"),
  user: z.string().optional().describe("Имя пользователя информационной базы, как в списке пользователей 1С"),
  event: z.string().optional().describe(
    "Событие: _$Data$_.New / .Update / .Delete / .Post / .Unpost, _$Session$_.Start / .Authentication / .AuthenticationError, " +
      "_$Job$_.Start / .Finish / .Fail, _$InfoBase$_.ConfigUpdate и т.п.",
  ),
  metadata: z.string().optional().describe("Объект метаданных: Документ.ЗаказКлиента или Document_ЗаказКлиента"),
  data_type: z.string().optional().describe("Тип объекта для data_ref: Document_ЗаказКлиента, Catalog_Партнеры…"),
  data_ref: z.string().regex(GUID, "GUID").optional().describe("Ref_Key конкретного объекта — его история изменений"),
  level: z.enum(["Ошибка", "Предупреждение", "Информация", "Примечание", "Error", "Warning", "Information", "Note"])
    .optional().describe("Уровень события"),
  application: z.string().optional().describe(
    "Приложение: 1CV8C (тонкий клиент), WebClient, COMConnection, BackgroundJob, HTTPServiceConnection, ODataConnection, Designer…",
  ),
  comment_contains: z.string().optional().describe("Подстрока в комментарии события (без учёта регистра)"),
  limit: z.number().int().min(1).max(1000).optional().describe("Сколько записей вернуть, по умолчанию 200, максимум 1000"),
});

export type GetEventLogParams = z.infer<typeof getEventLogSchema>;

/** «2026-12-27» → дата; «…T10:00» → с секундами. Для проверки окна до вызова 1С. */
function parse(value: string, endOfDay: boolean): Date {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return new Date(value + (endOfDay ? "T23:59:59Z" : "T00:00:00Z"));
  return new Date((value.length === 16 ? value + ":00" : value) + "Z");
}

export async function handleGetEventLog(p: GetEventLogParams): Promise<string> {
  if (p.data_ref && !p.data_type) throw new Error("Для data_ref нужен data_type (например Document_ЗаказКлиента)");
  if (p.date_from && p.date_to) {
    const from = parse(p.date_from, false);
    const to = parse(p.date_to, true);
    if (from > to) throw new Error("date_from позже date_to");
    if (to.getTime() - from.getTime() > MAX_WINDOW_DAYS * 86_400_000) {
      throw new Error(`Окно больше ${MAX_WINDOW_DAYS} дней — сузьте date_from/date_to`);
    }
  }
  const body: Record<string, unknown> = {};
  for (const k of ["date_from", "date_to", "user", "event", "metadata", "level", "application", "comment_contains"] as const) {
    const v = p[k];
    if (typeof v === "string" && v.trim() !== "") body[k] = v.trim();
  }
  if (p.data_ref) {
    body["data_ref"] = p.data_ref.toLowerCase();
    body["data_type"] = normaliseObjectType(p.data_type || "", "Document_");
  }
  body["limit"] = p.limit ?? 200;
  const r = await oneCServicePost(`${service()}/eventlog`, body, 120_000);
  return JSON.stringify(r);
}
