import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  handleSetInteractionSubject, handleSetInteractionReviewed, normaliseObjectType,
  setInteractionReviewedSchema,
} from "../src/tools/interactions.js";
import { resetClient } from "../src/client.js";

/** ТЗ ЦБ-00000172445, раздел 3: предмет на цепочку и «Рассмотрено» — HTTP-сервис расширения /hs/aprovodka. */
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

const LETTER = "fd3ae9f0-f455-11f1-8d88-bc2411e974da";
const SUBJ = "d2d81dfa-f91d-11f1-9278-bc2411e974da";

describe("set_interaction_*", () => {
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

  it("тип: StandardODATA. снимается, префикс дописывается, чужой не трогается", () => {
    expect(normaliseObjectType("StandardODATA.Document_CRM_Интерес", "Document_")).toBe("Document_CRM_Интерес");
    expect(normaliseObjectType("ЗаказКлиента", "Document_")).toBe("Document_ЗаказКлиента");
    expect(normaliseObjectType("Catalog_Партнеры", "Document_")).toBe("Catalog_Партнеры");
  });

  it("subject: POST /hs/aprovodka/interactions/subject, тип письма по умолчанию", async () => {
    const fn = mockFetch({ ok: true, changed: 3 });
    const out = JSON.parse(await handleSetInteractionSubject({
      interaction_ref: LETTER.toUpperCase(), subject_ref: SUBJ, subject_type: "StandardODATA.Document_CRM_Интерес",
    }));
    expect(out.changed).toBe(3);
    const [url, init] = fn.mock.calls[0]!;
    expect(String(url)).toContain("/hs/aprovodka/interactions/subject");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({
      interaction_ref: LETTER, interaction_type: "Document_ЭлектронноеПисьмоВходящее",
      subject_ref: SUBJ, subject_type: "Document_CRM_Интерес",
    });
  });

  it("subject: не взаимодействие — отказ до вызова 1С", async () => {
    const fn = mockFetch({ ok: true });
    await expect(handleSetInteractionSubject({
      interaction_ref: LETTER, interaction_type: "Document_ЗаказКлиента", subject_ref: SUBJ, subject_type: "Document_CRM_Интерес",
    })).rejects.toThrow(/не взаимодействие/);
    expect(fn).not.toHaveBeenCalled();
  });

  it("reviewed: POST /interactions/reviewed, по умолчанию true, дубли схлопываются", async () => {
    const fn = mockFetch({ ok: true, changed: 1 });
    await handleSetInteractionReviewed({ refs: [LETTER, LETTER.toUpperCase()] });
    const [url, init] = fn.mock.calls[0]!;
    expect(String(url)).toContain("/hs/aprovodka/interactions/reviewed");
    expect(JSON.parse(init.body)).toEqual({ refs: [LETTER], reviewed: true, interaction_type: "Document_ЭлектронноеПисьмоВходящее" });
  });

  it("reviewed: не больше 50 писем", () => {
    const refs = Array.from({ length: 51 }, () => LETTER);
    expect(setInteractionReviewedSchema.safeParse({ refs }).success).toBe(false);
  });
});
