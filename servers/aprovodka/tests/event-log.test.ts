import { describe, it, expect, vi, beforeEach } from "vitest";

const post = vi.fn();
vi.mock("../src/client.js", () => ({ oneCServicePost: (...a: unknown[]) => post(...a) }));

import { handleGetEventLog, getEventLogSchema } from "../src/tools/event-log.js";

describe("get_event_log", () => {
  beforeEach(() => post.mockReset());

  it("posts filters to /hs/aprovodka/eventlog, default limit 200", async () => {
    post.mockResolvedValue({ ok: true, returned: 0, events: [] });
    await handleGetEventLog({
      date_from: "2026-12-27T10:00:00", date_to: "2026-12-27T10:10:00",
      user: " Иванов ", event: "_$Data$_.Update", level: "Ошибка", application: "1CV8C",
    });
    expect(post).toHaveBeenCalledWith("/hs/aprovodka/eventlog", {
      date_from: "2026-12-27T10:00:00", date_to: "2026-12-27T10:10:00", user: "Иванов",
      event: "_$Data$_.Update", level: "Ошибка", application: "1CV8C", limit: 200,
    }, 120_000);
  });

  it("normalises data_type and lower-cases data_ref", async () => {
    post.mockResolvedValue({ ok: true });
    await handleGetEventLog({ data_type: "StandardODATA.Document_ЗаказКлиента", data_ref: "AAAAAAAA-0000-0000-0000-000000000001", limit: 5 });
    expect(post.mock.calls[0][1]).toEqual({ data_type: "Document_ЗаказКлиента", data_ref: "aaaaaaaa-0000-0000-0000-000000000001", limit: 5 });
  });

  it("rejects windows over 7 days, reversed dates, data_ref without type", async () => {
    await expect(handleGetEventLog({ date_from: "2026-12-01", date_to: "2026-12-27" })).rejects.toThrow(/7 дней/);
    await expect(handleGetEventLog({ date_from: "2026-12-27", date_to: "2026-12-20" })).rejects.toThrow(/позже/);
    await expect(handleGetEventLog({ data_ref: "aaaaaaaa-0000-0000-0000-000000000001" })).rejects.toThrow(/data_type/);
    expect(post).not.toHaveBeenCalled();
  });

  it("schema caps limit at 1000 and validates dates", () => {
    expect(getEventLogSchema.safeParse({ limit: 1001 }).success).toBe(false);
    expect(getEventLogSchema.safeParse({ date_from: "вчера" }).success).toBe(false);
    expect(getEventLogSchema.safeParse({ date_from: "2026-12-27T10:00", limit: 1000 }).success).toBe(true);
  });
});
