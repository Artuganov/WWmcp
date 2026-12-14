/**
 * Почта и выписки через HTTP-сервис расширения MCP_Файлы (/hs/aprovodka), под пользователем 1С вызывающего:
 *   POST {service}/mail/move        — перенос входящих писем в папку штатной командой 1С:CRM
 *                                     (регистры папок + отложенная операция IMAP: на почтовом сервере письмо
 *                                     переедет при ближайшей загрузке почты);
 *   POST {service}/statements/load  — загрузка выписки 1CClientBankExchange по указанным счетам штатной обработкой
 *                                     «Загрузка выписки» (КлиентБанк): остатки по выписке, поиск уже загруженного,
 *                                     создание документов без проведения. dry_run по умолчанию.
 *
 * Ограничения на стороне сервера (env, необязательные):
 *   ONEC_STATEMENT_FILE_ACCOUNTS — номера счетов через запятую, которые разрешено грузить из файла
 *                                  (остальные — отказ до вызова 1С; «один счёт — один канал»);
 *   ONEC_MAIL_MOVE_FOLDERS       — GUID папок через запятую, куда разрешён перенос.
 */

import { z } from "zod";
import { oneCServicePost, oneCServiceRead } from "../client.js";

function service(): string {
  const raw = process.env["ONEC_REPORTS_SERVICE"]?.trim() || "/hs/aprovodka";
  return "/" + raw.replace(/^\/+|\/+$/g, "");
}

function envList(name: string): string[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const moveMailSchema = z.object({
  refs: z
    .array(z.string().regex(GUID, "GUID"))
    .min(1)
    .max(50)
    .describe("Ref_Key входящих писем (Document_ЭлектронноеПисьмоВходящее), до 50"),
  folder: z.string().regex(GUID, "GUID").describe("Ref_Key папки (Catalog_ПапкиЭлектронныхПисем) той же учётной записи"),
});

export async function handleMoveMail(p: z.infer<typeof moveMailSchema>): Promise<string> {
  const allowed = envList("ONEC_MAIL_MOVE_FOLDERS");
  if (allowed.length && !allowed.includes(p.folder.toLowerCase())) {
    throw new Error(`Перенос в папку ${p.folder} не разрешён на этом сервере (ONEC_MAIL_MOVE_FOLDERS)`);
  }
  const r = await oneCServicePost(`${service()}/mail/move`, { refs: p.refs, folder: p.folder }, 120_000);
  return JSON.stringify(r);
}

export const loadStatementSchema = z.object({
  file_base64: z
    .string()
    .min(16)
    .describe("Содержимое файла выписки 1CClientBankExchange (.txt) в base64 — байты как есть, кодировку 1С берёт из настройки счёта"),
  accounts: z
    .array(z.string().regex(/^\d{20}$/, "номер счёта — 20 цифр"))
    .min(1)
    .describe("Номера счетов из файла, которые грузить; остальные счета файла не трогаются"),
  dry_run: z.boolean().optional().describe("По умолчанию true: только разобрать файл и показать период/число документов"),
  create_counterparties: z.boolean().optional().describe("Создавать ли не найденных контрагентов (по умолчанию false)"),
});

/** Загрузка выписки долгая (поиск, создание документов, регистры) — свой таймаут. */
function loadTimeout(): number {
  const n = Number(process.env["ONEC_STATEMENT_TIMEOUT_MS"]);
  return Number.isFinite(n) && n >= 30_000 ? n : 300_000;
}

export async function handleLoadStatement(p: z.infer<typeof loadStatementSchema>): Promise<string> {
  const allowed = envList("ONEC_STATEMENT_FILE_ACCOUNTS");
  if (allowed.length) {
    const bad = p.accounts.filter((a) => !allowed.includes(a.toLowerCase()));
    if (bad.length) {
      throw new Error(
        `Счета ${bad.join(", ")} не разрешено грузить из файла на этом сервере (ONEC_STATEMENT_FILE_ACCOUNTS) — ` +
          "их выписки идут другим каналом (ДиректБанк)",
      );
    }
  }
  const body = {
    file_base64: p.file_base64.replace(/\s+/g, ""),
    accounts: p.accounts,
    dry_run: p.dry_run ?? true,
    create_counterparties: p.create_counterparties ?? false,
  };
  // dry_run ничего не пишет — мимо write-safety; настоящая загрузка — через защиту записи.
  const r = body.dry_run
    ? await oneCServiceRead(`${service()}/statements/load`, body, loadTimeout())
    : await oneCServicePost(`${service()}/statements/load`, body, loadTimeout());
  return JSON.stringify(r);
}
