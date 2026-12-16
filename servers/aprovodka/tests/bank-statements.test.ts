import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  handleBankStatementsStart, handleBankStatementsSms, bankStatementsSmsSchema,
  handleListBankAccounts, handleGetBankSyncStatus,
} from "../src/tools/bank-statements.js";
import { resetClient } from "../src/client.js";
import { sanitizeForAudit } from "../src/lib/audit.js";

/** #qg7oh: загрузка выписок ДиректБанка из чата — HTTP-сервис расширения /hs/lpbank. */
function mockFetch(data: unknown) {
  const fn = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    text: () => Promise.resolve(JSON.stringify(data)),
    headers: new Map(),
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

describe("bank_statements_*", () => {
  const originalEnv = { ...process.env };
  beforeEach(() => {
    process.env["ONEC_BASE_URL"] = "http://localhost:8080/base";
    process.env["ONEC_LOGIN"] = "admin";
    process.env["ONEC_PASSWORD"] = "secret";
    resetClient();
  });
  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
    resetClient();
  });

  it("start: POST /hs/lpbank/run с периодом и dry_run", async () => {
    const fn = mockFetch({ ok: true, state: "done", banks: [{ bic: "044525700", status: "ready" }] });
    const out = JSON.parse(await handleBankStatementsStart({
      date_from: "2026-12-01", date_to: "2026-12-11", include_currency: false, dry_run: true,
    }));
    expect(out.banks[0].status).toBe("ready");
    const [url, init] = fn.mock.calls[0]!;
    expect(String(url)).toContain("/hs/lpbank/run");
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ action: "start", date_from: "2026-12-01", date_to: "2026-12-11", dry_run: true });
  });

  it("start с job_id: GET /hs/lpbank/job", async () => {
    const fn = mockFetch({ ok: true, state: "running" });
    await handleBankStatementsStart({ job_id: "0f0e8d6a-1111-4222-8333-944455556666", include_currency: false, dry_run: false });
    expect(String(fn.mock.calls[0]![0])).toContain("/hs/lpbank/job?id=0f0e8d6a-1111-4222-8333-944455556666");
  });

  it("sms: код уходит ключами sms_*, без кода — ошибка", async () => {
    const fn = mockFetch({ ok: true, state: "done" });
    await handleBankStatementsSms({ codes: { "044525411": " 123456 " } });
    const body = JSON.parse(fn.mock.calls[0]![1].body);
    expect(body).toEqual({ action: "sms", sms_code: "", sms_codes: { "044525411": "123456" }, wait: 50 });
    await expect(handleBankStatementsSms({})).rejects.toThrow(/sms_code/);
  });

  it("sms с кодом и job_id: код уходит в банк, job_id не мешает (#qo4to, 14.12 код терялся)", async () => {
    const fn = mockFetch({ ok: true, state: "done" });
    await handleBankStatementsSms({ sms_code: "123456", job_id: "0f0e8d6a-1111-4222-8333-944455556666" });
    const [url, init] = fn.mock.calls[0]!;
    expect(String(url)).toContain("/hs/lpbank/run");
    expect(JSON.parse(init.body)).toMatchObject({ action: "sms", sms_code: "123456" });
    await handleBankStatementsSms({ job_id: "0f0e8d6a-1111-4222-8333-944455556666" });
    expect(String(fn.mock.calls[1]![0])).toContain("/hs/lpbank/job?id=0f0e8d6a-1111-4222-8333-944455556666");
  });

  it("схема отвергает мусор вместо кода", () => {
    expect(bankStatementsSmsSchema.safeParse({ sms_code: "12 34; drop" }).success).toBe(false);
    expect(bankStatementsSmsSchema.safeParse({ codes: { abc: "123456" } }).success).toBe(false);
  });

  it("журнал аудита: код из SMS маскируется (и в аргументах, и в теле запроса в 1С)", () => {
    const args = sanitizeForAudit({ sms_code: "123456", codes: { "044525411": "654321" } }) as Record<string, unknown>;
    expect(args["sms_code"]).toBe("***");
    expect(args["codes"]).toBe("***");
    const body = sanitizeForAudit({ action: "sms", sms_code: "1", sms_codes: { "044525411": "2" } }) as Record<string, unknown>;
    expect(body["sms_code"]).toBe("***");
    expect(body["sms_codes"]).toBe("***");
    expect(JSON.stringify(body)).not.toMatch(/"2"/);
    expect(body["action"]).toBe("sms");
  });

  it("list_bank_accounts: GET /hs/lpbank/accounts (+all=1), get_bank_sync_status: GET /job", async () => {
    const fn = mockFetch({ ok: true, accounts: [] });
    await handleListBankAccounts({ include_closed: true });
    expect(String(fn.mock.calls[0]![0])).toContain("/hs/lpbank/accounts?all=1");
    expect(fn.mock.calls[0]![1]?.method ?? "GET").toBe("GET");
    await handleGetBankSyncStatus({ job_id: "0f0e8d6a-1111-4222-8333-944455556666" });
    expect(String(fn.mock.calls[1]![0])).toContain("/hs/lpbank/job?id=0f0e8d6a-1111-4222-8333-944455556666");
  });
});
