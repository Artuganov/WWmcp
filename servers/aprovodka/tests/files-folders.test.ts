/**
 * Раздел «Файлы»: папки Catalog_ПапкиФайлов, файлы Catalog_Файлы с версиями.
 *
 * Fetch подменён маршрутизатором: отвечает по сущности и методу, а все вызовы
 * копит в calls — по ним видно, что ушло в 1С и в каком порядке.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  filesCatalogFor,
  ownerCondition,
  splitFolderPath,
  handleAttachFile,
  handleListAttachedFiles,
  handleGetAttachedFile,
  handleFindAttachedFiles,
  handleListFileFolders,
} from "../src/tools/files.js";
import { resetClient } from "../src/client.js";

const ROOT = "c9ccdef2-c92b-11f1-9279-bc2411e974da";
const HAIDE = "11111111-1111-1111-1111-111111111111";
const GOLD = "3a2e9be4-cbc1-11f1-826c-bc2411e974da";
const EMPTY = "00000000-0000-0000-0000-000000000000";
const AUTHOR = "887989f6-ce5e-11ef-81a9-7ad46af828db";
const PDF = Buffer.from("%PDF-1.4 test").toString("base64");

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

const folders = (c: Call) =>
  c.method === "GET" && c.url.includes("/Catalog_ПапкиФайлов?")
    ? {
        data: {
          value: [
            { Ref_Key: ROOT, Description: "Декларации соответствия", Parent_Key: EMPTY, DeletionMark: false },
            { Ref_Key: HAIDE, Description: "Haide Packaging", Parent_Key: ROOT, DeletionMark: false },
            { Ref_Key: GOLD, Description: "Goldstone", Parent_Key: ROOT, DeletionMark: true },
          ],
        },
      }
    : undefined;

const noSameName = (c: Call) =>
  c.method === "GET" && c.url.includes("/Catalog_Файлы?") && c.url.includes("Description eq")
    ? { data: { value: [] } }
    : undefined;

const hsOk = (c: Call) =>
  c.method === "POST" && c.url.endsWith("/hs/mcpfiles/add")
    ? {
        data: {
          ok: true,
          file_ref: "22222222-2222-2222-2222-222222222222",
          files_catalog: "Catalog_Файлы",
          version_ref: "33333333-3333-3333-3333-333333333333",
          version_number: 1,
          storage_type: "ВТомахНаДиске",
          method: "СоздатьФайлСВерсией",
        },
      }
    : undefined;

describe("раздел «Файлы» — чистые функции", () => {
  it("папка ведёт в Catalog_Файлы, сам Catalog_Файлы не переименовывается", () => {
    expect(filesCatalogFor("Catalog_ПапкиФайлов")).toBe("Catalog_Файлы");
    expect(filesCatalogFor("Catalog_Файлы")).toBe("Catalog_Файлы");
  });

  it("владелец Catalog_Файлы составной — отбор через cast", () => {
    expect(ownerCondition("Catalog_Файлы", ROOT)).toBe(`ВладелецФайла eq cast(guid'${ROOT}', 'Catalog_ПапкиФайлов')`);
    expect(ownerCondition("Catalog_ЗаказПоставщикуПрисоединенныеФайлы", ROOT)).toBe(`ВладелецФайла_Key eq guid'${ROOT}'`);
  });

  it("путь папки: крайние слэши и пробелы прощаем, пустое звено — нет", () => {
    expect(splitFolderPath(" Декларации соответствия / Haide Packaging/ ")).toEqual(["Декларации соответствия", "Haide Packaging"]);
    expect(() => splitFolderPath("А//Б")).toThrow(/пустое звено/);
    expect(() => splitFolderPath(" / ")).toThrow(/пустой/);
  });
});

describe("раздел «Файлы» — инструменты", () => {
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

  it("attach_file создаёт недостающую подпапку и пишет файл через HTTP-сервис", async () => {
    const NEW = "44444444-4444-4444-4444-444444444444";
    serve(
      folders,
      noSameName,
      (c) => (c.method === "POST" && c.url.includes("/Catalog_ПапкиФайлов?") ? { data: { Ref_Key: NEW } } : undefined),
      hsOk,
    );

    const out = JSON.parse(await handleAttachFile({
      owner_type: "Catalog_ПапкиФайлов",
      folder_path: "Декларации соответствия/Haide Packaging/Ламинат Haide PE",
      file_name: "Декларация.PDF",
      content_base64: PDF,
      author_ref_key: AUTHOR,
      create_folders: true,
    }));

    const made = calls.find((c) => c.method === "POST" && c.url.includes("Catalog_ПапкиФайлов"));
    expect(made?.body).toMatchObject({ Description: "Ламинат Haide PE", Parent_Key: HAIDE, Ответственный_Key: AUTHOR });

    const hs = calls.find((c) => c.url.endsWith("/hs/mcpfiles/add"));
    expect(hs?.body).toMatchObject({
      owner_type: "Catalog_ПапкиФайлов",
      owner_ref: NEW,
      file_name: "Декларация.PDF",
      author_ref: AUTHOR,
      content_base64: PDF,
    });
    expect(hs?.body).not.toHaveProperty("file_ref");

    expect(out).toMatchObject({
      ref_key: "22222222-2222-2222-2222-222222222222",
      version_number: 1,
      storage_type: "ВТомахНаДиске",
      created_folders: ["Декларации соответствия/Haide Packaging/Ламинат Haide PE"],
      via: "hs",
    });
    // прямой записи в регистры больше нет
    expect(calls.some((c) => c.url.includes("ХранилищеДвоичныхДанных"))).toBe(false);
  });

  it("create_folders=false — ошибка вместо создания, помеченная Goldstone не считается", async () => {
    serve(folders);
    await expect(handleAttachFile({
      owner_type: "Catalog_ПапкиФайлов",
      folder_path: "Декларации соответствия/Goldstone",
      file_name: "a.pdf",
      content_base64: PDF,
      create_folders: false,
    })).rejects.toThrow(/Goldstone.*create_folders=false/);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("тот же файл в папке: по умолчанию ошибка, new_version — следующая версия, skip — пропуск", async () => {
    const EXIST = "55555555-5555-5555-5555-555555555555";
    const same = (c: Call) =>
      c.method === "GET" && c.url.includes("/Catalog_Файлы?") && c.url.includes("Description eq 'a'")
        ? { data: { value: [{ Ref_Key: EXIST, Расширение: "pdf" }] } }
        : undefined;
    const base = { owner_type: "Catalog_ПапкиФайлов", owner_ref_key: HAIDE, file_name: "a.pdf", content_base64: PDF, create_folders: true };

    serve(same, hsOk);
    await expect(handleAttachFile(base)).rejects.toThrow(/уже есть.*new_version/);
    expect(calls.some((c) => c.url.includes("/hs/"))).toBe(false);

    serve(same, hsOk);
    const v2 = JSON.parse(await handleAttachFile({ ...base, on_conflict: "new_version" }));
    expect(calls.find((c) => c.url.includes("/hs/"))?.body).toMatchObject({ file_ref: EXIST, files_catalog: "Catalog_Файлы" });
    expect(v2.new_version).toBe(true);

    serve(same);
    const skipped = JSON.parse(await handleAttachFile({ ...base, on_conflict: "skip" }));
    expect(skipped).toMatchObject({ ref_key: EXIST, skipped: true });
  });

  it("нет расширения (404): обычное вложение пишется по-старому, файл папки — ошибка", async () => {
    const DOC = "66666666-6666-6666-6666-666666666666";
    const hs404 = (c: Call) => (c.url.includes("/hs/") ? { status: 404, data: "Not found" } : undefined);
    serve(
      hs404,
      (c) => (c.method === "GET" && c.url.includes("ХранилищеДвоичныхДанных") ? { data: { value: [] } } : undefined),
      (c) => (c.method === "POST" && c.url.includes("ХранилищеДвоичныхДанных") ? { data: { Ref_Key: "77777777-7777-7777-7777-777777777777" } } : undefined),
      (c) => (c.method === "POST" && c.url.includes("ЗаказПоставщикуПрисоединенныеФайлы") ? { data: { Ref_Key: "88888888-8888-8888-8888-888888888888" } } : undefined),
      (c) => (c.method === "POST" && c.url.includes("InformationRegister_ХранилищеФайлов") ? { data: {} } : undefined),
    );
    const out = JSON.parse(await handleAttachFile({
      owner_type: "Document_ЗаказПоставщику",
      owner_ref_key: DOC,
      file_name: "счёт.pdf",
      content_base64: PDF,
      create_folders: true,
    }));
    expect(out).toMatchObject({ via: "odata", storage_type: "ВИнформационнойБазе", ref_key: "88888888-8888-8888-8888-888888888888" });

    serve(hs404, noSameName);
    await expect(handleAttachFile({
      owner_type: "Catalog_ПапкиФайлов",
      owner_ref_key: HAIDE,
      file_name: "b.pdf",
      content_base64: PDF,
      create_folders: true,
    })).rejects.toThrow(/MCP_Файлы не установлено/);
  });

  it("list_attached_files по папке идёт в Catalog_Файлы через cast и отдаёт ВладелецФайла_Key", async () => {
    serve((c) =>
      c.url.includes("/Catalog_Файлы?")
        ? { data: { value: [{ Ref_Key: "x", Description: "a", ВладелецФайла: HAIDE, ТекущаяВерсия_Key: "v" }] } }
        : undefined,
    );
    const out = JSON.parse(await handleListAttachedFiles({ owner_type: "Catalog_ПапкиФайлов", owner_ref_key: HAIDE, top: 50 }));
    expect(calls[0].url).toContain(`ВладелецФайла eq cast(guid'${HAIDE}', 'Catalog_ПапкиФайлов')`);
    expect(out.files_catalog).toBe("Catalog_Файлы");
    expect(out.files[0]).toMatchObject({ ВладелецФайла_Key: HAIDE, ТекущаяВерсия_Key: "v" });
    expect(out.files[0]).not.toHaveProperty("ВладелецФайла");
  });

  it("get_attached_file по файлу папки читает текущую версию (байты в ИБ привязаны к версии)", async () => {
    const FILE = "99999999-9999-9999-9999-999999999999";
    const VER = "31b3b8ba-d1c1-11ef-8ad4-7ad46af828db";
    const BLOB = "7d9e2662-cf4a-11ef-81a9-7ad46af828db";
    serve(
      (c) => (c.url.includes(`Catalog_Файлы(guid'${FILE}')`)
        ? { data: { Ref_Key: FILE, Description: "Доверенность", Расширение: "pdf", ТипХраненияФайла: "ВИнформационнойБазе", ТекущаяВерсия_Key: VER } }
        : undefined),
      (c) => (c.url.includes(`Catalog_ВерсииФайлов(guid'${VER}')`)
        ? { data: { Ref_Key: VER, Description: "Доверенность", Расширение: "pdf", ТипХраненияФайла: "ВИнформационнойБазе" } }
        : undefined),
      (c) => (c.url.includes("InformationRegister_ХранилищеФайлов")
        ? { data: { value: [{ ХранилищеДвоичныхДанных_Key: BLOB }] } }
        : undefined),
      (c) => (c.url.includes(`Catalog_ХранилищеДвоичныхДанных(guid'${BLOB}')`)
        ? { data: { ДвоичныеДанные_Base64Data: PDF, Хеш: "h" } }
        : undefined),
    );
    const out = JSON.parse(await handleGetAttachedFile({ owner_type: "Catalog_ПапкиФайлов", ref_key: FILE }));
    expect(calls.find((c) => c.url.includes("ХранилищеФайлов"))?.url).toContain(`cast(guid'${VER}', 'Catalog_ВерсииФайлов')`);
    expect(out).toMatchObject({ Ref_Key: FILE, Description: "Доверенность", version_ref_key: VER, content_base64: PDF });
  });

  it("find_attached_files по папке берёт подпапки и подписывает путь", async () => {
    serve(folders, (c) =>
      c.url.includes("/Catalog_Файлы?")
        ? { data: { value: [{ Ref_Key: "f1", Description: "a", ВладелецФайла: HAIDE }] } }
        : undefined,
    );
    const out = JSON.parse(await handleFindAttachedFiles({
      folder_path: "Декларации соответствия",
      recursive: true,
      top_per_catalog: 200,
      resolve_owner: false,
    }));
    const q = calls.find((c) => c.url.includes("/Catalog_Файлы?"))!.url;
    expect(q).toContain(ROOT);
    expect(q).toContain(HAIDE);
    expect(q).not.toContain("IsFolder");
    expect(out.files[0]).toMatchObject({ folder_path: "Декларации соответствия/Haide Packaging", owner_type: "Catalog_ПапкиФайлов" });
  });

  it("list_file_folders: пути, счётчики с подпапками, помеченные скрыты", async () => {
    serve(folders, (c) =>
      c.url.includes("/Catalog_Файлы?")
        ? {
            data: {
              value: [
                { ВладелецФайла: HAIDE, ВладелецФайла_Type: "StandardODATA.Catalog_ПапкиФайлов" },
                { ВладелецФайла: HAIDE, ВладелецФайла_Type: "StandardODATA.Catalog_ПапкиФайлов" },
                { ВладелецФайла: ROOT, ВладелецФайла_Type: "StandardODATA.Catalog_ПапкиФайлов" },
              ],
            },
          }
        : undefined,
    );
    const out = JSON.parse(await handleListFileFolders({ include_deleted: false }));
    expect(out.folders.map((f: { path: string }) => f.path)).toEqual([
      "Декларации соответствия",
      "Декларации соответствия/Haide Packaging",
    ]);
    expect(out.folders[0]).toMatchObject({ files: 1, files_with_subfolders: 3, parent_ref_key: null });
    expect(out.folders[1]).toMatchObject({ files: 2, files_with_subfolders: 2, parent_ref_key: ROOT });
  });
});
