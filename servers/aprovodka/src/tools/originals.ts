/**
 * Состояние оригинала первичного документа (УТ, БСП «Учет оригиналов первичных документов») через HTTP-сервис
 * расширения MCP_Файлы: POST {service}/originals/state (insider #qjtzo, Диадок → «В 1С»).
 *
 * 1С пишет штатным УчетОригиналовПервичныхДокументов.УстановитьНовоеСостояниеОригинала — как команда «Состояние
 * оригинала» в списке документов (право на регистр, проведённость, блокировка, печатные формы + общее состояние).
 * Регистр СостоянияОригиналовПервичныхДокументов писать напрямую нельзя (измерение «любая ссылка», общее состояние
 * считается из печатных форм), читать его через odata_query тоже не надо — тяжёлый запрос.
 * Учёт оригиналов в базе выключен — 1С вернёт ok:false с причиной, опцию никто не включает.
 */

import { z } from "zod";
import { oneCServicePost } from "../client.js";
import { normaliseObjectType } from "./interactions.js";

function service(): string {
  const raw = process.env["ONEC_REPORTS_SERVICE"]?.trim() || "/hs/aprovodka";
  return "/" + raw.replace(/^\/+|\/+$/g, "");
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Предопределённое «Оригинал получен» в УТ (Catalog_СостоянияОригиналовПервичныхДокументов, ОригиналПолучен). */
export const ORIGINAL_RECEIVED_HINT = "«Оригинал получен»";

export const setOriginalStateSchema = z.object({
  document_type: z
    .string()
    .min(1)
    .describe("Тип документа: Document_ПриобретениеТоваровУслуг, Document_РеализацияТоваровУслуг… (StandardODATA. можно не убирать)"),
  document_ref: z.string().regex(GUID, "GUID").describe("Ref_Key документа"),
  state_ref: z
    .string()
    .regex(GUID, "GUID")
    .optional()
    .describe(
      "Ref_Key состояния из Catalog_СостоянияОригиналовПервичныхДокументов; по умолчанию предопределённое «Оригинал получен». " +
        "«Оригиналы не все» 1С вычисляет сама — его не передавать",
    ),
  dry_run: z.boolean().optional().describe("true — только прочитать текущее состояние и проверить, что запись возможна"),
});

export async function handleSetOriginalState(p: z.infer<typeof setOriginalStateSchema>): Promise<string> {
  const type = normaliseObjectType(p.document_type, "Document_");
  if (!type.startsWith("Document_")) throw new Error(`document_type «${p.document_type}» — не документ`);
  const body: Record<string, unknown> = { type, ref: p.document_ref.toLowerCase() };
  if (p.state_ref) body["state_ref"] = p.state_ref.toLowerCase();
  if (p.dry_run) body["dry_run"] = true;
  const r = await oneCServicePost(`${service()}/originals/state`, body, 120_000);
  return JSON.stringify(r);
}
