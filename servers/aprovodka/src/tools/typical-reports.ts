/**
 * Типовые отчёты 1С через HTTP-сервис расширения (insider 10506, этап 3):
 *   GET  {ONEC_REPORTS_SERVICE}/reports/list[?search=|?report=]  — отчёты и (для одного) варианты, параметры, поля отбора;
 *   POST {ONEC_REPORTS_SERVICE}/reports/run                      — сформировать отчёт штатно (СкомпоноватьРезультат).
 * Выполняется под пользователем 1С вызывающего (токен доступа, lib/onec-auth.ts): права и RLS — его.
 * Ответ rows — ячейки табличного документа построчно (лимит max_rows, флаг truncated); xlsx — файлом по ссылке
 * (temp-downloads бэкенда, как export_attached_files), байты в контекст модели не идут.
 */

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { oneCGet, oneCServiceRead } from "../client.js";
import { currentAuditCtx } from "../lib/audit.js";

function service(): string {
  const raw = process.env["ONEC_REPORTS_SERVICE"]?.trim() || "/hs/aprovodka";
  return "/" + raw.replace(/^\/+|\/+$/g, "");
}

/** Отчёт формируется дольше обычного запроса — свой таймаут (ТЗ 10506: 10 минут). */
function runTimeout(): number {
  const n = Number(process.env["ONEC_REPORT_TIMEOUT_MS"]);
  return Number.isFinite(n) && n >= 15_000 ? n : 600_000;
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
  wait_seconds: z
    .number()
    .int()
    .min(0)
    .max(110)
    .optional()
    .describe(
      "Сколько секунд ждать результат в этом вызове (по умолчанию 25). Не успел — ответ status=running и job_id, " +
        "результат забрать get_report_result(job_id). Отчёт формируется в 1С до 10 минут.",
    ),
});

export const getReportResultSchema = z.object({
  job_id: z.string().describe("job_id из ответа run_report (status=running)"),
  wait_seconds: z.number().int().min(0).max(110).optional().describe("Подождать готовности до N секунд (по умолчанию 25)"),
});

const UPLOAD_URL = () => process.env["EXPORT_UPLOAD_URL"]?.trim() || "https://parts.mrkt.ru/api/temp-downloads";

// ──────────────────────────────────────────────────────────────
// Долгие отчёты: job_id (ТЗ 10506, 3.1/3.2)
// ──────────────────────────────────────────────────────────────
//
// Запрос в 1С идёт как обычно (POST /reports/run под пользователем вызывающего, таймаут до 10 минут),
// но клиент ждёт не дольше wait_seconds: шлюз и claude.ai рвут вызов через 1–2 минуты. Не успели —
// отдаём job_id, результат держим в памяти процесса до 30 минут после готовности. Забрать может только
// тот же пользователь (по журналу аудита — user из шлюза). Перезапуск контейнера задания теряет.

interface ReportJob {
  id: string;
  owner: string;
  report: string;
  started: number;
  finished: number | null;
  result: string | null;
  error: string | null;
  promise: Promise<void>;
}

const jobs = new Map<string, ReportJob>();
const JOB_TTL_MS = 30 * 60_000;
const MAX_RUNNING = 10;

function waitMs(s: number | undefined): number {
  return (s === undefined ? 25 : s) * 1000;
}

function gcJobs(): void {
  const now = Date.now();
  for (const [id, j] of jobs) if (j.finished && now - j.finished > JOB_TTL_MS) jobs.delete(id);
}

function jobOwner(): string {
  return currentAuditCtx()?.user ?? "direct";
}

async function waitJob(j: ReportJob, ms: number): Promise<void> {
  if (j.finished || ms <= 0) return;
  let t: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([j.promise, new Promise<void>((r) => (t = setTimeout(r, ms)))]);
  if (t) clearTimeout(t);
}

function jobAnswer(j: ReportJob): string {
  if (!j.finished) {
    return JSON.stringify({
      ok: true,
      status: "running",
      job_id: j.id,
      report: j.report,
      elapsed_s: Math.round((Date.now() - j.started) / 1000),
      hint: "Отчёт ещё формируется в 1С. Вызовите get_report_result(job_id) через 20–60 секунд.",
    });
  }
  jobs.delete(j.id);
  if (j.error !== null) throw new Error(j.error);
  return j.result ?? "null";
}

/** Сбросить задания (тесты). */
export function resetReportJobs(): void {
  jobs.clear();
}

export async function handleRunReport(params: z.infer<typeof runReportSchema>): Promise<string> {
  gcJobs();
  const running = [...jobs.values()].filter((j) => !j.finished).length;
  if (running >= MAX_RUNNING) {
    throw new Error(`Уже формируется ${running} отчётов — дождитесь их (get_report_result) и повторите.`);
  }
  const { wait_seconds, ...body } = params;
  const j: ReportJob = {
    id: randomUUID(),
    owner: jobOwner(),
    report: params.report,
    started: Date.now(),
    finished: null,
    result: null,
    error: null,
    promise: Promise.resolve(),
  };
  j.promise = runReportNow(body)
    .then((r) => {
      j.result = r;
    })
    .catch((e: unknown) => {
      j.error = e instanceof Error ? e.message : String(e);
    })
    .finally(() => {
      j.finished = Date.now();
    });
  jobs.set(j.id, j);
  await waitJob(j, waitMs(wait_seconds));
  return jobAnswer(j);
}

export async function handleGetReportResult(params: z.infer<typeof getReportResultSchema>): Promise<string> {
  gcJobs();
  const j = jobs.get(params.job_id);
  if (!j || j.owner !== jobOwner()) {
    throw new Error(
      `Задание ${params.job_id} не найдено: результат уже забран, прошло больше 30 минут, сервер перезапускался ` +
        "или это задание другого пользователя. Сформируйте отчёт заново (run_report).",
    );
  }
  await waitJob(j, waitMs(params.wait_seconds));
  return jobAnswer(j);
}

async function runReportNow(params: Omit<z.infer<typeof runReportSchema>, "wait_seconds">): Promise<string> {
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
