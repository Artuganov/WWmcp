import { z } from "zod";
import {
  oneCGet, oneCPost, oneCPatch, oneCDelete,
  buildODataPath, buildKeyedPath,
} from "../client.js";
import { refKeySchema, normaliseEntity } from "../validation.js";
import { isSafetyEnvelope } from "../lib/write-safety.js";
import { buildQuery, pageJson } from "../lib/paging.js";
import { resolveJson, jsonSourceFields, documentSummary, tablesInBody } from "./document-lines.js";

export const getDocumentsSchema = z.object({
  document_type: z.string().describe("Тип документа — с префиксом Document_ или без него (Document_РеализацияТоваровУслуг / РеализацияТоваровУслуг)"),
  filter: z.string().optional().describe("OData $filter (например, Date ge datetime'2024-01-01T00:00:00')"),
  select: z.string().optional().describe("OData $select"),
  top: z.number().int().min(1).max(1000).default(100).describe("Количество записей ($top)"),
  skip: z.number().int().min(0).default(0).describe("Пропустить записей ($skip)"),
  orderby: z.string().optional().describe("OData $orderby"),
});

export async function handleGetDocuments(params: z.infer<typeof getDocumentsSchema>): Promise<string> {
  const query = buildQuery(params);
  const path = buildODataPath(normaliseEntity("Document_", params.document_type), query);
  const result = await oneCGet(path);
  return pageJson(result, params.top, params.skip);
}

// 10467 (26.11.2026): данные можно передать ссылкой (data_url) или upload_token insider — для больших табличных
// частей, которые не помещаются в аргументы вызова. Тело уходит в 1С как есть. short_response — вместо всего документа
// короткая сводка (строки табличных частей, СуммаДокумента, DataVersion); по умолчанию — когда данные из файла.
const dataSourceFields = {
  data_url: z.string().url().optional().describe("Ссылка на JSON с данными документа — сервер скачает сам (вместо data)"),
  ...jsonSourceFields,
  short_response: z.boolean().optional().describe(
    "Короткий ответ: число строк табличных частей, СуммаДокумента, DataVersion — без всего документа. " +
    "По умолчанию — да, если данные переданы ссылкой/upload_token.",
  ),
};

export const createDocumentSchema = z.object({
  document_type: z.string().describe("Тип документа — с префиксом Document_ или без него (Document_РеализацияТоваровУслуг / РеализацияТоваровУслуг)"),
  data: z.record(z.string(), z.unknown()).optional().describe("Данные документа в формате JSON (или data_url / upload_token)"),
  ...dataSourceFields,
});

export async function handleCreateDocument(params: z.infer<typeof createDocumentSchema>): Promise<string> {
  const entity = normaliseEntity("Document_", params.document_type);
  const body = await resolveJson(params.data, params.data_url, params.upload_token, "Данные документа");
  const path = buildODataPath(entity, { $format: "json" });
  const result = await oneCPost(path, body);
  const short = params.short_response ?? (params.data === undefined);
  if (!short || isSafetyEnvelope(result)) return JSON.stringify(result);
  const ref = (result as Record<string, unknown>)?.["Ref_Key"];
  if (typeof ref !== "string") return JSON.stringify(result);
  return JSON.stringify(await documentSummary(entity, ref, tablesInBody(body)));
}

export const updateDocumentSchema = z.object({
  document_type: z.string().describe("Тип документа — с префиксом Document_ или без него"),
  ref_key: refKeySchema.describe("Ref_Key документа (GUID)"),
  data: z.record(z.string(), z.unknown()).optional().describe(
    "Обновляемые поля (или data_url / upload_token). Табличная часть в data заменяется ЦЕЛИКОМ — для порций " +
    "строк есть append_document_lines / replace_document_lines.",
  ),
  ...dataSourceFields,
});

export async function handleUpdateDocument(params: z.infer<typeof updateDocumentSchema>): Promise<string> {
  const entity = normaliseEntity("Document_", params.document_type);
  const body = await resolveJson(params.data, params.data_url, params.upload_token, "Данные документа");
  const path = buildKeyedPath(entity, params.ref_key, undefined, { $format: "json" });
  const result = await oneCPatch(path, body);
  const short = params.short_response ?? (params.data === undefined);
  if (!short || isSafetyEnvelope(result)) return JSON.stringify(result);
  return JSON.stringify(await documentSummary(entity, params.ref_key, tablesInBody(body)));
}

// ──────────────────────────────────────────────────────────────
// post_document — провести документ (1C OData bound action Post)
// ──────────────────────────────────────────────────────────────

export const postDocumentSchema = z.object({
  document_type: z.string().describe("Тип документа — с префиксом Document_ или без него (Document_РеализацияТоваровУслуг / РеализацияТоваровУслуг)"),
  ref_key: refKeySchema.describe("Ref_Key документа (GUID)"),
  operational: z
    .boolean()
    .default(false)
    .describe("Оперативное проведение (PostingModeOperational). По умолчанию false — неоперативное."),
});

export async function handlePostDocument(params: z.infer<typeof postDocumentSchema>): Promise<string> {
  const path = buildKeyedPath(normaliseEntity("Document_", params.document_type), params.ref_key, "Post", {
    $format: "json",
    PostingModeOperational: String(params.operational),
  });
  const result = await oneCPost(path, {});
  return JSON.stringify(result);
}

// ──────────────────────────────────────────────────────────────
// unpost_document — отменить проведение (bound action Unpost)
// ──────────────────────────────────────────────────────────────

export const unpostDocumentSchema = z.object({
  document_type: z.string().describe("Тип документа — с префиксом Document_ или без него"),
  ref_key: refKeySchema.describe("Ref_Key документа (GUID)"),
});

export async function handleUnpostDocument(params: z.infer<typeof unpostDocumentSchema>): Promise<string> {
  const path = buildKeyedPath(normaliseEntity("Document_", params.document_type), params.ref_key, "Unpost", { $format: "json" });
  const result = await oneCPost(path, {});
  return JSON.stringify(result);
}

// ──────────────────────────────────────────────────────────────
// delete_document — физическое удаление документа (OData DELETE)
// ──────────────────────────────────────────────────────────────

export const deleteDocumentSchema = z.object({
  document_type: z.string().describe("Тип документа — с префиксом Document_ или без него"),
  ref_key: refKeySchema.describe("Ref_Key документа (GUID)"),
});

export async function handleDeleteDocument(params: z.infer<typeof deleteDocumentSchema>): Promise<string> {
  const path = buildKeyedPath(normaliseEntity("Document_", params.document_type), params.ref_key);
  const res = await oneCDelete(path);
  // With write-safety active the call returns a preview / executed envelope that
  // already reports the outcome (and that the delete is irreversible) — passing
  // it through beats claiming `deleted: true` after a dry-run.
  if (isSafetyEnvelope(res)) return JSON.stringify(res);
  return JSON.stringify(
    { deleted: true, document_type: params.document_type, ref_key: params.ref_key });
}

// ──────────────────────────────────────────────────────────────
// get_document_lines — табличная часть документа через OData $expand
// ──────────────────────────────────────────────────────────────

export const getDocumentLinesSchema = z.object({
  document_type: z.string().describe("Тип документа — с префиксом Document_ или без него (Document_РеализацияТоваровУслуг / РеализацияТоваровУслуг)"),
  ref_key: refKeySchema.describe("Ref_Key документа (GUID)"),
  tabular_section: z
    .string()
    .describe(
      "Имя табличной части (например, Товары, Услуги). Имя конфиг-зависимо — " +
      "проверьте через get_metadata / describe_entity, если не уверены.",
    ),
});

export async function handleGetDocumentLines(
  params: z.infer<typeof getDocumentLinesSchema>,
): Promise<string> {
  // 1C OData 3.0: табличные части — это collection navigation properties.
  // $expand подтягивает строки; $select сужает документ до этой части.
  const path = buildKeyedPath(normaliseEntity("Document_", params.document_type), params.ref_key, undefined, {
    $format: "json",
    $expand: params.tabular_section,
    $select: params.tabular_section,
  });
  const result = await oneCGet(path);
  return JSON.stringify(result);
}
