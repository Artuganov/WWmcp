/**
 * Server factory + module configuration.
 *
 * Split out of index.ts so tests can import createServer / getEnabledModules
 * without triggering the side-effect runServer() call that index.ts performs
 * on direct execution.
 */

import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { createLogger, withErrorHandling } from "@theyahia/mcp-core";
import {
  getCatalogsSchema, handleGetCatalogs,
  createCatalogItemSchema, handleCreateCatalogItem,
  updateCatalogItemSchema, handleUpdateCatalogItem,
} from "./tools/catalogs.js";
import {
  attachFileSchema, handleAttachFile, createFileFolderSchema, handleCreateFileFolder,
  listAttachedFilesSchema, handleListAttachedFiles,
  getAttachedFileSchema, handleGetAttachedFile,
  findAttachedFilesSchema, handleFindAttachedFiles,
  exportAttachedFilesSchema, handleExportAttachedFiles,
  listFileFoldersSchema, handleListFileFolders,
} from "./tools/files.js";
import {
  getDocumentsSchema, handleGetDocuments,
  createDocumentSchema, handleCreateDocument,
  updateDocumentSchema, handleUpdateDocument,
  postDocumentSchema, handlePostDocument,
  unpostDocumentSchema, handleUnpostDocument,
  deleteDocumentSchema, handleDeleteDocument,
  getDocumentLinesSchema, handleGetDocumentLines,
} from "./tools/documents.js";
import {
  getRegisterSchema, handleGetRegister,
  writeInformationRegisterSchema, handleWriteInformationRegister,
  getAccumulationBalanceSchema, handleGetAccumulationBalance,
} from "./tools/registers.js";
import { getReportSchema, handleGetReport } from "./tools/reports.js";
import {
  listReportsSchema,
  handleListReports,
  runReportSchema,
  handleRunReport,
  getReportResultSchema,
  handleGetReportResult,
} from "./tools/typical-reports.js";
import { moveMailSchema, handleMoveMail, loadStatementSchema, handleLoadStatement } from "./tools/mail-statements.js";
import {
  setInteractionSubjectSchema, handleSetInteractionSubject,
  setInteractionReviewedSchema, handleSetInteractionReviewed,
} from "./tools/interactions.js";
import { setOriginalStateSchema, handleSetOriginalState } from "./tools/originals.js";
import { getEventLogSchema, handleGetEventLog } from "./tools/event-log.js";
import { sendRfqSchema, handleSendRfq } from "./tools/rfq.js";
import {
  fillPurchaseByDocumentsSchema, handleFillPurchaseByDocuments,
  fillCustomsDeclarationSchema, handleFillCustomsDeclaration,
} from "./tools/lpz-fill.js";
import {
  bankStatementsStartSchema, handleBankStatementsStart,
  bankStatementsSmsSchema, handleBankStatementsSms,
  listBankAccountsSchema, handleListBankAccounts,
  getBankSyncStatusSchema, handleGetBankSyncStatus,
} from "./tools/bank-statements.js";
import {
  appendDocumentLinesSchema, handleAppendDocumentLines,
  replaceDocumentLinesSchema, handleReplaceDocumentLines,
} from "./tools/document-lines.js";
import { odataQuerySchema, handleODataQuery } from "./tools/odata-query.js";
import {
  listEntitiesSchema, handleListEntities,
  getDocumentByNumberSchema, handleGetDocumentByNumber,
  getMetadataSchema, handleGetMetadata,
  describeEntitySchema, handleDescribeEntity,
} from "./tools/metadata.js";
import {
  getConstantSchema, handleGetConstant,
  setConstantSchema, handleSetConstant,
} from "./tools/constants.js";
import {
  getAccountingRegisterSchema, handleGetAccountingRegister,
  getAccountingBalanceSchema, handleGetAccountingBalance,
} from "./tools/accounting.js";
import {
  findByDescriptionSchema, handleFindByDescription,
  getByKeySchema, handleGetByKey,
  countEntitiesSchema, handleCountEntities,
  setDeletionMarkSchema, handleSetDeletionMark,
  getRecentDocumentsSchema, handleGetRecentDocuments,
} from "./tools/shortcuts.js";
import {
  batchCreateDocumentsSchema, handleBatchCreateDocuments,
  batchUpdateCatalogItemsSchema, handleBatchUpdateCatalogItems,
  batchQuerySchema, handleBatchQuery,
} from "./tools/batch.js";
import {
  pollChangesSinceSchema, handlePollChangesSince,
  listSubscriptionsSchema, handleListSubscriptions,
} from "./tools/change-tracking.js";
import {
  approveWriteSchema, handleApproveWrite,
  rollbackWriteSchema, handleRollbackWrite,
} from "./tools/safety.js";
import { registerPresetTools } from "./tools/presets.js";
import { getWriteMode, approvalPolicyEnabled, bulkApprovalGate } from "./lib/write-safety.js";
import { auditEnabled, withAudit, currentAuditCtx, readAuditLog } from "./lib/audit.js";

export const logger = createLogger("aprovodka");

const getAuditLogSchema = z.object({
  date_from: z.string().optional().describe("С даты YYYY-MM-DD (UTC), по умолчанию сегодня"),
  date_to: z.string().optional().describe("По дату YYYY-MM-DD включительно, по умолчанию сегодня"),
  user: z.string().optional().describe("Подстрока логина/почты пользователя"),
  tool: z.string().optional().describe("Точное имя инструмента"),
  entity: z.string().optional().describe("Подстрока имени сущности 1С, например Document_ЗаказКлиента"),
  ref_key: z.string().optional().describe("Ref_Key (GUID) объекта"),
  status: z.enum(["ok", "error", "denied", "approval_required"]).optional(),
  request_id: z.string().optional().describe("id вызова — вместе с include_write_events показывает всю цепочку"),
  include_write_events: z.boolean().optional().describe("Добавить события записи (attempt/executed/preview/approved)"),
  limit: z.number().int().min(1).max(2000).optional().describe("Сколько строк, по умолчанию 200"),
});

/**
 * Единственный источник версии — package.json. Раньше здесь стоял литерал с
 * припиской «keep in sync», и он дважды разъезжался: сервер представлялся клиенту
 * в MCP-рукопожатии и в /health версией 4.1.0, пока пакет был уже 4.3.0.
 *
 * Читаем через createRequire: и из `src/` (тесты), и из `dist/` (сборка), и из
 * MCPB-бандла путь `../package.json` ведёт к манифесту пакета. Равенство трёх
 * версий (package.json, VERSION, server.json) закрыто тестом — само по себе
 * чтение не мешает server.json отстать.
 */
const VERSION_SOURCE = createRequire(import.meta.url)("../package.json") as {
  version: string;
  engines: { node: string };
};
export const VERSION: string = VERSION_SOURCE.version;

/**
 * Минимальный мажор Node — из того же package.json, чтобы поле `engines` и
 * проверка на старте не разъехались (ровно так разъезжалась версия выше).
 */
export const MIN_NODE_MAJOR: number = Number(
  VERSION_SOURCE.engines.node.replace(/[^\d.]/g, "").split(".")[0],
);

/**
 * npm по умолчанию печатает несовпадение `engines` предупреждением и всё равно
 * ставит пакет — `engine-strict` включает не издатель, а потребитель. Поэтому
 * отказ даём сами: иначе про неподдерживаемый Node пользователь узнаёт падением
 * в середине первого вызова инструмента, а не при запуске.
 */
export function unsupportedNodeMessage(
  nodeVersion: string,
  minMajor: number = MIN_NODE_MAJOR,
): string | null {
  const major = Number(nodeVersion.split(".")[0]);
  if (Number.isFinite(major) && major < minMajor) {
    return `aprovodka требует Node.js ${minMajor} или новее, запущен ${nodeVersion}. Обновите Node.js: https://nodejs.org/`;
  }
  return null;
}

/**
 * Single source of truth for module → tool count mapping.
 * Used both to filter registration in createServer() and to compute the
 * tools count reported by the /health endpoint via runServer.
 * `meta` is always registered (discovery tools) — without it an LLM cannot
 * navigate an unfamiliar 1C database.
 */
export const MODULE_TOOL_COUNTS = {
  meta: 5,        // list_entities + get_document_by_number + get_metadata + describe_entity + get_config_preset — always on
  catalogs: 3,    // get_catalogs + create_catalog_item + update_catalog_item
  documents: 21,  // get/create/update + post/unpost/delete + get_document_lines + send_rfq + append/replace_document_lines + fill_purchase_by_documents + fill_customs_declaration + bank_statements_start/sms + list_bank_accounts + get_bank_sync_status + move_mail_to_folder + load_statement_file + set_interaction_subject/reviewed + set_original_state
  registers: 3,   // get_register + write_information_register + get_accumulation_balance
  reports: 5,     // get_report + list_reports + run_report + get_report_result + get_event_log
  odata: 1,       // odata_query
  constants: 2,   // get_constant + set_constant
  accounting: 2,  // get_accounting_register + get_accounting_balance
  shortcuts: 5,   // find_by_description + get_by_key + count_entities + set_deletion_mark + get_recent_documents
  batch: 3,       // batch_create_documents + batch_update_catalog_items + batch_query
  changes: 2,     // poll_changes_since + list_subscriptions
  files: 7,       // attach_file + create_file_folder + list/get/find_attached_files + export_attached_files + list_file_folders
} as const;

/**
 * Из скольких инструментов модуля пишут в 1С. При ONEC_WRITE_MODE=deny они не
 * регистрируются вовсе, поэтому счётчик обязан вычитать ровно столько же.
 */
export const MODULE_WRITE_TOOL_COUNTS: Partial<Record<keyof typeof MODULE_TOOL_COUNTS, number>> = {
  catalogs: 2,   // create_catalog_item + update_catalog_item
  documents: 17,  // create/update/post/unpost/delete_document + send_rfq + append/replace_document_lines + fill_* + bank_statements_* + move_mail_to_folder + load_statement_file + set_interaction_subject/reviewed + set_original_state
  registers: 1,  // write_information_register
  constants: 1,  // set_constant
  shortcuts: 1,  // set_deletion_mark
  batch: 2,      // batch_create_documents + batch_update_catalog_items
  files: 2,      // attach_file + create_file_folder
};

export type ModuleName = keyof typeof MODULE_TOOL_COUNTS;
const OPTIONAL_MODULES: ModuleName[] = [
  "catalogs", "documents", "registers", "reports", "odata",
  "constants", "accounting", "shortcuts", "batch", "changes", "files",
];

/**
 * ONEC_SERVICES env var filters which tool groups are registered.
 * Comma-separated list of: catalogs, documents, registers, reports, odata,
 * constants, accounting, shortcuts, batch, changes, meta.
 * Default ("all" or unset) — all tools registered.
 */
export function getEnabledModules(): Set<ModuleName> {
  const enabled = new Set<ModuleName>(["meta"]);
  const env = process.env["ONEC_SERVICES"];
  if (!env || env.trim() === "" || env.trim() === "all") {
    OPTIONAL_MODULES.forEach((m) => enabled.add(m));
    return enabled;
  }
  for (const raw of env.split(",")) {
    const m = raw.trim().toLowerCase() as ModuleName;
    if (m in MODULE_TOOL_COUNTS) enabled.add(m);
  }
  return enabled;
}

export function countRegisteredTools(modules: Set<ModuleName>): number {
  const mode = getWriteMode();
  let count = 0;
  for (const m of modules) {
    count += MODULE_TOOL_COUNTS[m];
    // deny: пишущие инструменты не регистрируются вообще.
    if (mode === "deny") count -= MODULE_WRITE_TOOL_COUNTS[m] ?? 0;
  }
  // get_audit_log — только при включённом журнале (ONEC_AUDIT_DIR).
  if (auditEnabled()) count += 1;
  // approve_write + rollback_write существуют только при preview/approval или политике для людей
  // (ONEC_APPROVAL_POLICY=people): в deny одобрять нечего, в чистом off гейта нет.
  if (mode === "preview" || mode === "approval" || approvalPolicyEnabled()) count += 2;
  return count;
}

export function createServer(): McpServer {
  const server = new McpServer({
    name: "aprovodka",
    version: VERSION,
  });

  const modules = getEnabledModules();

  // Журнал аудита (ONEC_AUDIT_DIR): каждый зарегистрированный инструмент оборачивается
  // в withAudit — одна точка, ничего не забыть при добавлении инструмента. Пишущие
  // (зарегистрированные через writeTool ниже + approve/rollback) — fail-closed.
  // Обёртка ставится всегда (и без журнала): она же кладёт в контекст пользователя 1С
  // из _meta шлюза, под которым lib/onec-auth.ts выполнит запросы (ИИ-агенты).
  const writeNames = new Set<string>(["approve_write", "rollback_write"]);
  {
    const rawTool = server.tool.bind(server) as (...a: unknown[]) => unknown;
    (server as unknown as { tool: (...a: unknown[]) => unknown }).tool = (...a: unknown[]) => {
      const name = String(a[0]);
      const cb = a[a.length - 1] as (p: unknown, e: unknown) => unknown;
      const wrapped = withAudit(name, writeNames.has(name), cb as never);
      return rawTool(...a.slice(0, -1), wrapped);
    };
  }

  // ONEC_WRITE_MODE=deny — режим «только чтение» для работ на чужой базе:
  // 12 пишущих инструментов не регистрируются, модель их даже не видит.
  // Регистрация именно этих 12 идёт через writeTool вместо server.tool.
  const writeTool: typeof server.tool =
    getWriteMode() === "deny"
      ? ((() => undefined) as unknown as typeof server.tool)
      : (((...a: unknown[]) => {
          writeNames.add(String(a[0]));
          return (server.tool as (...x: unknown[]) => unknown)(...a);
        }) as unknown as typeof server.tool);

  // Описания читает модель: без явной строки про has_more она не поймёт, что выдача
  // обрезана и что делать дальше. Держим одной константой, чтобы формулировка не
  // разъехалась между инструментами.
  const PAGING_NOTE =
    " Ответ — конверт `{ value, returned, has_more, next_skip }`. `has_more: true` значит, что " +
    "записей в базе больше, чем вернул $top: считать по такой выборке итоги, суммы, максимумы " +
    "и \"сколько всего\" НЕЛЬЗЯ — либо дозапросите следующую страницу со `skip: next_skip`, либо " +
    "сузьте отбор, либо посчитайте count_entities.";

  // Те же поля, но без next_skip: у инструмента нет параметра skip, подсказка была бы в никуда.
  const PAGING_NOTE_NO_SKIP =
    " Ответ — конверт `{ value, returned, has_more }`. `has_more: true` значит, что подходящих " +
    "записей больше, чем вернул $top: выборка неполная, сузьте запрос или возьмите инструмент " +
    "с параметром skip (get_documents / get_catalogs / odata_query).";


  // --- Discovery (meta) — always enabled ---
  // Первым — потому что он офлайновый (в базу не ходит, ONEC_BASE_URL не требует) и
  // отвечает на вопрос «что это вообще за конфигурация» до первого запроса; порядок
  // регистрации это единственный намёк модели, с чего начинать. Не единственный
  // офлайновый инструмент: list_subscriptions тоже отвечает статикой. Регистрация
  // вынесена в helper (остальные 33 объявлены здесь инлайн) — он же держит схему.
  registerPresetTools(server);

  server.tool(
    "list_entities",
    "Список всех доступных сущностей 1С в OData: справочники (Catalog_*), документы (Document_*), все " +
    "четыре вида регистров (Accumulation/Information/Accounting/CalculationRegister_*), планы видов " +
    "характеристик и счетов (ChartOf*), константы (Constant_*), журналы документов " +
    "(DocumentJournal_*), отчёты (Report_*). Вызывать первым при работе с незнакомой базой.",
    listEntitiesSchema.shape,
    withErrorHandling(async (params) => ({
      content: [{ type: "text", text: await handleListEntities(params) }],
    })),
  );

  server.tool(
    "get_document_by_number",
    "Поиск документа 1С по номеру. Обёртка над OData $filter. Пример: найти реализацию ТД-00123 от " +
    "2025-03-01.",
    getDocumentByNumberSchema.shape,
    withErrorHandling(async (params) => ({
      content: [{ type: "text", text: await handleGetDocumentByNumber(params) }],
    })),
  );

  server.tool(
    "get_metadata",
    "Возвращает исходный документ $metadata базы 1С (EDMX/XML) с описанием всех сущностей, полей и " +
    "типов. Нужен для точной схемы; если требуется только список полей одной сущности, дешевле " +
    "describe_entity.",
    getMetadataSchema.shape,
    withErrorHandling(async (params) => ({
      content: [{ type: "text", text: await handleGetMetadata(params) }],
    })),
  );

  server.tool(
    "describe_entity",
    "Список полей сущности 1С по одной образцовой записи ($top=1). Дешевле полного $metadata, когда " +
    "нужны только имена полей одной сущности.",
    describeEntitySchema.shape,
    withErrorHandling(async (params) => ({
      content: [{ type: "text", text: await handleDescribeEntity(params) }],
    })),
  );

  if (modules.has("catalogs")) {
    server.tool(
      "get_catalogs",
      "Чтение данных справочников 1С через OData 3.0. Поддерживает $filter, $select, $orderby, $top, " +
      "$skip." + PAGING_NOTE,
      getCatalogsSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleGetCatalogs(params) }],
      })),
    );

    writeTool(
      "create_catalog_item",
      "Создание нового элемента справочника через OData POST (например, добавить Контрагента или " +
      "позицию Номенклатуры).",
      createCatalogItemSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleCreateCatalogItem(params) }],
      })),
    );

    writeTool(
      "update_catalog_item",
      "Изменение существующего элемента справочника через OData PATCH (по Ref_Key, GUID).",
      updateCatalogItemSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleUpdateCatalogItem(params) }],
      })),
    );
  }

  if (modules.has("documents")) {
    server.tool(
      "get_documents",
      "Чтение документов 1С через OData 3.0. Отбор по дате, виду документа или произвольным полям." + PAGING_NOTE,
      getDocumentsSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleGetDocuments(params) }],
      })),
    );

    writeTool(
      "create_document",
      "Создание нового документа 1С через OData POST.",
      createDocumentSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleCreateDocument(params) }],
      })),
    );

    writeTool(
      "update_document",
      "Изменение существующего документа 1С через OData PATCH (по Ref_Key, GUID).",
      updateDocumentSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleUpdateDocument(params) }],
      })),
    );

    writeTool(
      "post_document",
      "Проведение документа 1С через связанное действие OData Post(). Для оперативного проведения " +
      "указать operational=true.",
      postDocumentSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handlePostDocument(params) }],
      })),
    );

    writeTool(
      "unpost_document",
      "Отмена проведения документа 1С через связанное действие OData Unpost().",
      unpostDocumentSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleUnpostDocument(params) }],
      })),
    );

    writeTool(
      "delete_document",
      "Физическое удаление документа 1С через OData DELETE (по Ref_Key). Для обратимого удаления " +
      "предпочтительнее set_deletion_mark — он ставит пометку на удаление.",
      deleteDocumentSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleDeleteDocument(params) }],
      })),
    );

    writeTool(
      "append_document_lines",
      "Добавить строки в КОНЕЦ табличной части документа, не трогая существующие (порции больших таблиц). " +
      "Сервер читает текущую таблицу, склеивает и пишет одним PATCH — при ошибке таблица остаётся прежней. " +
      "Строки — lines, lines_url (JSON) или upload_token insider. Ответ короткий: строк до/после, СуммаДокумента, " +
      "DataVersion. Не проводит.",
      appendDocumentLinesSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleAppendDocumentLines(params) }],
      })),
    );

    writeTool(
      "replace_document_lines",
      "Заменить строки табличной части начиная с from_line (номер строки с 1), остальные строки не трогаются; " +
      "новых больше, чем до конца таблицы, — лишние добавляются; truncate_after=true — хвост после заменённых удаляется. " +
      "Одним PATCH, при ошибке таблица остаётся прежней. Строки — lines, lines_url или upload_token. Не проводит.",
      replaceDocumentLinesSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleReplaceDocumentLines(params) }],
      })),
    );

    server.tool(
      "get_document_lines",
      "Чтение табличной части документа (строки, например Товары) по Ref_Key через OData $expand. Имя " +
      "табличной части зависит от конфигурации — узнать его можно через get_metadata или " +
      "describe_entity.",
      getDocumentLinesSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleGetDocumentLines(params) }],
      })),
    );
    writeTool(
      "send_rfq",
      "Отправить запрос КП поставщикам (Document_ЗапросКоммерческихПредложенийПоставщиков) — как кнопка формы " +
      "«Письма участникам» → «Отправить»: портал, письмо по шаблону запроса с тегом [RfQ #EX00-…], статусы. " +
      "Проведение по OData рассылку НЕ запускает — нужен этот инструмент. Запрос должен быть проведён. " +
      "recipients — RFQ_ИдентификаторПолучателя строк (пусто — всем, кому ещё не отправлено; повторно не шлёт). " +
      "dry_run=true — ничего не отправлять, показать would_send и статусы. Ответ — статус, дата отправки и " +
      "ошибка по каждому получателю.",
      sendRfqSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleSendRfq(params) }],
      })),
    );
    writeTool(
      "fill_purchase_by_documents",
      "Кнопка «Заполнить по документам» импортного приобретения (Document_ПриобретениеТоваровУслуг) — тот же код, что в " +
      "форме 1С: разбор прикреплённых инвойсов/спецификаций, подбор строк открытых заказов поставщику. mode=preview — " +
      "ничего не пишет; mode=fill — заполняет товары и записывает черновик (без проведения; проведённый не трогает). " +
      "Разбор файлов идёт до 5 минут: если ответ state=running — повторите вызов с job_id. Ответ: ошибка 1С полным " +
      "текстом, итоги (инвойс/документ/разница), несопоставленные, «не поставлено», протокол; detail=full — все строки.",
      fillPurchaseByDocumentsSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleFillPurchaseByDocuments(params) }],
      })),
    );
    writeTool(
      "fill_customs_declaration",
      "Кнопка «Заполнить ГТД» импортного приобретения — тот же код, что в форме 1С: находит выпущенную ДТ в insider по " +
      "инвойсу (или dt_number), проверяет принадлежность, разносит строки приобретения по товарам ДТ, считает 4 " +
      "контрольных равенства (разделы = товары ДТ; каждая строка в одном разделе; сумма строк раздела = графа 42; " +
      "сбор+пошлина+АД+НДС = платежи ДТ). mode=preview — ничего не пишет; check — запись с откатом транзакции + проверка " +
      "заполнения; write — создаёт/перезаполняет НЕПРОВЕДЁННУЮ «Таможенную декларацию (импорт)» (проведённую не меняет, " +
      "вторую не создаёт), прикладывает файлы ДТ и протокол. Предупреждения/нарушенные равенства блокируют write без " +
      "force=true. Ответ: ошибка 1С полным текстом, Контроль, Предупреждения, Несопоставленные, протокол, declaration_ref.",
      fillCustomsDeclarationSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleFillCustomsDeclaration(params) }],
      })),
    );
    writeTool(
      "move_mail_to_folder",
      "Перенести входящие письма (до 50) в папку той же учётной записи штатной командой 1С:CRM «Переместить в " +
      "папку»: папка письма в 1С меняется сразу, на почтовом сервере письмо переедет при ближайшей загрузке почты " +
      "(отложенная операция IMAP). Писать в регистры папок напрямую не нужно — это стирается синхронизацией. Папку " +
      "«Удаленные» не принимает. Ответ: по каждому письму перенесено / уже в папке / ошибка 1С.",
      moveMailSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleMoveMail(params) }],
      })),
    );
    writeTool(
      "load_statement_file",
      "Загрузить выписку из файла 1CClientBankExchange (как форма «Загрузка выписки» КлиентБанка): только счета из " +
      "accounts, остальные счета файла не трогаются; уже загруженное находится и не дублируется; остатки по данным " +
      "выписки записываются; документы создаются НЕПРОВЕДЁННЫМИ. dry_run=true (по умолчанию) — только разобрать " +
      "файл: период и число документов по счёту. Ответ: по каждому счёту документы (ссылки, номер, сумма, ошибки " +
      "загрузки) или ошибка 1С. Счета ДиректБанка из файла не грузить.",
      loadStatementSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleLoadStatement(params) }],
      })),
    );
    writeTool(
      "set_interaction_subject",
      "Привязать письмо (звонок, встречу) к предмету — интересу, заказу клиента, претензии — на ВСЮ цепочку переписки " +
      "штатным методом БСП (как поле «Предмет» в форме письма): письмо станет видно в предмете. Писать регистр " +
      "ПредметыПапкиВзаимодействий через write_information_register не нужно — запись по письму уже есть, цепочка " +
      "останется рваной. Пример: {interaction_ref: \"fd3ae9f0-…\", subject_ref: \"<Ref_Key интереса>\", " +
      "subject_type: \"Document_CRM_Интерес\"}. Ответ: сколько взаимодействий цепочки получили предмет, прежний предмет.",
      setInteractionSubjectSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleSetInteractionSubject(params) }],
      })),
    );
    writeTool(
      "set_interaction_reviewed",
      "Отметить письма (до 50) «Рассмотрено» (или снять отметку, reviewed=false) штатным методом БСП, как команда " +
      "списка писем: предмет и папка письма не меняются, счётчики непрочитанного пересчитываются. Для писем, по которым " +
      "интерес не нужен: рассылки, уведомления, поздравления. Пример: {refs: [\"a2789be4-…\"], reviewed: true}. " +
      "Ответ: по каждому письму — отмечено / уже было / ошибка 1С.",
      setInteractionReviewedSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleSetInteractionReviewed(params) }],
      })),
    );
    writeTool(
      "set_original_state",
      "Состояние оригинала первичного документа (учёт оригиналов УТ): по умолчанию «Оригинал получен», штатным методом " +
      "БСП — как команда «Состояние оригинала» в списке документов (печатные формы и общее состояние, журнал). Регистр " +
      "СостоянияОригиналовПервичныхДокументов напрямую не писать и не читать odata_query (тяжёлый запрос). Документ должен " +
      "быть проведён. dry_run=true — только текущее состояние. Пример: {document_type: \"Document_ПриобретениеТоваровУслуг\", " +
      "document_ref: \"<Ref_Key>\"}. Ответ: ok, previous_state(_ref), current_state(_ref), result (Изменено/НеИзменено/НеПроведено), error.",
      setOriginalStateSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleSetOriginalState(params) }],
      })),
    );
    server.tool(
      "list_bank_accounts",
      "Банковские счета организаций 1С УТ: банк (БИК), номер, валюта, способ обмена (directbank — 1С:ДиректБанк, file — " +
      "только файлом), даты последней загруженной выписки; для ДиректБанка — требует ли банк SMS и сохранён ли у текущего " +
      "пользователя пароль для Claude. Только чтение.",
      listBankAccountsSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleListBankAccounts(params) }],
      })),
    );
    server.tool(
      "get_bank_sync_status",
      "Статус загрузки выписок ДиректБанка по job_id (из bank_statements_start/sms): running/done, по каждому счёту — " +
      "создано, уже было загружено, созданные документы (ссылки), требующие внимания (контрагент не определён и т.п.), " +
      "ошибки банка дословно. Только чтение.",
      getBankSyncStatusSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleGetBankSyncStatus(params) }],
      })),
    );
    writeTool(
      "bank_statements_start",
      "«Загрузи выписку через ДиректБанк» (1С УТ): по всем действующим настройкам 1С:ДиректБанк входит в банк под " +
      "паролем, который пользователь сам сохранил в 1С кнопкой «Пароль банка для Claude» (пароль в чат НЕ просить), " +
      "запрашивает выписки по рублёвым счетам с даты последней загрузки по сегодня и загружает их в поступления/списания " +
      "БЕЗ проведения (автор — пользователь, под которым идёт вызов; уже загруженные не дублируются). Если банк прислал " +
      "SMS — статус sms_required с маской телефона: спросите код у пользователя и вызовите bank_statements_sms. " +
      "need_password — пароль не сохранён, передайте пользователю инструкцию из message. dry_run=true — только что " +
      "настроено, без обращения к банку. Ответ по каждому банку и счёту: создано документов, уже было загружено, ошибки " +
      "банка дословно. Ожидание выписок банка — до нескольких минут: при state=running повторите с job_id (вызов сам ждёт " +
      "до 50 с — сразу повторять можно).",
      bankStatementsStartSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleBankStatementsStart(params) }],
      })),
    );
    writeTool(
      "bank_statements_sms",
      "Второй шаг загрузки выписок ДиректБанка: код из SMS, который пользователь получил после bank_statements_start " +
      "(sms_code — если код ждёт один банк, codes {БИК: код} — если несколько). Завершает вход в банк, запрашивает и " +
      "загружает выписки без проведения. Код не повторяйте в ответе пользователю. job_id задания start сюда НЕ передавайте — " +
      "только код. При state=running — повторите bank_statements_sms с одним job_id (без кода), вызов ждёт до 50 с.",
      bankStatementsSmsSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleBankStatementsSms(params) }],
      })),
    );
  }

  if (modules.has("registers")) {
    server.tool(
      "get_register",
      "Чтение данных регистров сведений и накопления 1С через OData 3.0." + PAGING_NOTE,
      getRegisterSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleGetRegister(params) }],
      })),
    );

    writeTool(
      "write_information_register",
      "Запись в независимый регистр сведений (OData POST на InformationRegister_*).",
      writeInformationRegisterSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleWriteInformationRegister(params) }],
      })),
    );

    server.tool(
      "get_accumulation_balance",
      "Остатки регистра накопления через виртуальный метод OData Balance(Period=…,Condition=…). Без " +
      "указания периода возвращает текущие остатки.",
      getAccumulationBalanceSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleGetAccumulationBalance(params) }],
      })),
    );
  }

  if (modules.has("reports")) {
    server.tool(
      "get_report",
      "Получение данных HTTP-сервиса конфигурации 1С (/hs/...) или штатной публикации OData " +
      "по относительному пути. Другие адреса на сервере 1С (/e1cib/, служебные точки " +
      "публикации) отклоняются.",
      getReportSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleGetReport(params) }],
      })),
    );

    server.tool(
      "list_reports",
      "Типовые отчёты 1С, доступные ТЕКУЩЕМУ пользователю 1С (его права): без аргументов или search — список " +
      "{report, title}; report=Имя — варианты, параметры (имя, тип, обязательность) и поля отбора этого отчёта. " +
      "Дальше — run_report.",
      listReportsSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleListReports(params) }],
      })),
    );

    server.tool(
      "run_report",
      "Сформировать типовой отчёт 1С штатно (как кнопка «Сформировать», с логикой модуля отчёта) под текущим " +
      "пользователем 1С: вариант, период {from,to} или {date}, параметры, отборы (ссылки — GUID, ИНН или " +
      "наименование). Ответ rows — строки ячеек табличного документа (лимит max_rows, по умолчанию 2000, флаг " +
      "truncated); format=xlsx — файл по ссылке на час. Цифры совпадают с интерфейсом 1С — для взаиморасчётов, " +
      "остатков, выручки и себестоимости используйте его, а не самостоятельные запросы к регистрам. " +
      "Долгий отчёт (дольше wait_seconds, по умолчанию 25 с) — ответ status=running и job_id, результат — get_report_result.",
      runReportSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleRunReport(params) }],
      })),
    );

    server.tool(
      "get_report_result",
      "Результат долгого отчёта по job_id из run_report (status=running). Ждёт готовности до wait_seconds " +
      "(по умолчанию 25 с); ещё не готов — снова status=running. Готовый результат отдаётся один раз, хранится 30 минут.",
      getReportResultSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleGetReportResult(params) }],
      })),
    );

    server.tool(
      "get_event_log",
      "Журнал регистрации 1С (только чтение; через OData его нет): кто, когда и что менял, входы, ошибки, фоновые " +
      "задания. Отборы: date_from/date_to (время МСК; окно не больше 7 дней, по умолчанию последние 24 часа), user (имя " +
      "пользователя ИБ), event (_$Data$_.Update, _$Data$_.Post, _$Session$_.AuthenticationError…), metadata " +
      "(Документ.ЗаказКлиента), data_type+data_ref (история одного объекта), level (Ошибка…), application (1CV8C, " +
      "BackgroundJob…), comment_contains; limit — по умолчанию 200, максимум 1000. Записи от новых к старым. Журнал " +
      "огромный (сотни записей в минуту): без отборов большое окно даст только самые свежие записи (has_more) и " +
      "долгий ответ — сначала сужайте отбором (объект, пользователь, событие) и окном.",
      getEventLogSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleGetEventLog(params) }],
      })),
    );
  }

  if (modules.has("odata")) {
    server.tool(
      "odata_query",
      "Произвольный запрос OData 3.0 к любой сущности 1С. Поддерживает $filter, $select, $expand, " +
      "$orderby, $top, $skip, $inlinecount." + PAGING_NOTE,
      odataQuerySchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleODataQuery(params) }],
      })),
    );
  }

  if (modules.has("constants")) {
    server.tool(
      "get_constant",
      "Чтение значения константы 1С (Constant_*).",
      getConstantSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleGetConstant(params) }],
      })),
    );

    writeTool(
      "set_constant",
      "Запись значения константы 1С через OData PATCH (поле Value).",
      setConstantSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleSetConstant(params) }],
      })),
    );
  }

  if (modules.has("accounting")) {
    server.tool(
      "get_accounting_register",
      "Чтение записей регистра бухгалтерии (AccountingRegister_*, например Хозрасчетный — проводки) " +
      "через OData." + PAGING_NOTE,
      getAccountingRegisterSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleGetAccountingRegister(params) }],
      })),
    );

    server.tool(
      "get_accounting_balance",
      "Виртуальные таблицы регистра бухгалтерии (AccountingRegister_*): Balance / Turnovers / " +
      "BalanceAndTurnovers / RecordsWithExtDimensions / ExtDimensions. Не путать с " +
      "get_accumulation_balance — тот работает с AccumulationRegister_*, а этот с двойной записью " +
      "(счета, субконто).",
      getAccountingBalanceSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleGetAccountingBalance(params) }],
      })),
    );
  }

  if (modules.has("shortcuts")) {
    server.tool(
      "find_by_description",
      "Нечёткий поиск элементов по подстроке наименования (OData substringof по полю Description)." + PAGING_NOTE_NO_SKIP,
      findByDescriptionSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleFindByDescription(params) }],
      })),
    );

    server.tool(
      "get_by_key",
      "Получение одной записи 1С по её Ref_Key (GUID).",
      getByKeySchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleGetByKey(params) }],
      })),
    );

    server.tool(
      "count_entities",
      "Подсчёт количества записей сущности ($inlinecount, $top=0) с необязательным отбором.",
      countEntitiesSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleCountEntities(params) }],
      })),
    );

    writeTool(
      "set_deletion_mark",
      "Установка или снятие пометки на удаление (DeletionMark) у элемента справочника или документа — " +
      "обратимое удаление.",
      setDeletionMarkSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleSetDeletionMark(params) }],
      })),
    );

    server.tool(
      "get_recent_documents",
      "Последние документы указанного вида, отсортированные по дате по убыванию (при необходимости — " +
      "только проведённые)." + PAGING_NOTE_NO_SKIP,
      getRecentDocumentsSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleGetRecentDocuments(params) }],
      })),
    );
  }

  if (modules.has("batch")) {
    writeTool(
      "batch_create_documents",
      "Параллельное создание N документов 1С (от 1 до 100 за вызов). 1С не поддерживает OData $batch " +
      "— пакет собирается на стороне клиента, с ограничением параллелизма и отчётом об успехе или " +
      "ошибке по каждой позиции.",
      batchCreateDocumentsSchema.shape,
      withErrorHandling(async (params) => {
        // Политика 2.6: пакет больше порога от человека — сначала подтверждение (approve_write).
        const gate = bulkApprovalGate("batch_create_documents", params.documents.length, params);
        if (gate) return { content: [{ type: "text", text: JSON.stringify(gate) }] };
        return { content: [{ type: "text", text: await handleBatchCreateDocuments(params) }] };
      }),
    );

    writeTool(
      "batch_update_catalog_items",
      "Параллельное изменение N элементов справочников (от 1 до 100). Каждый элемент правится через " +
      "OData PATCH по своему Ref_Key. По каждой позиции отдельно сообщается успех или ошибка; отказ " +
      "части позиций не прерывает пакет.",
      batchUpdateCatalogItemsSchema.shape,
      withErrorHandling(async (params) => {
        // Политика 2.6: пакет больше порога от человека — сначала подтверждение (approve_write).
        const gate = bulkApprovalGate("batch_update_catalog_items", params.updates.length, params);
        if (gate) return { content: [{ type: "text", text: JSON.stringify(gate) }] };
        return { content: [{ type: "text", text: await handleBatchUpdateCatalogItems(params) }] };
      }),
    );

    server.tool(
      "batch_query",
      "Параллельное выполнение N запросов OData к 1С (от 1 до 50). Результат по каждому запросу " +
      "возвращается отдельно. Соединения на стороне сервера нет (1С не поддерживает $batch) — " +
      "объединять результаты нужно на стороне клиента. Данные каждого запроса — тот же конверт " +
      "`{ value, returned, has_more, next_skip }`, что и у одиночных читающих инструментов.",
      batchQuerySchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleBatchQuery(params) }],
      })),
    );
  }

  if (modules.has("changes")) {
    server.tool(
      "poll_changes_since",
      "Опрос сущности 1С на предмет строк, изменённых после указанной отметки времени. 1С не " +
      "поддерживает webhooks — вызывать по расписанию (каждые 30–300 с). Возвращает строки и " +
      "`next_cursor` для следующего опроса.",
      pollChangesSinceSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handlePollChangesSince(params) }],
      })),
    );

    server.tool(
      "list_subscriptions",
      "Фиксирует, что 1С не поддерживает подписку на события через webhooks. Возвращает пустой список " +
      "и подсказку обходного пути (использовать poll_changes_since). Нужен, чтобы модель не " +
      "выдумывала несуществующие сценарии подписки.",
      listSubscriptionsSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleListSubscriptions(params) }],
      })),
    );
  }

  if (modules.has("files")) {
    writeTool(
      "attach_file",
      "Прикрепить файл к объекту 1С (счёт к заказу поставщику, оффер к интересу и т.п.) или положить " +
      "его в папку раздела «Файлы». Файл передаётся содержимым в base64 ИЛИ ссылкой source_url — по " +
      "ссылке сервер скачает сам, и для больших файлов это единственный разумный путь. Запись идёт " +
      "штатно через БСП (HTTP-сервис расширения MCP_Файлы): способ хранения — из настроек базы (том), " +
      "у файлов папок создаётся версия. Раздел «Файлы»: owner_type = Catalog_ПапкиФайлов и folder_path " +
      "«Декларации соответствия/Поставщик/…» — недостающие папки создаются (create_folders=false — ошибка). " +
      "Тот же файл в папке уже есть — ошибка; on_conflict=new_version кладёт следующую версию, skip — пропускает. " +
      "Параметр folder кладёт обычное вложение в папку карточки владельца («Валютный контроль», «1. Для таможни»; " +
      "вложенная — через «/»); с create_folders=true недостающая папка создаётся. Запись — под вашим пользователем 1С: " +
      "нужны права на файлы этого владельца.",
      attachFileSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleAttachFile(params) }],
      })),
    );

    writeTool(
      "create_file_folder",
      "Создать папку в карточке присоединённых файлов владельца — договора, документа, партнёра и т.п. " +
      "(как кнопка «Создать папку» на вкладке файлов). Вложенная — через «/». Уже есть — возвращается " +
      "существующая (existed=true), дубль не создаётся. Для раздела «Файлы» папки создаёт attach_file/folder_path. " +
      "Запись идёт под вашим пользователем 1С через HTTP-сервис MCP_Файлы.",
      createFileFolderSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleCreateFileFolder(params) }],
      })),
    );

    server.tool(
      "list_attached_files",
      "Список присоединённых файлов объекта 1С по его Ref_Key. Содержимое не возвращает — " +
      "только карточки (имя, расширение, размер, дата, способ хранения). Для папки раздела «Файлы» — " +
      "owner_type = Catalog_ПапкиФайлов, файлы только самой папки (с подпапками — find_attached_files).",
      listAttachedFilesSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleListAttachedFiles(params) }],
      })),
    );

    server.tool(
      "get_attached_file",
      "Скачать присоединённый файл: карточка плюс содержимое в base64 — из базы или из тома на диске. " +
      "Для файлов раздела «Файлы» (owner_type = Catalog_ПапкиФайлов) отдаётся текущая версия. " +
      "Тяжелее пары десятков килобайт — export_attached_files.",
      getAttachedFileSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleGetAttachedFile(params) }],
      })),
    );

    server.tool(
      "find_attached_files",
      "Найти файлы сразу по многим типам владельцев: отбор по дате создания, владельцу, " +
      "имени, расширению. Единой таблицы всех присоединённых файлов в 1С нет — у каждого " +
      "типа владельца свой справочник, поэтому инструмент обходит их пачкой. folder_ref / folder_path — " +
      "поиск в папке раздела «Файлы» вместе с подпапками (recursive). Содержимое не " +
      "возвращает, только карточки; за байтами — get_attached_file.",
      findAttachedFilesSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleFindAttachedFiles(params) }],
      })),
    );

    server.tool(
      "export_attached_files",
      "Выгрузить файлы ссылками: кладёт их на бэкенд и возвращает ссылки со сроком жизни в час. " +
      "Больше десяти файлов складываются в один архив — это поведение по умолчанию, управляется archive. " +
      "Для всего, что тяжелее пары десятков килобайт, использовать именно этот инструмент, а не " +
      "get_attached_file: ответ любого инструмента обрезается на 50 000 символов, то есть ~37 КБ " +
      "исходного файла, и base64 всё равно занял бы контекст модели.",
      exportAttachedFilesSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleExportAttachedFiles(params) }],
      })),
    );

    server.tool(
      "list_file_folders",
      "Дерево папок раздела «Файлы» (Catalog_ПапкиФайлов): Ref_Key, имя, полный путь, родитель, " +
      "пометка удаления, число файлов в папке и с подпапками. root_path — только одна ветка.",
      listFileFoldersSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleListFileFolders(params) }],
      })),
    );
  }

  // ── Write-safety gate (ONEC_WRITE_MODE=preview|approval) ──
  // Off by default: writes behave exactly as before and these tools do not exist.
  // В deny одобрять нечего — пишущих инструментов в реестре нет.
  const gateMode = getWriteMode();
  if (auditEnabled()) {
    server.tool(
      "get_audit_log",
      "Журнал аудита вызовов aprovodka (только администратор): кто, когда, через какой клиент, какой " +
      "инструмент с какими аргументами (секреты и содержимое файлов замаскированы), статус " +
      "ok/error/denied/approval_required, длительность, размер ответа, что записано в 1С. Новые сверху. " +
      "Даты — YYYY-MM-DD (UTC), по умолчанию сегодня; user — подстрока логина/почты.",
      getAuditLogSchema.shape,
      withErrorHandling(async (params) => {
        if (!currentAuditCtx()?.admin) {
          throw new Error("get_audit_log доступен только администратору (super-admin в insider).");
        }
        return { content: [{ type: "text", text: JSON.stringify(readAuditLog(params)) }] };
      }),
    );
  }

  if (gateMode === "preview" || gateMode === "approval" || approvalPolicyEnabled()) {
    server.tool(
      "approve_write",
      "Одобрение ОДНОЙ отложенной операции записи в 1С по значению op_hash из её предпросмотра. " +
      "Одобрение одноразовое и с ограниченным сроком: после него нужно повторить тот же самый вызов " +
      "инструмента записи, чтобы операция выполнилась. Вызывать только после явного согласия человека " +
      "— никогда не одобрять собственный предпросмотр без участия пользователя.",
      approveWriteSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleApproveWrite(params) }],
      })),
    );

    server.tool(
      "rollback_write",
      "Отмена уже выполненной обратимой записи по токену отката из её результата (проведение → отмена " +
      "проведения, отмена → проведение, изменение полей → восстановление прежних значений, снятие или " +
      "установка DeletionMark). Действует один раз. У физического удаления и создания записи токена " +
      "отката нет — эти операции необратимы.",
      rollbackWriteSchema.shape,
      withErrorHandling(async (params) => ({
        content: [{ type: "text", text: await handleRollbackWrite(params) }],
      })),
    );
  }

  // ── Prompts — guided multi-tool workflows over the tools above ──
  // Always registered (independent of ONEC_SERVICES); ship with the npm package
  // so any MCP client gets them without a separate skill install.

  server.prompt(
    "inventory-database",
    "Inventory an unfamiliar 1C database — discover entities, counts and key fields.",
    {},
    async () => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text:
              "Inventory this 1C database step by step:\n" +
              "1. Call `get_config_preset` first — it works offline and tells you which " +
              "configuration (БП / УТ / ЗУП / ERP) you are likely looking at, with its typical " +
              "entity names and pitfalls. Treat entities marked confidence:\"common\" as hints " +
              "to verify, never as confirmed names.\n" +
              "2. Call `list_entities` per group instead of grouping by hand: " +
              "type=catalogs, documents, registers (all four kinds), charts, constants, " +
              "journals, reports. Use type=all only for what no filter covers " +
              "(ExchangePlan_, BusinessProcess_, Task_).\n" +
              "3. For the 5-10 most relevant entities, call `count_entities` to get row counts.\n" +
              "4. Call `describe_entity` on the key catalogs and document types to learn their fields " +
              "(use `get_metadata` only if you need exact OData types).\n" +
              "Finish with a compact summary: a table of entity groups with counts, then the field " +
              "lists of the most important entities.",
          },
        },
      ],
    }),
  );

  server.prompt(
    "find-and-post-document",
    "Find a 1C document and post (провести) it — with a mandatory human confirmation before the write.",
    {
      query: z
        .string()
        .describe("Document number (e.g. ТД-00123) or a Description substring to search for"),
      document_type: z
        .string()
        .optional()
        .describe("Document_* type if known — narrows the search"),
    },
    async ({ query, document_type }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text:
              `Find and then post a 1C document. Search term: "${query}".\n` +
              (document_type
                ? `Document type: ${document_type}.\n`
                : "First ask me which Document_* type to search if it's not obvious.\n") +
              "1. Locate it: if the term is a number use `get_document_by_number`; if it's text use `find_by_description`.\n" +
              "2. Show me its key fields and its tabular sections via `get_document_lines` so I can verify it's the right, complete document.\n" +
              "3. STOP and ask me to confirm — do NOT call `post_document` without my explicit 'yes'. Also ask whether to use operational posting (operational=true).\n" +
              "4. After I confirm, call `post_document`. Report the result; if it fails, read the 1C error hint and propose a fix.",
          },
        },
      ],
    }),
  );

  server.prompt(
    "reconcile-balances",
    "Reconcile accumulation-register balances (остатки) against the underlying movements.",
    {
      register_name: z
        .string()
        .describe("Accumulation register name, e.g. ОстаткиТоваровНаСкладах"),
      period: z
        .string()
        .optional()
        .describe("Snapshot date YYYY-MM-DDTHH:MM:SS; omit for current balances"),
    },
    async ({ register_name, period }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text:
              `Reconcile the accumulation register "${register_name}".\n` +
              `1. Call \`get_accumulation_balance\` (register_name="${register_name}"` +
              (period ? `, period="${period}"` : "") +
              ") to get the остатки.\n" +
              `2. Call \`get_register\` (register_type="AccumulationRegister", register_name="${register_name}") ` +
              "to read the movements (приход/расход).\n" +
              "3. Aggregate the movements per dimension and compare against the balance.\n" +
              "4. Report any discrepancies (balance ≠ sum of movements) as a table; if everything reconciles, say so. " +
              "Treat the Balance() result as authoritative and flag movement rows that don't add up.",
          },
        },
      ],
    }),
  );

  return server;
}
