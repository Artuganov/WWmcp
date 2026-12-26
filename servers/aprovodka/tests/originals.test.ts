import { describe, it, expect, vi, beforeEach } from "vitest";

const post = vi.fn();
vi.mock("../src/client.js", () => ({ oneCServicePost: (...a: unknown[]) => post(...a) }));

import { handleSetOriginalState, setOriginalStateSchema } from "../src/tools/originals.js";

describe("set_original_state", () => {
  beforeEach(() => post.mockReset());

  it("posts to /hs/aprovodka/originals/state with normalised type and lower-case GUIDs", async () => {
    post.mockResolvedValue({ ok: true, result: "Изменено" });
    const out = await handleSetOriginalState({
      document_type: "StandardODATA.Document_ПриобретениеТоваровУслуг",
      document_ref: "DBD1C778-F213-11F1-9455-BC2411E974DA",
    });
    expect(JSON.parse(out).ok).toBe(true);
    expect(post).toHaveBeenCalledWith(
      "/hs/aprovodka/originals/state",
      { type: "Document_ПриобретениеТоваровУслуг", ref: "dbd1c778-f213-11f1-9455-bc2411e974da" },
      120_000,
    );
  });

  it("passes state_ref and dry_run", async () => {
    post.mockResolvedValue({ ok: true, result: "ПробныйПрогон" });
    await handleSetOriginalState({
      document_type: "РеализацияТоваровУслуг",
      document_ref: "dbd1c778-f213-11f1-9455-bc2411e974da",
      state_ref: "5D840DED-1A4D-11ED-80EE-0050569C4E30",
      dry_run: true,
    });
    expect(post.mock.calls[0][1]).toEqual({
      type: "Document_РеализацияТоваровУслуг", ref: "dbd1c778-f213-11f1-9455-bc2411e974da",
      state_ref: "5d840ded-1a4d-11ed-80ee-0050569c4e30", dry_run: true,
    });
  });

  it("rejects non-documents and bad GUIDs", async () => {
    await expect(handleSetOriginalState({ document_type: "Catalog_Партнеры", document_ref: "dbd1c778-f213-11f1-9455-bc2411e974da" }))
      .rejects.toThrow(/не документ/);
    expect(setOriginalStateSchema.safeParse({ document_type: "Document_X", document_ref: "nope" }).success).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });
});
