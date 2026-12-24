/**
 * Взаимодействия (письма, звонки, встречи) через HTTP-сервис расширения MCP_Файлы (/hs/aprovodka),
 * под пользователем 1С вызывающего (ТЗ ЦБ-00000172445, раздел 3):
 *   POST {service}/interactions/subject   — предмет на ВСЮ цепочку переписки штатным методом БСП
 *                                           Взаимодействия.ПриЗаписиПредметаИзФормы (как «Предмет» в форме письма);
 *   POST {service}/interactions/reviewed  — признак «Рассмотрено» штатным Взаимодействия.УстановитьПризнакРассмотрено
 *                                           (предмет и папка письма не трогаются, счётчики папок/предметов пересчитываются).
 *
 * Писать InformationRegister_ПредметыПапкиВзаимодействий напрямую (write_information_register) нельзя:
 * запись по письму уже есть (ответ 1С «A record with the specified fields already exists»), а правка
 * одной записи оставит цепочку переписки рваной.
 */

import { z } from "zod";
import { oneCServicePost } from "../client.js";

function service(): string {
  const raw = process.env["ONEC_REPORTS_SERVICE"]?.trim() || "/hs/aprovodka";
  return "/" + raw.replace(/^\/+|\/+$/g, "");
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** «StandardODATA.Document_X» / «Document_X» / «X» → «Document_X» (то же, что пишет OData в *_Type). */
export function normaliseObjectType(raw: string, defaultPrefix: string): string {
  let t = String(raw || "").trim().replace(/^StandardODATA\./i, "");
  if (!t) return t;
  if (!/^(Document|Catalog|BusinessProcess|Task|ChartOfCharacteristicTypes)_/.test(t)) t = defaultPrefix + t;
  return t;
}

const INTERACTION_TYPES = [
  "Document_ЭлектронноеПисьмоВходящее",
  "Document_ЭлектронноеПисьмоИсходящее",
  "Document_ТелефонныйЗвонок",
  "Document_Встреча",
  "Document_ЗапланированноеВзаимодействие",
  "Document_СообщениеSMS",
] as const;

export const setInteractionSubjectSchema = z.object({
  interaction_ref: z.string().regex(GUID, "GUID").describe("Ref_Key письма (или звонка/встречи)"),
  interaction_type: z
    .string()
    .optional()
    .describe(
      "Тип взаимодействия, по умолчанию Document_ЭлектронноеПисьмоВходящее. Можно с префиксом StandardODATA. — как в поле *_Type",
    ),
  subject_ref: z.string().regex(GUID, "GUID").describe("Ref_Key предмета: интерес, заказ клиента, претензия…"),
  subject_type: z
    .string()
    .min(1)
    .describe(
      "Тип предмета, например Document_CRM_Интерес, Document_ЗаказКлиента, Document_ПретензияКлиента " +
        "(как в поле Предмет_Type; StandardODATA. можно не убирать). Допустимы только типы предметов взаимодействий 1С",
    ),
});

export async function handleSetInteractionSubject(p: z.infer<typeof setInteractionSubjectSchema>): Promise<string> {
  const interactionType = normaliseObjectType(p.interaction_type || "Document_ЭлектронноеПисьмоВходящее", "Document_");
  if (!(INTERACTION_TYPES as readonly string[]).includes(interactionType)) {
    throw new Error(`interaction_type «${p.interaction_type}» — не взаимодействие. Допустимо: ${INTERACTION_TYPES.join(", ")}`);
  }
  const subjectType = normaliseObjectType(p.subject_type, "Document_");
  const body = {
    interaction_ref: p.interaction_ref.toLowerCase(),
    interaction_type: interactionType,
    subject_ref: p.subject_ref.toLowerCase(),
    subject_type: subjectType,
  };
  const r = await oneCServicePost(`${service()}/interactions/subject`, body, 120_000);
  return JSON.stringify(r);
}

export const setInteractionReviewedSchema = z.object({
  refs: z
    .array(z.string().regex(GUID, "GUID"))
    .min(1)
    .max(50)
    .describe("Ref_Key взаимодействий (обычно входящих писем Document_ЭлектронноеПисьмоВходящее), до 50"),
  reviewed: z.boolean().optional().describe("true (по умолчанию) — «Рассмотрено», false — снять отметку"),
  interaction_type: z
    .string()
    .optional()
    .describe("Тип взаимодействий refs, по умолчанию Document_ЭлектронноеПисьмоВходящее"),
});

export async function handleSetInteractionReviewed(p: z.infer<typeof setInteractionReviewedSchema>): Promise<string> {
  const interactionType = normaliseObjectType(p.interaction_type || "Document_ЭлектронноеПисьмоВходящее", "Document_");
  if (!(INTERACTION_TYPES as readonly string[]).includes(interactionType)) {
    throw new Error(`interaction_type «${p.interaction_type}» — не взаимодействие. Допустимо: ${INTERACTION_TYPES.join(", ")}`);
  }
  const body = {
    refs: [...new Set(p.refs.map((r) => r.toLowerCase()))],
    reviewed: p.reviewed ?? true,
    interaction_type: interactionType,
  };
  const r = await oneCServicePost(`${service()}/interactions/reviewed`, body, 120_000);
  return JSON.stringify(r);
}
