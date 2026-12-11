/**
 * Типовые отчёты 1С через HTTP-сервис расширения (insider 10506, этап 3):
 *   GET  {ONEC_REPORTS_SERVICE}/reports/list[?search=|?report=]  — отчёты и (для одного) варианты, параметры, поля отбора;
 *   POST {ONEC_REPORTS_SERVICE}/reports/run                      — сформировать отчёт штатно (СкомпоноватьРезультат).
 * Выполняется под пользователем 1С вызывающего (токен доступа, lib/onec-auth.ts): права и RLS — его.
 * Ответ rows — ячейки табличного документа построчно (лимит max_rows, флаг truncated); xlsx — файлом по ссылке
 * (temp-downloads бэкенда, как export_attached_files), байты в контекст модели не идут.
 */

import { z } from "zod";
import { oneCGet, oneCServiceRead } from "../client.js";

function service(): string {
  const raw = process.env["ONEC_REPORTS_SERVICE"]?.trim() || "/hs/aprovodka";
  return "/" + raw.replace(/^\/+|\/+$/g, "");
}

/** Отчёт формируется дольше обычного запроса — свой таймаут. */
function runTimeout(): number {
  const n = Number(process.env["ONEC_REPORT_TIMEOUT_MS"]);
  return Number.isFinite(n) && n >= 15_000 ? n : 300_000;
}

export const listReportsSchema = z.object({
  search: z.string().optional().describe("Часть имени или названия отчёта: «расчет», «ВедомостьРасчетовСКлиентами», «остатки»"),
  report: z
    .string()
    .optional()
    .describe("Имя отчёта (из списка) — вернуть его варианты, параметры (имя, тип, обязательность) и поля отбора"),
});

export async function handleListReports(params: z.infer<typeof listReportsSchema>): Promise<string> {
  const q = new URLSearchParams();
  if (params.report) q.set("report", params.report);
  else if (params.search) q.set("search", params.search);
  const qs = q.toString();
  const res = await oneCGet(`${service()}/reports/list${qs ? "?" + qs : ""}`, { timeout: 120_000 });
  return JSON.stringify(res);
}

const filterSchema = z.object({
  field: z.string().describe("Поле отбора, например «Партнер», «Контрагент», «Организация», «Номенклатура»"),
  comparison: z
    .string()
    .optional()
    .describe("=, <>, >, >=, <, <=, in, in_hierarchy, contains, filled, not_filled (по умолчанию =)"),
  value: z
    .union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()]))])
    .optional()
    .describe("Значение: для ссылок — Ref_Key (GUID), ИНН или точное наименование; для in — массив"),
});

export const runReportSchema = z.object({
  report: z.string().describe("Имя отчёта (list_reports), например ВедомостьРасчетовСКлиентами"),
  variant: z.string().optional().describe("Ключ варианта из list_reports(report=…).variants; пусто — настройки по умолчанию"),
  period: z
    .object({
      from: z.string().optional().describe("Начало, YYYY-MM-DD"),
      to: z.string().optional().describe("Конец, YYYY-MM-DD (включительно)"),
      date: z.string().optional().describe("На дату (для остатков), YYYY-MM-DD"),
    })
    .optional(),
  params: z.record(z.string(), z.unknown()).optional().describe("Параметры отчёта по имени (list_reports → parameters)"),
  filters: z.array(filterSchema).optional(),
  max_rows: z.number().int().min(1).max(20000).optional().describe("Лимит строк ответа (по умолчанию 2000)"),
  format: z.enum(["rows", "xlsx"]).optional().describe("rows — строки ячеек (JSON); xlsx — файл по ссылке на час"),
});

const UPLOAD_URL = () => process.env["EXPORT_UPLOAD_URL"]?.trim() || "https://parts.mrkt.ru/api/temp-downloads";

export async function handleRunReport(params: z.infer<typeof runReportSchema>): Promise<string> {
  const res = (await oneCServiceRead(`${service()}/reports/run`, params, runTimeout())) as Record<string, unknown> | null;
  if (!res || res["ok"] !== true || params.format !== "xlsx") return JSON.stringify(res);

  const b64 = res["content_base64"];
  delete res["content_base64"];
  const token = process.env["EXPORT_UPLOAD_TOKEN"]?.trim();
  if (typeof b64 !== "string" || !b64) return JSON.stringify({ ...res, ok: false, error: "1С не вернула файл xlsx" });
  if (!token) return JSON.stringify({ ...res, ok: false, error: "Выгрузка ссылками не настроена (EXPORT_UPLOAD_TOKEN)" });

  const name = `${params.report}${params.variant ? "-" + params.variant : ""}.xlsx`;
  const up = await fetch(UPLOAD_URL(), {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Export-Token": token },
    body: JSON.stringify({ name, content_base64: b64, source: "1c", note: `Отчёт ${String(res["title"] ?? params.report)}` }),
  });
  const text = await up.text();
  if (!up.ok) return JSON.stringify({ ...res, ok: false, error: `Бэкенд ответил ${up.status}: ${text.slice(0, 200)}` });
  const body = JSON.parse(text) as Record<string, unknown>;
  return JSON.stringify({ ...res, file: name, url: body["url"] ?? null, expires_at: body["expires_at"] ?? null });
}
