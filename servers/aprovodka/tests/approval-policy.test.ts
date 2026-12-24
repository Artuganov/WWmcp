// Подтверждение опасных операций по политике (insider 10506, п. 2.6; владелец 24.12.2026, #qvlyy):
// ONEC_APPROVAL_POLICY=people при ONEC_WRITE_MODE=off — людям проведение/отмена, пометка удаления, удаление и
// пакеты больше 10 объектов только после approve_write; агентам и служебным вызовам — без изменений.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, countRegisteredTools, getEnabledModules } from "../src/server.js";
import { resetClient } from "../src/client.js";
import { resetWriteSafetyState } from "../src/lib/write-safety.js";
import { resetAuditState } from "../src/lib/audit.js";

const GUID = "5c8d9e2f-1a2b-3c4d-5e6f-7a8b9c0d1e2f";
const human = (u = "ivanov@letspack.ru") => ({ "ru.letspack/user": u, "ru.letspack/request_id": `r-${Math.random()}` });
const agent = () => ({ "ru.letspack/user": "agent:sales", "ru.letspack/agent": "sales", "ru.letspack/onec_user": "Агент продаж" });
const text = (r: unknown) => ((r as { content?: Array<{ text?: string }> }).content ?? []).map((c) => c.text ?? "").join("");

function mock1C() {
  const writes: Array<{ method: string; url: string }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { method?: string }) => {
    const m = init?.method ?? "GET";
    if (m !== "GET") writes.push({ method: m, url: String(url) });
    const body = m === "GET" ? { Ref_Key: GUID, DeletionMark: false, Posted: false, Description: "x" } : { Ref_Key: GUID, ok: true };
    return { ok: true, status: 200, text: async () => JSON.stringify(body), headers: new Map() };
  }));
  return writes;
}

async function connect() {
  const server = createServer();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  return client;
}

describe("approval policy for people (ONEC_APPROVAL_POLICY=people)", () => {
  const env = { ...process.env };
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aprovodka-policy-"));
    process.env["ONEC_BASE_URL"] = "http://localhost:8080/base";
    process.env["ONEC_LOGIN"] = "svc";
    process.env["ONEC_PASSWORD"] = "x";
    process.env["ONEC_APPROVAL_POLICY"] = "people";
    process.env["ONEC_AUDIT_DIR"] = dir;
    delete process.env["ONEC_WRITE_MODE"];
    delete process.env["ONEC_SERVICES"];
    delete process.env["ONEC_ALERT_WEBHOOK"];
    resetClient();
    resetWriteSafetyState();
    resetAuditState();
  });
  afterEach(() => {
    process.env = { ...env };
    vi.unstubAllGlobals();
    resetClient();
    resetWriteSafetyState();
  });

  it("post_document by a person: preview → approve_write → identical re-run posts once; chain in the journal", async () => {
    const writes = mock1C();
    const c = await connect();
    const args = { document_type: "ЗаказКлиента", ref_key: GUID };
    const p1 = JSON.parse(text(await c.callTool({ name: "post_document", arguments: args, _meta: human() })));
    expect(p1.write_safety).toBe("preview");
    expect(p1.changes.kind).toBe("post_document");
    expect(writes).toHaveLength(0);
    // чужой не может одобрить
    const alien = await c.callTool({ name: "approve_write", arguments: { op_hash: p1.op_hash }, _meta: human("petrov@letspack.ru") });
    expect(alien.isError).toBe(true);
    await c.callTool({ name: "approve_write", arguments: { op_hash: p1.op_hash, reason: "да" }, _meta: human() });
    const done = JSON.parse(text(await c.callTool({ name: "post_document", arguments: args, _meta: human() })));
    expect(done.write_safety).toBe("executed");
    expect(done.rollback?.tool).toBe("rollback_write");
    expect(writes.filter((w) => w.url.includes("/Post"))).toHaveLength(1);
    const events = readdirSync(dir).flatMap((f) => readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean))
      .map((s) => JSON.parse(s) as Record<string, unknown>).filter((r) => r["kind"] === "write_event").map((r) => r["event"]);
    expect(events).toEqual(expect.arrayContaining(["preview", "approval_refused", "approved", "attempt", "executed"]));
    await c.close();
  });

  it("set_deletion_mark=true needs approval, unmarking and ordinary edits do not", async () => {
    const writes = mock1C();
    const c = await connect();
    const mark = JSON.parse(text(await c.callTool({ name: "set_deletion_mark", arguments: { entity: "Document_ЗаказКлиента", ref_key: GUID, mark: true }, _meta: human() })));
    expect(mark.write_safety).toBe("preview");
    expect(writes).toHaveLength(0);
    await c.callTool({ name: "set_deletion_mark", arguments: { entity: "Document_ЗаказКлиента", ref_key: GUID, mark: false }, _meta: human() });
    await c.callTool({ name: "update_document", arguments: { document_type: "ЗаказКлиента", ref_key: GUID, data: { Комментарий: "x" } }, _meta: human() });
    expect(writes).toHaveLength(2);
    await c.close();
  });

  it("agents and direct (service) calls are not gated", async () => {
    const writes = mock1C();
    const c = await connect();
    const r = await c.callTool({ name: "post_document", arguments: { document_type: "ЗаказКлиента", ref_key: GUID }, _meta: agent() });
    // агент без настроенного JWT упрётся в fail-closed onec-auth — важно, что не в предпросмотр подтверждения
    expect(text(r)).not.toContain('"write_safety":"preview"');
    const d = await c.callTool({ name: "post_document", arguments: { document_type: "ЗаказКлиента", ref_key: GUID } });
    expect(text(d)).not.toContain('"write_safety":"preview"');
    expect(writes.filter((w) => w.url.includes("/Post")).length).toBeGreaterThanOrEqual(1);
    await c.close();
  });

  it("batch over 10 objects from a person needs approval; 10 do not", async () => {
    const writes = mock1C();
    const c = await connect();
    const docs = (n: number) => ({ document_type: "Document_ЗаказКлиента", documents: Array.from({ length: n }, (_, i) => ({ Комментарий: String(i) })) });
    await c.callTool({ name: "batch_create_documents", arguments: docs(10), _meta: human() });
    expect(writes).toHaveLength(10);
    const pv = JSON.parse(text(await c.callTool({ name: "batch_create_documents", arguments: docs(11), _meta: human() })));
    expect(pv).toMatchObject({ write_safety: "preview", changes: { kind: "bulk", objects: 11 } });
    expect(writes).toHaveLength(10);
    await c.callTool({ name: "approve_write", arguments: { op_hash: pv.op_hash }, _meta: human() });
    await c.callTool({ name: "batch_create_documents", arguments: docs(11), _meta: human() });
    expect(writes).toHaveLength(21);
    await c.close();
  });

  it("approve_write / rollback_write are registered and counted under the policy", async () => {
    const c = await connect();
    const { tools } = await c.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["approve_write", "rollback_write"]));
    expect(names.length).toBe(countRegisteredTools(getEnabledModules()));
    await c.close();
  });
});
