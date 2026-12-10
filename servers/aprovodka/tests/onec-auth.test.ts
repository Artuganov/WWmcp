// ИИ-агенты под своим пользователем 1С (insider 10506, этап 2):
//  • люди (без ru.letspack/onec_user) — Basic сервисной учётки, как раньше;
//  • агент — Bearer JWT RS256 на своего пользователя ИБ, подпись проверяется открытым ключом;
//  • fail-closed: пользователя нет в ONEC_JWT_USERS / нет ключа — запроса в 1С нет вообще;
//  • агенту можно всё, что разрешают его роли в 1С (10.12.2026); люди — по UPN MS365 (эмитент ms365).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { resetClient } from "../src/client.js";
import { resetWriteSafetyState } from "../src/lib/write-safety.js";
import { resetAuditState } from "../src/lib/audit.js";
import { resetOneCAuth } from "../src/lib/onec-auth.js";

const GUID = "5c8d9e2f-1a2b-3c4d-5e6f-7a8b9c0d1e2f";
const AGENT = { "ru.letspack/user": "agent:sales", "ru.letspack/onec_user": "Агент продаж", "ru.letspack/agent": "sales" };
const HUMAN = { "ru.letspack/user": "ivanov@letspack.ru" };

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

type Call = { url: string; method: string; auth: string; body?: string };
function mockOneC(posted = false) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const h = new Headers(init?.headers);
    calls.push({ url: String(url), method: init?.method ?? "GET", auth: h.get("Authorization") ?? "", body: init?.body as string | undefined });
    const data = String(url).includes("$select=Posted")
      ? { Posted: posted }
      : { value: [{ Ref_Key: GUID, Number: "1", Posted: posted }], Ref_Key: GUID };
    return { ok: true, status: 200, text: async () => JSON.stringify(data), headers: new Map() };
  }));
  return calls;
}

async function connect() {
  const server = createServer();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  return client;
}

function text(r: unknown): string {
  return ((r as { content?: Array<{ text?: string }> }).content ?? []).map((c) => c.text ?? "").join("");
}

describe("per-call 1C user (JWT) for AI agents", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), "aprovodka-jwt-"));
    const keyFile = join(dir, "k.pem");
    writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }));
    process.env["ONEC_BASE_URL"] = "http://localhost:8080/base";
    process.env["ONEC_LOGIN"] = "svc-mcp";
    process.env["ONEC_PASSWORD"] = "secret";
    process.env["ONEC_JWT_KEY_FILE"] = keyFile;
    process.env["ONEC_JWT_USERS"] = "Агент продаж, Агент закупок";
    delete process.env["ONEC_AUDIT_DIR"];
    delete process.env["ONEC_WRITE_MODE"];
    delete process.env["ONEC_SERVICES"];
    resetClient();
    resetWriteSafetyState();
    resetAuditState();
    resetOneCAuth();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetClient();
    resetOneCAuth();
  });

  it("human call keeps Basic of the service account", async () => {
    const calls = mockOneC();
    const client = await connect();
    await client.callTool({ name: "get_documents", arguments: { document_type: "ЗаказКлиента", top: 1 }, _meta: HUMAN });
    expect(calls[0]?.auth).toBe(`Basic ${Buffer.from("svc-mcp:secret").toString("base64")}`);
  });

  it("agent call goes with a verifiable RS256 token for its own IB user", async () => {
    const calls = mockOneC();
    const client = await connect();
    await client.callTool({ name: "get_documents", arguments: { document_type: "ЗаказКлиента", top: 1 }, _meta: AGENT });
    const auth = calls[0]?.auth ?? "";
    expect(auth.startsWith("Bearer ")).toBe(true);
    const [h, p, s] = auth.slice(7).split(".");
    const ok = verify("sha256", Buffer.from(`${h}.${p}`), publicKey, Buffer.from(String(s), "base64url"));
    expect(ok).toBe(true);
    const payload = JSON.parse(Buffer.from(String(p), "base64url").toString("utf8"));
    expect(payload).toMatchObject({ iss: "aprovodka.letspack", sub: "Агент продаж", aud: "ut-odata" });
    expect(payload.exp - payload.iat).toBe(600);
  });

  it("fail-closed: user outside ONEC_JWT_USERS never reaches 1C", async () => {
    const calls = mockOneC();
    const client = await connect();
    const r = await client.callTool({
      name: "get_documents",
      arguments: { document_type: "ЗаказКлиента", top: 1 },
      _meta: { ...AGENT, "ru.letspack/onec_user": "Администратор" },
    });
    expect(calls).toHaveLength(0);
    expect(text(r)).toMatch(/не разрешён/);
  });

  it("fail-closed: no key configured → no request at all", async () => {
    delete process.env["ONEC_JWT_KEY_FILE"];
    const calls = mockOneC();
    const client = await connect();
    const r = await client.callTool({ name: "get_documents", arguments: { document_type: "ЗаказКлиента", top: 1 }, _meta: AGENT });
    expect(calls).toHaveLength(0);
    expect(text(r)).toMatch(/не настроен/);
  });

  it("agent may create a draft document", async () => {
    const calls = mockOneC();
    const client = await connect();
    const r = await client.callTool({
      name: "create_document",
      arguments: { document_type: "ЗаказКлиента", data: { Комментарий: "тест" } },
      _meta: AGENT,
    });
    expect((r as { isError?: boolean }).isError).toBeFalsy();
    expect(calls.some((c) => c.method === "POST")).toBe(true);
  });

  it("agent may set deletion mark and delete (владелец 10.12.2026)", async () => {
    const calls = mockOneC();
    const client = await connect();
    await client.callTool({ name: "set_deletion_mark", arguments: { entity: "Document_ЗаказКлиента", ref_key: GUID, mark: true }, _meta: AGENT });
    await client.callTool({ name: "delete_document", arguments: { document_type: "ЗаказКлиента", ref_key: GUID }, _meta: AGENT });
    expect(calls.some((c) => c.method === "PATCH" && (c.body ?? "").includes("DeletionMark"))).toBe(true);
    expect(calls.some((c) => c.method === "DELETE")).toBe(true);
  });

  it("person (MS365 UPN from the gate) goes with a token of the people issuer, sub = UPN", async () => {
    const calls = mockOneC();
    const client = await connect();
    await client.callTool({
      name: "get_documents",
      arguments: { document_type: "ЗаказКлиента", top: 1 },
      _meta: { ...HUMAN, "ru.letspack/onec_login": "P.Hrebennikov@letspack.ru" },
    });
    const auth = calls[0]?.auth ?? "";
    expect(auth.startsWith("Bearer ")).toBe(true);
    const [h, p, sg] = auth.slice(7).split(".");
    expect(verify("sha256", Buffer.from(`${h}.${p}`), publicKey, Buffer.from(String(sg), "base64url"))).toBe(true);
    const payload = JSON.parse(Buffer.from(String(p), "base64url").toString("utf8"));
    expect(payload).toMatchObject({ iss: "aprovodka.letspack.ms365", sub: "p.hrebennikov@letspack.ru", aud: "ut-odata" });
  });

  it("person from a foreign domain never reaches 1C", async () => {
    const calls = mockOneC();
    const client = await connect();
    const r = await client.callTool({
      name: "get_documents",
      arguments: { document_type: "ЗаказКлиента", top: 1 },
      _meta: { ...HUMAN, "ru.letspack/onec_login": "someone@gmail.com" },
    });
    expect(calls).toHaveLength(0);
    expect(text(r)).toMatch(/MS365/);
  });

  it("person rejected by 1C (401) gets a clear message, no fallback to the service account", async () => {
    const calls: Array<{ auth: string }> = [];
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init?: RequestInit) => {
      calls.push({ auth: new Headers(init?.headers).get("Authorization") ?? "" });
      return { ok: false, status: 401, statusText: "Unauthorized", text: async () => '{"odata.error":{"code":"20","message":{"lang":"ru","value":"Access denied"}}}', headers: new Map() };
    }));
    const client = await connect();
    const r = await client.callTool({
      name: "get_documents",
      arguments: { document_type: "ЗаказКлиента", top: 1 },
      _meta: { ...HUMAN, "ru.letspack/onec_login": "ivanov@letspack.ru" },
    });
    expect(text(r)).toMatch(/Access denied.*код 20/);
    expect(text(r)).toMatch(/не истёкший токен/);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.auth.startsWith("Bearer "))).toBe(true);
  });

  it("agent may post, unpost and change a posted document (Антон 10.12.2026)", async () => {
    const calls = mockOneC(true);
    const client = await connect();
    await client.callTool({ name: "post_document", arguments: { document_type: "ЗаказКлиента", ref_key: GUID }, _meta: AGENT });
    await client.callTool({ name: "unpost_document", arguments: { document_type: "ЗаказКлиента", ref_key: GUID }, _meta: AGENT });
    await client.callTool({
      name: "update_document",
      arguments: { document_type: "ЗаказКлиента", ref_key: GUID, data: { Комментарий: "x" } },
      _meta: AGENT,
    });
    expect(calls.some((c) => c.method === "POST" && c.url.includes("/Post"))).toBe(true);
    expect(calls.some((c) => c.method === "POST" && c.url.includes("/Unpost"))).toBe(true);
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
    expect(calls.every((c) => c.auth.startsWith("Bearer "))).toBe(true);
  });

  it("human may still post (unchanged behaviour)", async () => {
    const calls = mockOneC();
    const client = await connect();
    await client.callTool({ name: "post_document", arguments: { document_type: "ЗаказКлиента", ref_key: GUID }, _meta: HUMAN });
    expect(calls.some((c) => c.method === "POST" && c.url.includes("/Post"))).toBe(true);
  });
  it("count_entities under RLS: $inlinecount denied → counted by Ref_Key pages, honest partial if a page is denied", async () => {
    let pages = 0;
    vi.stubGlobal("fetch", vi.fn(async (u: string) => {
      const url = decodeURIComponent(String(u));
      const deny = { ok: false, status: 401, statusText: "Unauthorized", text: async () => '{"odata.error":{"code":"20","message":{"lang":"ru","value":"Access denied"}}}', headers: new Map() };
      if (url.includes("$inlinecount")) return deny;
      pages++;
      if (url.includes("Partners")) return deny;
      const n = url.includes("$skip=0") ? 1000 : 234;
      return { ok: true, status: 200, text: async () => JSON.stringify({ value: Array.from({ length: n }, (_, i) => ({ Ref_Key: String(i) })) }), headers: new Map() };
    }));
    const client = await connect();
    const r1 = JSON.parse(text(await client.callTool({ name: "count_entities", arguments: { entity: "Document_CRM_Интерес" }, _meta: AGENT })));
    expect(r1).toMatchObject({ count: 1234, method: "select" });
    const r2 = JSON.parse(text(await client.callTool({ name: "count_entities", arguments: { entity: "Catalog_Partners" }, _meta: AGENT })));
    expect(r2).toMatchObject({ count: null, partial: true, reason: "access_denied", counted_at_least: 0 });
    expect(pages).toBeGreaterThan(0);
  });
  it("person unknown to 1C (400 User identification) gets a clear setup message", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 400, statusText: "Bad Request", text: async () => '{"exception":{"descr":"User identification is not completed"}}', headers: new Map() })));
    const client = await connect();
    const r = await client.callTool({ name: "get_documents", arguments: { document_type: "ЗаказКлиента", top: 1 }, _meta: { ...HUMAN, "ru.letspack/onec_login": "new.person@letspack.ru" } });
    expect(text(r)).toMatch(/не нашла пользователя.*new\.person@letspack\.ru/);
  });
});
