/**
 * Папки в карточке присоединённых файлов владельца (договор, документ…):
 * группы того же справочника *ПрисоединенныеФайлы с ВладелецФайла.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { handleAttachFile, handleCreateFileFolder, explainServiceError } from "../src/tools/files.js";
import { resetClient } from "../src/client.js";

const CONTRACT = "1bf67900-fb81-11f0-996d-ea86caf99dbc";
const VK = "3a6aa058-fa06-11f1-9a78-bc2411e974da";
const FILE = "44444444-4444-4444-4444-444444444444";
const EMPTY = "00000000-0000-0000-0000-000000000000";
const PDF = Buffer.from("%PDF-1.4 test").toString("base64");
const CAT = "Catalog_ДоговорыКонтрагентовПрисоединенныеФайлы";

type Call = { method: string; url: string; body: unknown };
type Route = (c: Call) => { status?: number; data: unknown } | undefined;

let calls: Call[];

function serve(...routes: Route[]) {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const c: Call = {
        method: init?.method ?? "GET",
        url: decodeURIComponent(String(url)),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      };
      calls.push(c);
      for (const r of routes) {
        const hit = r(c);
        if (hit) {
          const status = hit.status ?? 200;
          return {
            ok: status < 400,
            status,
            statusText: String(status),
            text: () => Promise.resolve(typeof hit.data === "string" ? hit.data : JSON.stringify(hit.data)),
            headers: new Map(),
          };
        }
      }
      throw new Error(`Не ждал запроса: ${c.method} ${c.url}`);
    }),
  );
}


const sameName = (c: Call) =>
  c.method === "GET" && c.url.includes(`/${CAT}?`) && c.url.includes("Description eq") && !c.url.includes("IsFolder")
    ? { data: { value: [] } }
    : undefined;

describe("папки карточки файлов владельца", () => {
  const originalEnv = { ...process.env };
  beforeEach(() => {
    process.env["ONEC_BASE_URL"] = "http://localhost:8080/base";
    process.env["ONEC_LOGIN"] = "admin";
    process.env["ONEC_PASSWORD"] = "secret";
    delete process.env["ONEC_FILES_SERVICE"];
    resetClient();
  });
  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetClient();
  });

  it("attach_file: папку ищет/создаёт сервис до записи файла, без PATCH", async () => {
    serve(sameName, (c) =>
      c.method === "POST" && c.url.endsWith("/hs/mcpfiles/add")
        ? { data: { ok: true, file_ref: FILE, files_catalog: CAT, method: "РаботаСФайлами.ДобавитьФайл",
            storage_type: "ВТомахНаДиске", folder_ref: VK, created_folders: ["Валютный контроль"] } }
        : undefined,
    );
    const out = JSON.parse(await handleAttachFile({
      owner_type: "Catalog_ДоговорыКонтрагентов", owner_ref_key: CONTRACT, file_name: "ВБК.pdf",
      content_base64: PDF, folder: "Валютный контроль", create_folders: true, on_conflict: "skip",
    }));
    expect(out).toMatchObject({ ref_key: FILE, folder_ref_key: VK, created_folders: ["Валютный контроль"], via: "hs" });
    const add = calls.find((c) => c.url.endsWith("/add"));
    expect(add?.body).toMatchObject({ owner_type: "Catalog_ДоговорыКонтрагентов", folder: "Валютный контроль", create_folders: true });
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("attach_file без create_folders не просит сервис создавать папку", async () => {
    serve((c) =>
      c.method === "POST" && c.url.endsWith("/hs/mcpfiles/add")
        ? { data: { ok: true, file_ref: FILE, files_catalog: CAT, folder_ref: VK, created_folders: [] } }
        : undefined,
    );
    await handleAttachFile({
      owner_type: "Catalog_ДоговорыКонтрагентов", owner_ref_key: CONTRACT, file_name: "a.pdf",
      content_base64: PDF, folder: "Валютный контроль",
    });
    expect(calls[0].body).toMatchObject({ folder: "Валютный контроль", create_folders: false });
  });

  it("старое расширение (нет folder_ref в ответе): папку находит aprovodka и переносит PATCH", async () => {
    serve(
      (c) => (c.method === "POST" && c.url.endsWith("/hs/mcpfiles/add")
        ? { data: { ok: true, file_ref: FILE, files_catalog: CAT } } : undefined),
      (c) => (c.method === "GET" && c.url.includes(`/${CAT}?`) && c.url.includes("IsFolder eq true")
        ? { data: { value: [{ Ref_Key: VK, Description: "Валютный контроль" }] } } : undefined),
      (c) => (c.method === "PATCH" ? { data: {} } : undefined),
    );
    const out = JSON.parse(await handleAttachFile({
      owner_type: "Catalog_ДоговорыКонтрагентов", owner_ref_key: CONTRACT, file_name: "a.pdf",
      content_base64: PDF, folder: "Валютный контроль",
    }));
    expect(out.folder_ref_key).toBe(VK);
    expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ Parent_Key: VK });
  });

  it("Access violation! объясняется как нехватка прав, а не сбой", async () => {
    serve((c) => (c.url.endsWith("/hs/mcpfiles/add") ? { data: { ok: false, error: "Access violation!" } } : undefined));
    await expect(handleAttachFile({
      owner_type: "Catalog_ДоговорыКонтрагентов", owner_ref_key: CONTRACT, file_name: "a.pdf", content_base64: PDF,
    })).rejects.toThrow(/нет права добавлять файлы в Catalog_ДоговорыКонтрагентовПрисоединенныеФайлы/);
    expect(explainServiceError("Нормальная ошибка", "x")).toBe("Нормальная ошибка");
  });

  it("create_file_folder через сервис /folder", async () => {
    serve((c) => (c.method === "POST" && c.url.endsWith("/hs/mcpfiles/folder")
      ? { data: { ok: true, folder_ref: VK, files_catalog: CAT, created_folders: [] } } : undefined));
    const out = JSON.parse(await handleCreateFileFolder({
      owner_type: "Catalog_ДоговорыКонтрагентов", owner_ref_key: CONTRACT, folder: "Валютный контроль",
    }));
    expect(out).toMatchObject({ folder_ref_key: VK, existed: true, via: "hs" });
    expect(calls[0].body).toMatchObject({ owner_ref: CONTRACT, folder: "Валютный контроль", create_folders: true });
  });

  it("create_file_folder: нет /folder (404) — группы по OData, существующее звено переиспользуется", async () => {
    const NEW = "55555555-5555-5555-5555-555555555555";
    serve(
      (c) => (c.url.includes("/hs/") ? { status: 404, data: "Not found" } : undefined),
      (c) => (c.method === "GET" && c.url.includes(`/${CAT}?`)
        ? { data: { value: [{ Ref_Key: VK, Description: "валютный контроль", Parent_Key: EMPTY }] } } : undefined),
      (c) => (c.method === "POST" && c.url.includes(`/${CAT}?`) ? { data: { Ref_Key: NEW } } : undefined),
    );
    const out = JSON.parse(await handleCreateFileFolder({
      owner_type: "Catalog_ДоговорыКонтрагентов", owner_ref_key: CONTRACT, folder: "Валютный контроль/2026",
    }));
    expect(out).toMatchObject({ folder_ref_key: NEW, created_folders: ["Валютный контроль/2026"], existed: false, via: "odata" });
    const post = calls.find((c) => c.method === "POST" && c.url.includes(CAT));
    expect(post?.body).toMatchObject({ IsFolder: true, Description: "2026", Parent_Key: VK, ВладелецФайла_Key: CONTRACT });
  });

  it("create_file_folder для раздела «Файлы» — подсказка про folder_path", async () => {
    await expect(handleCreateFileFolder({
      owner_type: "Catalog_ПапкиФайлов", owner_ref_key: CONTRACT, folder: "X",
    })).rejects.toThrow(/folder_path/);
  });
});
