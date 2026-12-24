// Типовые отчёты (insider 10506, этап 3): list_reports / run_report → HTTP-сервис расширения /hs/aprovodka.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { resetClient } from "../src/client.js";
import { resetReportJobs } from "../src/tools/typical-reports.js";

async function connect() {
  const server = createServer();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  return client;
}
const text = (r: unknown) => ((r as { content?: Array<{ text?: string }> }).content ?? []).map((c) => c.text ?? "").join("");

describe("list_reports / run_report", () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env["ONEC_BASE_URL"] = "http://localhost:8080/base";
    process.env["ONEC_LOGIN"] = "svc";
    process.env["ONEC_PASSWORD"] = "x";
    delete process.env["ONEC_AUDIT_DIR"];
    delete process.env["ONEC_SERVICES"];
    resetClient();
  });
  afterEach(() => { process.env = { ...env }; vi.unstubAllGlobals(); resetClient(); });

  it("list_reports goes to /hs/aprovodka/reports/list with search; report=… asks for details", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (u: string, init?: RequestInit) => {
      urls.push(`${init?.method ?? "GET"} ${decodeURIComponent(String(u))}`);
      return { ok: true, status: 200, text: async () => '{"ok":true,"reports":[]}', headers: new Map() };
    }));
    const c = await connect();
    await c.callTool({ name: "list_reports", arguments: { search: "расчет" } });
    await c.callTool({ name: "list_reports", arguments: { report: "ВедомостьРасчетовСКлиентами" } });
    expect(urls[0]).toBe("GET http://localhost:8080/base/hs/aprovodka/reports/list?search=расчет");
    expect(urls[1]).toBe("GET http://localhost:8080/base/hs/aprovodka/reports/list?report=ВедомостьРасчетовСКлиентами");
  });

  it("run_report posts the request once (no retry, not a write) and returns rows", async () => {
    const calls: Array<{ method: string; url: string; body: string }> = [];
    vi.stubGlobal("fetch", vi.fn(async (u: string, init?: RequestInit) => {
      calls.push({ method: init?.method ?? "GET", url: String(u), body: String(init?.body ?? "") });
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, rows: [["Партнер", "Долг"], ["ООО Ромашка", "100"]], truncated: false }), headers: new Map() };
    }));
    const c = await connect();
    const r = await c.callTool({
      name: "run_report",
      arguments: { report: "ВедомостьРасчетовСКлиентами", period: { date: "2026-11-30" }, filters: [{ field: "Партнер", value: "7700000000" }] },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url).toContain("/hs/aprovodka/reports/run");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toMatchObject({ report: "ВедомостьРасчетовСКлиентами", period: { date: "2026-11-30" } });
    expect(JSON.parse(text(r))).toMatchObject({ ok: true, rows: [["Партнер", "Долг"], ["ООО Ромашка", "100"]] });
  });

  it("long report: run_report answers job_id after wait_seconds, get_report_result returns the result once, only to its owner", async () => {
    resetReportJobs();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const bodies: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      await gate;
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, rows: [["Итого", "5"]] }), headers: new Map() };
    }));
    const c = await connect();
    const meta = (u: string) => ({ "ru.letspack/user": u });
    const first = JSON.parse(text(await c.callTool({ name: "run_report", arguments: { report: "ВаловаяПрибыль", wait_seconds: 0 }, _meta: meta("a@letspack.ru") })));
    expect(first).toMatchObject({ ok: true, status: "running" });
    expect(JSON.parse(bodies[0] ?? "{}").wait_seconds).toBeUndefined(); // в 1С служебное поле не уходит
    const still = JSON.parse(text(await c.callTool({ name: "get_report_result", arguments: { job_id: first.job_id, wait_seconds: 0 }, _meta: meta("a@letspack.ru") })));
    expect(still.status).toBe("running");
    const alien = await c.callTool({ name: "get_report_result", arguments: { job_id: first.job_id, wait_seconds: 0 }, _meta: meta("b@letspack.ru") });
    expect(alien.isError).toBe(true);
    release();
    const done = JSON.parse(text(await c.callTool({ name: "get_report_result", arguments: { job_id: first.job_id, wait_seconds: 5 }, _meta: meta("a@letspack.ru") })));
    expect(done).toMatchObject({ ok: true, rows: [["Итого", "5"]] });
    const again = await c.callTool({ name: "get_report_result", arguments: { job_id: first.job_id }, _meta: meta("a@letspack.ru") });
    expect(again.isError).toBe(true);
  });

  it("run_report format=xlsx uploads the file and returns a link, not bytes", async () => {
    process.env["EXPORT_UPLOAD_TOKEN"] = "tok";
    process.env["EXPORT_UPLOAD_URL"] = "https://up.test/temp";
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (u: string, init?: RequestInit) => {
      seen.push(String(u));
      if (String(u).startsWith("https://up.test")) {
        expect(JSON.parse(String(init?.body))).toMatchObject({ name: "ОстаткиИДоступностьТоваров.xlsx", content_base64: "UEsDBA==" });
        return { ok: true, status: 200, text: async () => '{"url":"https://dl/x","expires_at":"t"}', headers: new Map() };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, title: "Остатки", content_base64: "UEsDBA==" }), headers: new Map() };
    }));
    const c = await connect();
    const out = JSON.parse(text(await c.callTool({ name: "run_report", arguments: { report: "ОстаткиИДоступностьТоваров", format: "xlsx" } })));
    expect(out).toMatchObject({ ok: true, url: "https://dl/x" });
    expect(out.content_base64).toBeUndefined();
    expect(seen).toHaveLength(2);
  });
});
