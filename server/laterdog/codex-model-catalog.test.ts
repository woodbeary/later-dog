import { describe, expect, it } from "vitest";
import { codexListedModel, codexModelListed, codexModelListLine, codexModelUnlisted } from "./codex-model-catalog.ts";

type Page = { data?: unknown; nextCursor?: unknown };

function codexAnswering(pages: Array<Record<string, Page> | Error>) {
  const asked: Array<{ method: string; params: unknown; timeoutMs?: number }> = [];
  let listing = -1;
  const request = async (method: string, params: unknown, timeoutMs?: number) => {
    asked.push({ method, params, timeoutMs });
    const cursor = (params as { cursor?: string }).cursor;
    if (!cursor) listing += 1;
    const answer = pages[Math.min(listing, pages.length - 1)]!;
    if (answer instanceof Error) throw answer;
    return answer[cursor ?? "first"] ?? null;
  };
  return { request, asked };
}

describe("codexListedModel", () => {
  it("names the model Codex looks up in its own list for the official provider only", () => {
    expect(codexListedModel("gpt-6.1-terra")).toBe("gpt-6.1-terra");
    expect(codexListedModel("openai::gpt-6.1-terra")).toBe("gpt-6.1-terra");
    expect(codexListedModel("laterdog_company::gpt-6.1-terra")).toBeNull();
    expect(codexListedModel("")).toBeNull();
    expect(codexListedModel(undefined)).toBeNull();
  });
});

describe("codexModelListed", () => {
  it("finds the model on a later page and asks for hidden models too", async () => {
    const codex = codexAnswering([{ first: { data: [{ id: "gpt-6.1-sol" }], nextCursor: "2" }, "2": { data: [{ id: "gpt-6.1-terra" }], nextCursor: null } }]);
    const wait = await codexModelListed(codex.request, "gpt-6.1-terra");
    expect(wait).toMatchObject({ found: true, tries: 1 });
    expect(codex.asked.map((ask) => ask.params)).toEqual([{ includeHidden: true }, { includeHidden: true, cursor: "2" }]);
  });

  it("asks again when the first list lacks the model, as a list fetched too slowly does", async () => {
    const bundledOnly = { first: { data: [{ id: "gpt-6.1-sol" }], nextCursor: null } };
    const loaded = { first: { data: [{ id: "gpt-6.1-sol" }, { model: "gpt-6.1-terra" }], nextCursor: null } };
    const codex = codexAnswering([bundledOnly, loaded]);
    expect(await codexModelListed(codex.request, "gpt-6.1-terra")).toMatchObject({ found: true, tries: 2 });
  });

  it("stops after its tries, counting a failed request as a miss", async () => {
    const codex = codexAnswering([new Error("codex model/list timed out"), { first: { data: [], nextCursor: null } }]);
    expect(await codexModelListed(codex.request, "gpt-6.1-terra", 3)).toMatchObject({ found: false, tries: 3 });
    expect(codex.asked).toHaveLength(3);
  });

  it("does not follow a cursor it has already seen", async () => {
    const codex = codexAnswering([{ first: { data: [], nextCursor: "2" }, "2": { data: [], nextCursor: "2" } }]);
    expect(await codexModelListed(codex.request, "gpt-6.1-terra", 1)).toMatchObject({ found: false, tries: 1 });
    expect(codex.asked).toHaveLength(2);
  });

  it("times the wait", async () => {
    let clock = 1_000;
    const codex = codexAnswering([{ first: { data: [], nextCursor: null } }, { first: { data: [{ id: "m" }], nextCursor: null } }]);
    const request = async (method: string, params: unknown, timeoutMs?: number) => { clock += 1_500; return codex.request(method, params, timeoutMs); };
    expect(await codexModelListed(request, "m", 3, () => clock)).toEqual({ found: true, tries: 2, ms: 3_000 });
  });
});

describe("what the home and the person are told", () => {
  it("logs the wait in one line", () => {
    expect(codexModelListLine("chat-1", "gpt-6.1-terra", { found: true, tries: 1, ms: 840 }))
      .toBe("[engine] Codex for chat-1 has gpt-6.1-terra in its model list after 1 try (0.8 s)");
    expect(codexModelListLine("chat-1", "gpt-6.1-terra", { found: false, tries: 3, ms: 15_200 }))
      .toBe("[engine] Codex for chat-1 is missing gpt-6.1-terra in its model list after 3 tries (15.2 s)");
  });

  it("tells the person why the reply may be slower", () => {
    expect(codexModelUnlisted("gpt-6.1-terra")).toBe("Codex on this dog's computer could not load the settings for gpt-6.1-terra, so this reply carries every tool in full and may be slower.");
  });
});
