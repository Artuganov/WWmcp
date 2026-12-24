/**
 * Журнал аудита ВСЕХ вызовов инструментов (insider 10506, этап 1).
 *
 * write-safety.ts пишет только события записи (attempt / executed / preview …) и не
 * знает, кто вызвал. Здесь — обёртка над каждым tools/call: одна строка `kind: "call"`
 * на вызов (кто, клиент, инструмент, аргументы без секретов, статус, длительность,
 * размер ответа, что записано в 1С). События write-safety ложатся в тот же файл
 * (`kind: "write_event"`) с тем же request_id — цепочка preview → approved → executed
 * восстанавливается фильтром по request_id / op_hash.
 *
 * Кто вызвал. aprovodka видит одного клиента — шлюз mcp-gate (*.mcp.letspack.ru),
 * который сам авторизует пользователя (OAuth MS365) и кладёт личность в
 * `params._meta` каждого tools/call (ключи META_* ниже). Пользователь подделать их
 * не может: шлюз строит _meta сам, а порты aprovodka открыты только шлюзу и хосту.
 * Без шлюза (stdio, локальный запуск) user = "direct:<ONEC_AUDIT_ACTOR|ONEC_LOGIN>".
 *
 * Конфигурация (всё опционально; без ONEC_AUDIT_DIR журнал выключен, поведение прежнее):
 *   ONEC_AUDIT_DIR            каталог журнала: audit-YYYY-MM-DD.jsonl (UTC), файлы 0600.
 *   ONEC_AUDIT_SERVER         метка базы в строках: ut | bp | zup (по умолчанию "1c").
 *   ONEC_ALERT_WEBHOOK        URL для алертов: POST form-urlencoded `message=<текст>` + поля
 *                             type, server, user, user_id, agent, tool (релей telegram.letspack.ru
 *                             понимает только message; бэкенд insider /api/mcp/gate/aprovodka-alert
 *                             по полям собирает текст и шлёт в технический канал Telegram).
 *   ONEC_ALERT_WEBHOOK_SECRET если задан — уходит заголовком X-MCP-Secret (бэкенд сверяет с секретом
 *                             aprovodka из реестра MCP). На чужой URL секрет не задавать.
 *   ONEC_ALERT_DEDUP_MIN      одинаковый алерт (тип + пользователь) не чаще раза в N минут (по умолчанию 10).
 *   ONEC_ALERT_BURST_WRITES   порог «всплеска»: больше N пишущих вызовов за 10 минут
 *                             от одного пользователя → алерт (по умолчанию 50).
 *   ONEC_ALERT_PREFIX         префикс текста алерта (по умолчанию "aprovodka <server>").
 *
 * Fail-closed: перед пишущим инструментом в журнал пишется строка `phase: "start"`;
 * не записалась — инструмент не выполняется. Чтение при сбое журнала выполняется,
 * но уходит алерт. Каждая операция записи внутри инструмента дополнительно проходит
 * через appendAudit в write-safety (тоже fail-closed).
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** Ключи _meta, которые проставляет mcp-gate. */
export const META_USER = "ru.letspack/user";
export const META_USER_ID = "ru.letspack/user_id";
export const META_CLIENT = "ru.letspack/client";
export const META_REQUEST_ID = "ru.letspack/request_id";
export const META_SESSION = "ru.letspack/session";
export const META_ADMIN = "ru.letspack/admin";
export const META_LEVEL = "ru.letspack/level";
/**
 * Имя пользователя ИБ 1С, под которым выполнить вызов (ИИ-агент: «Агент продаж»). Шлюз ставит
 * его только агентам; без ключа — сервисная учётка ONEC_LOGIN, как раньше. См. lib/onec-auth.ts.
 */
export const META_ONEC_USER = "ru.letspack/onec_user";
/**
 * Логин MS365 человека (UPN), пришедшего через шлюз. Если задан — запрос идёт под его пользователем 1С
 * по токену доступа (sub = UPN, пользователь находится по ключу сопоставления эмитента ONEC_JWT_PEOPLE_ISSUER).
 */
export const META_ONEC_LOGIN = "ru.letspack/onec_login";
/** Код ИИ-агента (sales, purchasing) — агенту нельзя проводить, удалять и ставить пометку удаления. */
export const META_AGENT = "ru.letspack/agent";

export type AuditStatus = "ok" | "error" | "denied" | "approval_required";

export interface WriteNote {
  method: string;
  entity: string | null;
  ref_key: string | null;
  action: string | null;
  op_hash: string;
  fields?: string[];
  before?: unknown;
  after?: unknown;
}

export interface AuditCtx {
  request_id: string;
  session_id: string | null;
  user: string;
  user_id: string | null;
  admin: boolean;
  client: string | null;
  tool: string;
  writes: WriteNote[];
  /** Пользователь ИБ, под которым идёт вызов (null — сервисная учётка). */
  onec_user: string | null;
  /** Код ИИ-агента или null. */
  agent: string | null;
  /** UPN человека для входа в 1С по токену (null — не переключён, сервисная учётка). */
  onec_login: string | null;
}

const als = new AsyncLocalStorage<AuditCtx>();

export function currentAuditCtx(): AuditCtx | undefined {
  return als.getStore();
}

export function auditDir(): string | null {
  const d = (process.env["ONEC_AUDIT_DIR"] ?? "").trim();
  return d ? d : null;
}

export function auditEnabled(): boolean {
  return auditDir() !== null;
}

function serverLabel(): string {
  return (process.env["ONEC_AUDIT_SERVER"] ?? "").trim() || "1c";
}

function serviceLogin(): string {
  return (
    process.env["ONEC_AUDIT_ACTOR"] ??
    process.env["ONEC_LOGIN"] ??
    process.env["1C_LOGIN"] ??
    "unknown"
  );
}

// ──────────────────────────────────────────────────────────────
// Маскирование аргументов
// ──────────────────────────────────────────────────────────────

// sms|otp — коды из SMS (bank_statements_sms: sms_code, codes/sms_codes), #qg7oh
const SECRET_KEY_RE = /(pass(word)?|пароль|secret|token|authorization|api[_-]?key|cookie|credential|sms|otp|^codes$)/i;
/** Ключи, в которых лежит содержимое файла — пишем только размер и sha256. */
const CONTENT_KEY_RE = /(base64|content|file_data|data_url|bytes|binary)$/i;
const BASE64_RE = /^[A-Za-z0-9+/=\r\n]+$/;
const MAX_STR = 2000;
const MAX_ARR = 50;

function digest(s: string): { bytes: number; sha256: string } {
  const buf = Buffer.from(s, "utf8");
  return { bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex") };
}

/**
 * Аргументы в журнал: секреты → "***", содержимое файлов / base64 → {omitted, bytes, sha256},
 * длинные строки обрезаются, массивы — первые 50 элементов + счётчик.
 */
export function sanitizeForAudit(v: unknown, key = "", depth = 0): unknown {
  if (depth > 8) return "[depth]";
  if (v === null || v === undefined) return v ?? null;
  // секретный ключ с вложенным объектом (codes {БИК: код}) — маскируем целиком
  if (key && typeof v === "object" && SECRET_KEY_RE.test(key)) return "***";
  if (typeof v === "string") {
    if (key && SECRET_KEY_RE.test(key)) return "***";
    if ((key && CONTENT_KEY_RE.test(key) && v.length > 64) || (v.length > 256 && BASE64_RE.test(v))) {
      return { omitted: "content", ...digest(v) };
    }
    if (v.startsWith("data:") && v.length > 64) return { omitted: "data_url", ...digest(v) };
    if (v.length > MAX_STR) return { truncated: v.slice(0, 300), ...digest(v) };
    return v;
  }
  if (typeof v !== "object") return v;
  if (Array.isArray(v)) {
    const head = v.slice(0, MAX_ARR).map((x) => sanitizeForAudit(x, key, depth + 1));
    return v.length > MAX_ARR ? [...head, { more_items: v.length - MAX_ARR }] : head;
  }
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    out[k] = sanitizeForAudit(val, k, depth + 1);
  }
  return out;
}

// ──────────────────────────────────────────────────────────────
// Файл журнала
// ──────────────────────────────────────────────────────────────

function dayFile(dir: string, d: Date): string {
  return join(dir, `audit-${d.toISOString().slice(0, 10)}.jsonl`);
}

/** Записать строку в журнал дня. Бросает исключение, если не получилось (вызывающий решает, что делать). */
export function writeAuditLine(entry: Record<string, unknown>): void {
  const dir = auditDir();
  if (!dir) return;
  const now = new Date();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = dayFile(dir, now);
  const fresh = !existsSync(file);
  appendFileSync(
    file,
    JSON.stringify({ ts: now.toISOString(), server: serverLabel(), ...entry }) + "\n",
    { encoding: "utf8", mode: 0o600 },
  );
  if (fresh) {
    try {
      chmodSync(file, 0o600);
    } catch {
      /* права — best effort, сама запись уже прошла */
    }
  }
}

// ──────────────────────────────────────────────────────────────
// Алерты
// ──────────────────────────────────────────────────────────────

const alertSeen = new Map<string, number>();

function alertDedupMs(): number {
  const n = Number(process.env["ONEC_ALERT_DEDUP_MIN"]);
  return (Number.isFinite(n) && n > 0 ? n : 10) * 60_000;
}

/** Тип алерта и о ком он — бэкенд по этим полям выбирает получателей. */
export interface AlertInfo {
  type: "denied" | "approval" | "burst" | "audit_fail";
  user?: string | null;
  user_id?: string | null;
  agent?: string | null;
  tool?: string | null;
}

/** Убрать из текста алерта то, что похоже на секреты (Bearer, ключи agk_/mcpa_/mcp_, JWT). */
export function scrubAlertText(s: string): string {
  return s
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***")
    .replace(/\b(agk|mcpa|mcp)_[A-Za-z0-9]{8,}/g, "$1_***")
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+/g, "<jwt>");
}

/** Алерт на вебхук (fire-and-forget). Одинаковый ключ — не чаще раза в ONEC_ALERT_DEDUP_MIN минут. */
export function sendAlert(dedupKey: string, text: string, info?: AlertInfo): void {
  const url = (process.env["ONEC_ALERT_WEBHOOK"] ?? "").trim();
  const now = Date.now();
  const dedupMs = alertDedupMs();
  const last = alertSeen.get(dedupKey);
  if (last && now - last < dedupMs) return;
  alertSeen.set(dedupKey, now);
  if (alertSeen.size > 1000) {
    for (const [k, t] of alertSeen) if (now - t > dedupMs) alertSeen.delete(k);
  }
  const prefix = (process.env["ONEC_ALERT_PREFIX"] ?? "").trim() || `aprovodka ${serverLabel()}`;
  const message = scrubAlertText(`⚠️ ${prefix}: ${text}`);
  console.error(`[audit-alert] ${message}`);
  if (!url) return;
  const form = new URLSearchParams({ message, server: serverLabel() });
  if (info) {
    form.set("type", info.type);
    for (const k of ["user", "user_id", "agent", "tool"] as const) {
      const v = info[k];
      if (v) form.set(k, v);
    }
  }
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
  const secret = (process.env["ONEC_ALERT_WEBHOOK_SECRET"] ?? "").trim();
  if (secret) headers["X-MCP-Secret"] = secret;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 5000);
  fetch(url, {
    method: "POST",
    headers,
    body: form.toString(),
    signal: ctrl.signal,
  })
    .catch((e: unknown) => console.error(`[audit-alert] webhook failed: ${e instanceof Error ? e.message : String(e)}`))
    .finally(() => clearTimeout(t));
}

/** Сброс внутреннего состояния (тесты). */
export function resetAuditState(): void {
  alertSeen.clear();
  burst.clear();
}

// ──────────────────────────────────────────────────────────────
// Всплеск записей
// ──────────────────────────────────────────────────────────────

const burst = new Map<string, number[]>();
const BURST_WINDOW_MS = 10 * 60_000;

function burstLimit(): number {
  const n = Number(process.env["ONEC_ALERT_BURST_WRITES"]);
  return Number.isFinite(n) && n > 0 ? n : 50;
}

function noteBurst(user: string, info?: Omit<AlertInfo, "type">): void {
  const now = Date.now();
  const arr = (burst.get(user) ?? []).filter((t) => t > now - BURST_WINDOW_MS);
  arr.push(now);
  burst.set(user, arr);
  const n = burstLimit();
  if (arr.length > n) {
    sendAlert(`burst:${user}`, `всплеск записей — ${user}: ${arr.length} пишущих вызовов за 10 минут (порог ${n})`, {
      type: "burst",
      user,
      ...info,
    });
  }
}

// ──────────────────────────────────────────────────────────────
// Отметка операции записи (из write-safety)
// ──────────────────────────────────────────────────────────────

export function noteWrite(n: WriteNote): void {
  const ctx = als.getStore();
  if (!ctx) return;
  if (ctx.writes.length < 100) ctx.writes.push(n);
}

// ──────────────────────────────────────────────────────────────
// Обёртка инструмента
// ──────────────────────────────────────────────────────────────

interface ToolResult {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
  [k: string]: unknown;
}

type Extra = { _meta?: Record<string, unknown>; sessionId?: string } | undefined;

function metaStr(meta: Record<string, unknown> | undefined, k: string): string | null {
  const v = meta?.[k];
  return typeof v === "string" && v.trim() ? v.trim().slice(0, 300) : null;
}

function buildCtx(tool: string, extra: Extra): AuditCtx {
  const meta = extra?._meta;
  const user = metaStr(meta, META_USER);
  return {
    request_id: metaStr(meta, META_REQUEST_ID) ?? randomUUID(),
    session_id: metaStr(meta, META_SESSION) ?? extra?.sessionId ?? null,
    user: user ?? `direct:${serviceLogin()}`,
    user_id: metaStr(meta, META_USER_ID),
    admin: meta?.[META_ADMIN] === true,
    client: metaStr(meta, META_CLIENT),
    tool,
    writes: [],
    onec_user: metaStr(meta, META_ONEC_USER),
    agent: metaStr(meta, META_AGENT),
    onec_login: metaStr(meta, META_ONEC_LOGIN)?.toLowerCase() ?? null,
  };
}

function resultText(r: ToolResult | undefined): string {
  return (r?.content ?? []).map((c) => (typeof c.text === "string" ? c.text : "")).join("\n");
}

const DENY_RE = /(ONEC_WRITE_MODE=deny|только администратор|недостаточно прав|нет прав|access denied|forbidden|запрещ)/i;

function classify(r: ToolResult | undefined, text: string): AuditStatus {
  if (/"write_safety"\s*:\s*"preview"/.test(text)) return "approval_required";
  if (r?.isError) return DENY_RE.test(text) ? "denied" : "error";
  return "ok";
}

function countRows(text: string): number | null {
  if (!text || text.length > 5_000_000) return null;
  try {
    const j = JSON.parse(text) as unknown;
    if (Array.isArray(j)) return j.length;
    if (j && typeof j === "object") {
      const v = (j as Record<string, unknown>)["value"];
      if (Array.isArray(v)) return v.length;
      const ret = (j as Record<string, unknown>)["returned"];
      if (typeof ret === "number") return ret;
    }
  } catch {
    /* не JSON — строк не считаем */
  }
  return null;
}

function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/**
 * Обернуть обработчик инструмента журналом. Без ONEC_AUDIT_DIR возвращает обработчик как есть.
 */
export function withAudit<P, R>(
  tool: string,
  isWrite: boolean,
  cb: (params: P, extra: Extra) => R | Promise<R>,
): (params: P, extra: Extra) => Promise<R> {
  return async (params: P, extra: Extra): Promise<R> => {
    const ctx = buildCtx(tool, extra);
    // Без журнала контекст всё равно нужен: по нему lib/onec-auth.ts выбирает пользователя 1С.
    if (!auditEnabled()) return als.run(ctx, () => Promise.resolve(cb(params, extra)));
    const args = sanitizeForAudit(params ?? {});
    const base = {
      kind: "call",
      request_id: ctx.request_id,
      session_id: ctx.session_id,
      user: ctx.user,
      user_1c: ctx.onec_user ?? (ctx.onec_login ? `token:${ctx.onec_login}` : serviceLogin()),
      ...(ctx.agent ? { agent: ctx.agent } : {}),
      client: ctx.client,
      tool,
      write_tool: isWrite,
    };

    if (isWrite) {
      noteBurst(ctx.user, { user_id: ctx.user_id, agent: ctx.agent });
      try {
        writeAuditLine({ ...base, phase: "start", args });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        sendAlert(`audit-fail-write`, `журнал аудита недоступен (${msg}) — запись ${tool} от ${ctx.user} ОТКЛОНЕНА`, {
          type: "audit_fail",
          tool,
        });
        return errorResult(
          `Журнал аудита недоступен (${msg}). Запись в 1С не выполнена: пишущие операции без журнала запрещены (fail-closed). Сообщите администратору.`,
        ) as unknown as R;
      }
    }

    const t0 = Date.now();
    let result: R | undefined;
    let thrown: unknown;
    try {
      result = await als.run(ctx, () => Promise.resolve(cb(params, extra)));
    } catch (e) {
      thrown = e;
    }
    const r = result as unknown as ToolResult | undefined;
    const text = thrown ? (thrown instanceof Error ? thrown.message : String(thrown)) : resultText(r);
    const status: AuditStatus = thrown ? (DENY_RE.test(text) ? "denied" : "error") : classify(r, text);
    const line: Record<string, unknown> = {
      ...base,
      ...(isWrite ? { phase: "end" } : {}),
      args,
      status,
      error: status === "error" || status === "denied" ? text.slice(0, 1000) : null,
      duration_ms: Date.now() - t0,
      result_size: { bytes: Buffer.byteLength(text, "utf8"), rows: thrown ? null : countRows(text) },
      ...(ctx.writes.length ? { write: ctx.writes } : {}),
    };
    try {
      writeAuditLine(line);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      sendAlert(`audit-fail-${isWrite ? "w" : "r"}`, `журнал аудита недоступен (${msg}) — вызов ${tool} от ${ctx.user} не записан`, {
        type: "audit_fail",
        tool,
      });
    }
    const who = { user: ctx.user, user_id: ctx.user_id, agent: ctx.agent, tool };
    if (status === "denied") {
      sendAlert(`denied:${ctx.user}`, `отказ по правам — ${ctx.user}, ${tool}: ${text.slice(0, 200)}`, { type: "denied", ...who });
    }
    // Запрос подтверждения по политике 2.6 — штатный шаг каждого проведения человеком; алерт только по ONEC_ALERT_APPROVAL=1.
    if (status === "approval_required" && (process.env["ONEC_ALERT_APPROVAL"] ?? "").trim() === "1") {
      sendAlert(`approval:${ctx.request_id}`, `нужно подтверждение — ${ctx.user}, ${tool}`, { type: "approval", ...who });
    }
    if (thrown) throw thrown;
    return result as R;
  };
}

// ──────────────────────────────────────────────────────────────
// Отказы шлюза (POST /internal/audit)
// ──────────────────────────────────────────────────────────────

/**
 * Шлюз mcp-gate отклонил вызов сам (уровень доступа, «только свои объекты», лимиты и пауза агента,
 * служебный инструмент) — до aprovodka вызов не дошёл. Шлюз присылает событие сюда, чтобы отказ лёг
 * в тот же журнал (status denied, source gate) и ушёл тем же алертом. Маршрут закрыт X-MCP-Secret.
 */
export function recordGateEvent(body: unknown): { status: number; body: unknown } {
  if (!auditEnabled()) return { status: 200, body: { ok: true, skipped: "журнал выключен" } };
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const str = (k: string, max = 300): string | null => {
    const v = b[k];
    return typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;
  };
  const tool = str("tool", 120);
  const reason = str("reason", 1000) ?? "отказ шлюза";
  if (!tool) return { status: 400, body: { ok: false, error: "tool обязателен" } };
  const user = str("user") ?? "anonymous";
  const agent = str("agent", 64);
  const onecUser = str("onec_user");
  const onecLogin = str("onec_login")?.toLowerCase() ?? null;
  const line = {
    kind: "call",
    source: "gate",
    request_id: str("request_id") ?? randomUUID(),
    session_id: str("session_id"),
    user,
    user_1c: onecUser ?? (onecLogin ? `token:${onecLogin}` : null),
    ...(agent ? { agent } : {}),
    client: str("client"),
    tool,
    write_tool: b["write_tool"] === true,
    level: str("level", 16),
    args: sanitizeForAudit(b["args"] ?? {}),
    status: "denied" as AuditStatus,
    error: reason,
    duration_ms: 0,
    result_size: { bytes: 0, rows: null },
  };
  writeAuditLine(line);
  sendAlert(`denied:${user}`, `отказ шлюза — ${user}, ${tool}: ${reason.slice(0, 200)}`, {
    type: "denied",
    user,
    user_id: str("user_id"),
    agent,
    tool,
  });
  return { status: 200, body: { ok: true, request_id: line.request_id } };
}

// ──────────────────────────────────────────────────────────────
// Чтение журнала (get_audit_log)
// ──────────────────────────────────────────────────────────────

export interface AuditQuery {
  date_from?: string;
  date_to?: string;
  user?: string;
  tool?: string;
  entity?: string;
  ref_key?: string;
  status?: string;
  request_id?: string;
  include_write_events?: boolean;
  limit?: number;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function readAuditLog(q: AuditQuery): { files: string[]; returned: number; truncated: boolean; rows: unknown[] } {
  const dir = auditDir();
  if (!dir) throw new Error("Журнал аудита выключен (ONEC_AUDIT_DIR не задан).");
  const today = new Date().toISOString().slice(0, 10);
  const from = q.date_from && DAY_RE.test(q.date_from) ? q.date_from : today;
  const to = q.date_to && DAY_RE.test(q.date_to) ? q.date_to : from > today ? from : today;
  const limit = Math.min(Math.max(Number(q.limit) || 200, 1), 2000);
  const files = existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => /^audit-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
        .filter((f) => {
          const d = f.slice(6, 16);
          return d >= from && d <= to;
        })
        .sort()
        .reverse()
    : [];
  const userQ = q.user?.toLowerCase();
  const rows: unknown[] = [];
  let truncated = false;
  outer: for (const f of files) {
    const lines = readFileSync(join(dir, f), "utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const s = lines[i];
      if (!s) continue;
      let o: Record<string, unknown>;
      try {
        o = JSON.parse(s) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (o["kind"] === "write_event" && !q.include_write_events) continue;
      if (o["kind"] === "call" && o["phase"] === "start") continue;
      if (q.request_id && o["request_id"] !== q.request_id) continue;
      if (userQ && !String(o["user"] ?? "").toLowerCase().includes(userQ)) continue;
      if (q.tool && o["tool"] !== q.tool) continue;
      if (q.status && o["status"] !== q.status) continue;
      if (q.entity || q.ref_key) {
        const hay = JSON.stringify([o["args"], o["write"], o["path"]]);
        if (q.entity && !hay.includes(q.entity)) continue;
        if (q.ref_key && !hay.toLowerCase().includes(q.ref_key.toLowerCase())) continue;
      }
      if (rows.length >= limit) {
        truncated = true;
        break outer;
      }
      rows.push(o);
    }
  }
  return { files, returned: rows.length, truncated, rows };
}
