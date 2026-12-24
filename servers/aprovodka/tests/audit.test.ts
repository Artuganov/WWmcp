// Журнал аудита всех вызовов (insider 10506, этап 1) — приёмка:
//  • любой вызов любого инструмента виден в журнале с полями ТЗ;
//  • при недоступном журнале update_document не выполняется (fail-closed), чтение выполняется;
//  • get_audit_log по пользователю отдаёт его вызовы, не-админу — отказ;
//  • секреты и base64 в журнал не попадают;
//  • отказ → алерт на вебхук.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, countRegisteredTools, getEnabledModules } from "../src/server.js";
import { resetClient } from "../src/client.js";
import { resetWriteSafetyState } from "../src/lib/write-safety.js";
import { resetAuditState, sanitizeForAudit, recordGateEvent, scrubAlertText } from "../src/lib/audit.js";

const GUID = "5c8d9e2f-1a2b-3c4d-5e6f-7a8b9c0d1e2f";
const META = (user: string, admin = false) => ({
  "ru.letspack/user": user,
  "ru.letspack/client": "claude-code/2.1",
  "ru.letspack/request_id": `req-${user}-${Math.random().toString(16).slice(2)}`,
  "ru.letspack/admin": admin,
});

function mockOneC(data: unknown = { value: [{ Ref_Key: GUID, Number: "1" }] }) {
  const calls: Array<{ url: string; method: string }> = [];
  const fn = vi.fn(async (url: string, init?: { method?: string }) => {
    const u = String(url);
    if (!u.includes("/odata/")) return { ok: true, text: async () => "{\"ok\":true}", headers: new Map() };
    calls.push({ url: u, method: init?.method ?? "GET" });
    return { ok: true, status: 200, text: async () => JSON.stringify(data), headers: new Map() };
  });
  vi.stubGlobal("fetch", fn);
  return { fn, calls };
}

async function connect() {
  const server = createServer();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  return client;
}

function readLines(dir: string): Array<Record<string, unknown>> {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .flatMap((f) => readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean))
    .map((s) => JSON.parse(s) as Record<string, unknown>);
}

describe("audit journal (ONEC_AUDIT_DIR)", () => {
  const originalEnv = { ...process.env };
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aprovodka-audit-"));
    process.env["ONEC_BASE_URL"] = "http://localhost:8080/base";
    process.env["ONEC_LOGIN"] = "svc-mcp";
    process.env["ONEC_PASSWORD"] = "secret";
    process.env["ONEC_AUDIT_DIR"] = dir;
    process.env["ONEC_AUDIT_SERVER"] = "ut";
    delete process.env["ONEC_WRITE_MODE"];
    delete process.env["ONEC_AUDIT_LOG"];
    delete process.env["ONEC_SERVICES"];
    delete process.env["ONEC_ALERT_WEBHOOK"];
    resetClient();
    resetWriteSafetyState();
    resetAuditState();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetClient();
    resetWriteSafetyState();
  });

  it("a read call is logged with the TZ fields", async () => {
    mockOneC();
    const client = await connect();
    await client.callTool({
      name: "get_documents",
      arguments: { document_type: "Document_ЗаказКлиента", top: 1 },
      _meta: META("ivanov@letspack.ru"),
    });
    const [row] = readLines(dir).filter((r) => r["kind"] === "call");
    expect(row).toMatchObject({
      server: "ut",
      user: "ivanov@letspack.ru",
      user_1c: "svc-mcp",
      client: "claude-code/2.1",
      tool: "get_documents",
      status: "ok",
      write_tool: false,
    });
    expect(row!["request_id"]).toMatch(/^req-ivanov/);
    expect(typeof row!["duration_ms"]).toBe("number");
    expect((row!["result_size"] as { bytes: number }).bytes).toBeGreaterThan(0);
    expect(row!["args"]).toMatchObject({ document_type: "Document_ЗаказКлиента" });
    await client.close();
  });

  it("a write call logs start + end with entity / Ref_Key / op_hash / fields", async () => {
    mockOneC({ Ref_Key: GUID });
    const client = await connect();
    await client.callTool({
      name: "update_document",
      arguments: { document_type: "ЗаказКлиента", ref_key: GUID, data: { Комментарий: "x" }, short_response: false },
      _meta: META("petrov@letspack.ru"),
    });
    const calls = readLines(dir).filter((r) => r["kind"] === "call");
    expect(calls.map((r) => r["phase"])).toEqual(["start", "end"]);
    const end = calls[1]!;
    expect(end["status"]).toBe("ok");
    const w = (end["write"] as Array<Record<string, unknown>>)[0]!;
    expect(w).toMatchObject({ method: "PATCH", entity: "Document_ЗаказКлиента", ref_key: GUID, fields: ["Комментарий"] });
    expect(w["op_hash"]).toMatch(/^[0-9a-f]{16}$/);
    const ev = readLines(dir).filter((r) => r["kind"] === "write_event");
    expect(ev.map((r) => r["event"])).toEqual(["attempt", "executed"]);
    expect(ev[0]!["request_id"]).toBe(end["request_id"]);
    await client.close();
  });

  it("FAIL-CLOSED: unwritable journal → update_document is NOT executed; reads still work", async () => {
    const blocker = join(dir, "not-a-dir");
    writeFileSync(blocker, "x");
    process.env["ONEC_AUDIT_DIR"] = join(blocker, "sub"); // каталог внутри файла — запись невозможна
    const { calls } = mockOneC({ Ref_Key: GUID });
    const client = await connect();
    const res = await client.callTool({
      name: "update_document",
      arguments: { document_type: "ЗаказКлиента", ref_key: GUID, data: { Комментарий: "x" } },
      _meta: META("petrov@letspack.ru"),
    });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toMatch(/Журнал аудита недоступен/);
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
    expect(calls).toHaveLength(0); // в 1С не ходили вовсе

    const read = await client.callTool({ name: "get_documents", arguments: { document_type: "ЗаказКлиента", top: 1 } });
    expect(read.isError).toBeFalsy();
    expect(calls.length).toBeGreaterThan(0);
    await client.close();
  });

  it("secrets and base64 never reach the journal", () => {
    const big = "QUJD".repeat(200);
    const out = sanitizeForAudit({ password: "p@ss", upload_token: "t-1", content_base64: big, note: "ok", Контрагент_Key: GUID }) as Record<string, unknown>;
    expect(out["password"]).toBe("***");
    expect(out["upload_token"]).toBe("***");
    expect(out["content_base64"]).toMatchObject({ omitted: "content", bytes: 800 });
    expect((out["content_base64"] as { sha256: string }).sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(out["note"]).toBe("ok");
    expect(out["Контрагент_Key"]).toBe(GUID);
  });

  it("get_audit_log: admin sees a user's calls, non-admin is denied (+ alert)", async () => {
    const { fn } = mockOneC();
    process.env["ONEC_ALERT_WEBHOOK"] = "http://alerts.test/send";
    const client = await connect();
    await client.callTool({ name: "get_documents", arguments: { document_type: "ЗаказКлиента", top: 1 }, _meta: META("ivanov@letspack.ru") });
    await client.callTool({ name: "get_documents", arguments: { document_type: "ЗаказКлиента", top: 1 }, _meta: META("sidorov@letspack.ru") });

    const denied = await client.callTool({ name: "get_audit_log", arguments: {}, _meta: META("ivanov@letspack.ru") });
    expect(denied.isError).toBe(true);
    const alert = fn.mock.calls.find((c) => String(c[0]) === "http://alerts.test/send");
    expect(alert).toBeTruthy();
    expect(String((alert![1] as { body: string }).body)).toContain(encodeURIComponent("отказ по правам").slice(0, 10));

    const ok = await client.callTool({ name: "get_audit_log", arguments: { user: "ivanov" }, _meta: META("boss@letspack.ru", true) });
    expect(ok.isError).toBeFalsy();
    const j = JSON.parse((ok.content as Array<{ text: string }>)[0]!.text) as { rows: Array<Record<string, unknown>> };
    expect(j.rows.length).toBeGreaterThanOrEqual(2); // get_documents + отказ get_audit_log
    expect(j.rows.every((r) => String(r["user"]).includes("ivanov"))).toBe(true);
    expect(j.rows.some((r) => r["status"] === "denied" && r["tool"] === "get_audit_log")).toBe(true);
    await client.close();
  });

  it("alert carries type/user/agent for the backend and the secret header; dedup by type + user", async () => {
    const { fn } = mockOneC();
    process.env["ONEC_ALERT_WEBHOOK"] = "http://alerts.test/send";
    process.env["ONEC_ALERT_WEBHOOK_SECRET"] = "s3cr3t";
    const client = await connect();
    await client.callTool({ name: "get_audit_log", arguments: {}, _meta: META("ivanov@letspack.ru") });
    await client.callTool({ name: "get_audit_log", arguments: {}, _meta: META("ivanov@letspack.ru") }); // тот же тип и человек — без алерта
    const alerts = fn.mock.calls.filter((c) => String(c[0]) === "http://alerts.test/send");
    expect(alerts).toHaveLength(1);
    const init = alerts[0]![1] as { body: string; headers: Record<string, string> };
    const form = new URLSearchParams(init.body);
    expect(form.get("type")).toBe("denied");
    expect(form.get("user")).toBe("ivanov@letspack.ru");
    expect(form.get("tool")).toBe("get_audit_log");
    expect(form.get("server")).toBe("ut");
    expect(init.headers["X-MCP-Secret"]).toBe("s3cr3t");
    await client.close();
  });

  it("gate denial (POST /internal/audit) lands in the same journal as denied + alert", () => {
    const fn = vi.fn(async () => ({ ok: true, text: async () => "ok" }));
    vi.stubGlobal("fetch", fn);
    process.env["ONEC_ALERT_WEBHOOK"] = "http://alerts.test/send";
    const out = recordGateEvent({
      tool: "set_constant",
      reason: "ИИ-агенту нельзя «set_constant» — служебный инструмент.",
      user: "agent:sales",
      user_id: "403",
      agent: "sales",
      onec_user: "Агент продаж",
      request_id: "req-gate-1",
      args: { name: "X", password: "p@ss" },
      level: "write",
      write_tool: true,
    });
    expect(out.status).toBe(200);
    const row = readLines(dir).find((r) => r["request_id"] === "req-gate-1")!;
    expect(row).toMatchObject({ kind: "call", source: "gate", status: "denied", tool: "set_constant", user: "agent:sales", user_1c: "Агент продаж", agent: "sales" });
    expect((row["args"] as Record<string, unknown>)["password"]).toBe("***");
    const alert = fn.mock.calls.find((c) => String((c as unknown[])[0]) === "http://alerts.test/send") as unknown[] | undefined;
    expect(new URLSearchParams((alert![1] as { body: string }).body).get("agent")).toBe("sales");
    expect(recordGateEvent({ reason: "x" }).status).toBe(400);
  });

  it("alert text never carries tokens", () => {
    const s = scrubAlertText("Bearer abc.def-123 agk_ABCDEFGHijkl mcpa_0123456789abcdef eyJhbGciOiJSUzI1.eyJzdWIiOiJhYmMifQ.sig");
    expect(s).not.toMatch(/abc\.def|ABCDEFGH|0123456789abcdef|eyJhbGci/);
  });

  it("tool counter includes get_audit_log", async () => {
    const server = createServer();
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("get_audit_log");
    expect(tools.length).toBe(countRegisteredTools(getEnabledModules()));
    await client.close();
  });
});
