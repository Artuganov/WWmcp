import { z } from "zod";
import { oneCGet, oneCPatch, buildKeyedPath } from "../client.js";
import { refKeySchema, normaliseEntity } from "../validation.js";
import { isSafetyEnvelope } from "../lib/write-safety.js";

// ──────────────────────────────────────────────────────────────
// Большие табличные части документов (задача 10467, 26.11.2026).
//
// update_document шлёт PATCH, а 1С заменяет табличную часть целиком данными одного вызова. Таблица на 353 строки
// (~234 тыс. символов JSON) в один вызов модели не помещается, а порции затирали друг друга. Здесь:
//   1) JSON можно передать не в аргументах, а ссылкой: data_url / lines_url (https) или upload_token из insider
//      request_upload — сервер сам скачивает и отправляет в 1С как есть;
//   2) append_document_lines / replace_document_lines — сервер читает текущую таблицу, склеивает с новыми строками
//      и пишет ОДНИМ PATCH. 1С записывает объект целиком: при ошибке документ и его таблица остаются прежними.
// Ответ — короткий: строк в табличных частях после записи, СуммаДокумента, DataVersion (без всего документа).
// Ничего не проводится.
// ──────────────────────────────────────────────────────────────

const INSIDER_URL = (process.env.INSIDER_URL?.trim() || "https://parts.mrkt.ru").replace(/\/+$/, "");
const MAX_JSON_BYTES = 50 * 1024 * 1024;

export const jsonSourceFields = {
  upload_token: z.string().optional().describe(
    "Токен из insider request_upload (PUT файла по upload_url уже сделан) — сервер сам скачает JSON. " +
    "Для больших данных: не раздувает контекст.",
  ),
};

async function fetchJson(url: string, what: string): Promise<unknown> {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) {
    let msg = "";
    try { msg = (await res.text()).slice(0, 300); } catch { /* тело не читается */ }
    throw new Error(`${what}: HTTP ${res.status} ${msg}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new Error(`${what}: пустой файл`);
  if (buf.length > MAX_JSON_BYTES) throw new Error(`${what}: больше ${MAX_JSON_BYTES / 1024 / 1024} МБ`);
  let text = buf.toString("utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`${what}: не JSON (${(e as Error).message})`);
  }
}

/** Данные из ровно одного источника: inline / url / upload_token insider. */
export async function resolveJson(inline: unknown, url: string | undefined, token: string | undefined, what: string): Promise<unknown> {
  const given = [inline !== undefined, !!url, !!token].filter(Boolean).length;
  if (given === 0) throw new Error(`${what}: передайте данные одним из способов — в аргументе, ссылкой (url) или upload_token`);
  if (given > 1) throw new Error(`${what}: передано несколько источников — оставьте один`);
  if (inline !== undefined) return inline;
  if (url) return fetchJson(url, what);
  return fetchJson(`${INSIDER_URL}/api/mcp/upload-content?token=${encodeURIComponent(token as string)}`, what);
}

/**
 * Строка табличной части для PATCH: без служебных полей OData и ссылки на владельца, LineNumber — заново по порядку.
 * Без LineNumber 1С отвечает «Internal error» (HTTP 500) — проверено на «Таможенной декларации (импорт)», 26.11.2026.
 */
function cleanLine(line: Record<string, unknown>, index: number): Record<string, unknown> {
  const out: Record<string, unknown> = { LineNumber: String(index + 1) };
  for (const [k, v] of Object.entries(line)) {
    if (k === "Ref_Key" || k.includes("@") || k === "LineNumber") continue;
    out[k] = v;
  }
  return out;
}

function asLines(v: unknown, what: string): Record<string, unknown>[] {
  const arr = Array.isArray(v) ? v
    : v && typeof v === "object" && Array.isArray((v as Record<string, unknown>).lines) ? (v as Record<string, unknown>).lines as unknown[]
    : null;
  if (!arr) throw new Error(`${what}: нужен массив строк (или объект {"lines": [...]})`);
  arr.forEach((l, i) => {
    if (!l || typeof l !== "object" || Array.isArray(l)) throw new Error(`${what}: строка ${i + 1} — не объект`);
  });
  return arr as Record<string, unknown>[];
}

/** Короткая сводка документа после записи: строки табличных частей, СуммаДокумента, DataVersion. */
export async function documentSummary(entity: string, refKey: string, tables: string[]): Promise<Record<string, unknown>> {
  const select = ["Ref_Key", "DataVersion", "Number", "Posted", ...tables].join(",");
  // табличные части приходят массивами в $select; $expand для них 1С не поддерживает (HTTP 501)
  const query: Record<string, string> = { $format: "json", $select: select };
  const doc = await oneCGet(buildKeyedPath(entity, refKey, undefined, query)) as Record<string, unknown>;
  let sum: unknown = null;
  try {
    const s = await oneCGet(buildKeyedPath(entity, refKey, undefined, { $format: "json", $select: "СуммаДокумента" })) as Record<string, unknown>;
    sum = s["СуммаДокумента"] ?? null;
  } catch { /* у документа нет СуммаДокумента */ }
  const lines: Record<string, number> = {};
  for (const t of tables) lines[t] = Array.isArray(doc[t]) ? (doc[t] as unknown[]).length : 0;
  return {
    ok: true,
    ref_key: refKey,
    number: doc["Number"] ?? null,
    posted: doc["Posted"] ?? null,
    lines,
    СуммаДокумента: sum,
    DataVersion: doc["DataVersion"] ?? null,
  };
}

/** Имена табличных частей в теле записи (массивы объектов). */
export function tablesInBody(body: unknown): string[] {
  if (!body || typeof body !== "object" || Array.isArray(body)) return [];
  return Object.entries(body as Record<string, unknown>)
    .filter(([, v]) => Array.isArray(v) && (v as unknown[]).every((x) => x && typeof x === "object" && !Array.isArray(x)))
    .map(([k]) => k);
}

async function readTable(entity: string, refKey: string, table: string): Promise<{ lines: Record<string, unknown>[]; version: unknown }> {
  const doc = await oneCGet(buildKeyedPath(entity, refKey, undefined, {
    $format: "json", $select: `DataVersion,Posted,${table}`,
  })) as Record<string, unknown>;
  const cur = doc[table];
  if (!Array.isArray(cur)) throw new Error(`У документа нет табличной части «${table}» (проверьте имя через describe_entity)`);
  const sorted = [...(cur as Record<string, unknown>[])].sort((a, b) => Number(a.LineNumber) - Number(b.LineNumber));
  return { lines: sorted, version: doc["DataVersion"] };
}

async function writeTable(entity: string, refKey: string, table: string, lines: Record<string, unknown>[], version: unknown): Promise<unknown> {
  // Между чтением и записью документ мог измениться — тогда не затираем чужую правку.
  const now = await oneCGet(buildKeyedPath(entity, refKey, undefined, { $format: "json", $select: "DataVersion" })) as Record<string, unknown>;
  if (now["DataVersion"] !== version) {
    throw new Error("Документ изменился, пока готовилась запись (DataVersion другой) — повторите вызов");
  }
  return oneCPatch(buildKeyedPath(entity, refKey, undefined, { $format: "json" }), { [table]: lines.map((l, i) => cleanLine(l, i)) });
}

const linesCommon = {
  document_type: z.string().describe("Тип документа — с префиксом Document_ или без него"),
  ref_key: refKeySchema.describe("Ref_Key документа (GUID)"),
  tabular_section: z.string().describe("Имя табличной части, например «Товары»"),
  lines: z.array(z.record(z.string(), z.unknown())).optional().describe("Строки (объекты полей табличной части). LineNumber и Ref_Key не нужны."),
  lines_url: z.string().url().optional().describe("Ссылка на JSON с массивом строк (или {\"lines\": [...]}) — сервер скачает сам"),
  ...jsonSourceFields,
};

// ── append_document_lines ─────────────────────────────────────
export const appendDocumentLinesSchema = z.object(linesCommon);

export async function handleAppendDocumentLines(params: z.infer<typeof appendDocumentLinesSchema>): Promise<string> {
  const entity = normaliseEntity("Document_", params.document_type);
  const add = asLines(await resolveJson(params.lines, params.lines_url, params.upload_token, "Строки"), "Строки");
  if (!add.length) throw new Error("Строк для добавления нет");
  const { lines: cur, version } = await readTable(entity, params.ref_key, params.tabular_section);
  const res = await writeTable(entity, params.ref_key, params.tabular_section, [...cur, ...add], version);
  if (isSafetyEnvelope(res)) return JSON.stringify(res);
  const s = await documentSummary(entity, params.ref_key, [params.tabular_section]);
  return JSON.stringify({ ...s, lines_before: cur.length, lines_added: add.length });
}

// ── replace_document_lines ────────────────────────────────────
export const replaceDocumentLinesSchema = z.object({
  ...linesCommon,
  from_line: z.number().int().min(1).describe(
    "С какой строки (номер строки, с 1) заменять. Заменяются строки from_line … from_line+N−1; если новых строк больше, " +
    "чем есть до конца таблицы — лишние добавляются в конец. Остальные строки не трогаются.",
  ),
  truncate_after: z.boolean().default(false).describe(
    "Удалить все строки после последней заменённой (переписать хвост таблицы начиная с from_line).",
  ),
});

export async function handleReplaceDocumentLines(params: z.infer<typeof replaceDocumentLinesSchema>): Promise<string> {
  const entity = normaliseEntity("Document_", params.document_type);
  const repl = asLines(await resolveJson(params.lines, params.lines_url, params.upload_token, "Строки"), "Строки");
  if (!repl.length) throw new Error("Строк для замены нет");
  const { lines: cur, version } = await readTable(entity, params.ref_key, params.tabular_section);
  const start = params.from_line - 1;
  if (start > cur.length) {
    throw new Error(`from_line=${params.from_line}, а в таблице ${cur.length} строк — замена должна начинаться не дальше строки ${cur.length + 1}`);
  }
  const head = cur.slice(0, start);
  const tail = params.truncate_after ? [] : cur.slice(start + repl.length);
  const result = [...head, ...repl, ...tail];
  const res = await writeTable(entity, params.ref_key, params.tabular_section, result, version);
  if (isSafetyEnvelope(res)) return JSON.stringify(res);
  const s = await documentSummary(entity, params.ref_key, [params.tabular_section]);
  return JSON.stringify({
    ...s,
    lines_before: cur.length,
    lines_replaced: Math.min(repl.length, Math.max(0, cur.length - start)),
    lines_added: Math.max(0, start + repl.length - cur.length),
    lines_removed: params.truncate_after ? Math.max(0, cur.length - start - repl.length) : 0,
  });
}
