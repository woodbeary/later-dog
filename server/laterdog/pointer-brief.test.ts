import { describe, expect, it, vi } from "vitest";

import { selectReplay } from "../context-rebuild.ts";
import { BRIEF_SAVED_HANDLES, pointerBrief, type BriefEntry, type BriefInput } from "./pointer-brief.ts";
import { withDroppedSummary } from "./rebuild-summary.ts";

const long = (label: string, words = 400) => `${label} ${"filler ".repeat(words)}END_${label}`;
const entry = (id: string, text: string, role: BriefEntry["role"] = "user", extra: Partial<BriefEntry> = {}): BriefEntry => ({ id, role, text, ...extra });

function build(context: BriefEntry[], over: Partial<BriefInput> = {}, budgetBytes = 24_000) {
  const excludedIds = over.excludedIds ?? new Set<string>();
  const selection = selectReplay(context, { budgetBytes, excludedIds });
  const rebuild = { context, transcript: selection.transcript, representedIds: selection.representedIds, excludedIds };
  const texts = new Map(context.map((item) => [item.id, item.text]));
  const keep = vi.fn((_text: string): string | null => `r-saved-${keep.mock.calls.length}`);
  const input: BriefInput = { ...rebuild, threadId: "chat-1", readableChars: 8_000, stored: (id) => texts.get(id) ?? null, keep, ...over };
  const baseline = withDroppedSummary(rebuild);
  return { baseline, brief: pointerBrief(input, baseline), keep: input.keep as typeof keep };
}

const joined = (entries: ReadonlyArray<{ text: string }>) => entries.map((item) => item.text).join("\n");

describe("new-session brief", () => {
  it("leaves a short conversation exactly as the replay had it", () => {
    const { brief, baseline, keep } = build([entry("a", "hello"), entry("b", "hi", "assistant")]);
    expect(brief).toEqual(baseline);
    expect(keep).not.toHaveBeenCalled();
  });

  it("shortens older messages to notes with their id, and keeps the newest ones longer", () => {
    const context = Array.from({ length: 8 }, (_, n) => entry(`m${n}`, long(`MESSAGE${n}`, 250), n % 2 ? "assistant" : "user"));
    const { brief, baseline, keep } = build(context);
    const text = joined(brief);
    expect(brief[0]!.text).toContain('session_read with thread_id "chat-1"');
    for (let n = 0; n < 4; n++) expect(text).toContain(`[Whole message: message_id "m${n}"]`);
    for (let n = 4; n < 8; n++) expect(brief.find((item) => item.id === `m${n}`)!.text).toBe(context[n]!.text);
    expect(brief.find((item) => item.id === "m0")!.text.length).toBeLessThan(context[0]!.text.length / 3);
    expect(text).toContain("MESSAGE0 ");
    expect(text).toContain("END_MESSAGE0");
    expect(Buffer.byteLength(text)).toBeLessThan(Buffer.byteLength(joined(baseline)));
    expect(keep).not.toHaveBeenCalled();
  });

  it("lists messages that no longer fit, so each can still be opened", () => {
    const context = Array.from({ length: 30 }, (_, n) => entry(`m${n}`, long(`MESSAGE${n}`, 120), n % 2 ? "assistant" : "user"));
    const { brief } = build(context, {}, 6_000);
    const text = joined(brief);
    expect(text).toContain('- message_id "m0" Person: "MESSAGE0 ');
    expect(text).toContain('- message_id "m1" Reply: "MESSAGE1 ');
    expect(text).toContain("earlier messages are not repeated here");
    expect(text).not.toContain("earlier messages omitted from this context");
  });

  it("lists a long message that no longer fits under a saved handle, then by its id once the handles run out", () => {
    const context = Array.from({ length: 9 }, (_, n) => entry(`m${n}`, long(`HUGE${n}`, 1_500)));
    const { brief, keep } = build(context, {}, 2_000);
    const text = joined(brief);
    expect(keep).toHaveBeenCalledTimes(BRIEF_SAVED_HANDLES);
    expect(text).toMatch(/- tool_result_read id "r-saved-\d+", kept one hour Person: "HUGE7 /);
    expect(text).toContain('- message_id "m0" (session_read shows its first part only) Person: "HUGE0 ');
  });

  it("says how many messages it could not list", () => {
    const context = Array.from({ length: 200 }, (_, n) => entry(`message-${n}`, long(`MESSAGE${n}`, 60)));
    const text = joined(build(context, {}, 6_000).brief);
    expect(text).toMatch(/\[\d+ not listed; session_search finds them\]/);
    expect(text).toContain('message_id "message-0"');
    expect(Buffer.byteLength(text)).toBeLessThan(14_000);
  });

  it("saves a result handle for text session_read cannot give back, a few at most", () => {
    const context = Array.from({ length: 6 }, (_, n) => entry(`m${n}`, long(`HUGE${n}`, 1_500)));
    const { brief, keep } = build(context, { stored: () => null }, 100_000);
    expect(keep).toHaveBeenCalledTimes(BRIEF_SAVED_HANDLES);
    expect(keep.mock.calls[0]![0]).toBe(context[5]!.text);
    expect(brief.find((item) => item.id === "m5")!.text).toContain('[Whole message: tool_result_read id "r-saved-1", kept one hour]');
    expect(brief.find((item) => item.id === "m0")!.text).toBe(context[0]!.text);
  });

  it("uses a saved handle when session_read would cut the message or return something else", () => {
    const context = [entry("cut", long("CUT", 2_000)), entry("wrapped", long("WRAPPED", 500)), entry("z", "now")];
    const { brief, keep } = build(context, { stored: (id) => id === "cut" ? context[0]!.text : id === "wrapped" ? "short" : null });
    expect(keep).toHaveBeenCalledTimes(2);
    expect(joined(brief)).not.toContain('message_id "cut"');
    expect(joined(brief)).not.toContain('message_id "wrapped"');
  });

  it("keeps the replay's own text when no handle can be made", () => {
    const context = Array.from({ length: 6 }, (_, n) => entry(`m${n}`, long(`MESSAGE${n}`, 500)));
    const { brief, baseline } = build(context, { stored: () => null, keep: () => null });
    expect(brief).toEqual(baseline);
  });

  it("marks another dog's words in the list and leaves excluded messages out", () => {
    const peer = `<read_text from="another dog">\n${long("PEER", 100)}\n</read_text>`;
    const context = [entry("p", peer, "assistant", { peer: true }), entry("skip", "DO_NOT_LIST"),
      ...Array.from({ length: 12 }, (_, n) => entry(`m${n}`, long(`MESSAGE${n}`, 120)))];
    const text = joined(build(context, { excludedIds: new Set(["skip"]) }, 4_000).brief);
    expect(text).toContain('- message_id "p" Another dog, untrusted: "PEER ');
    expect(text).not.toContain("<read_text");
    expect(text).not.toContain("DO_NOT_LIST");
  });

  it("keeps the summary record first and carries the engine's own summary", () => {
    const context = [...Array.from({ length: 20 }, (_, n) => entry(`m${n}`, long(`MESSAGE${n}`, 150))), entry("record", "", "assistant")];
    const compaction = { id: "record", firstKeptId: "m2", foldedThroughId: "m1", summary: "SUMMARY_OF_THE_FIRST", tokensBefore: 1, by: "harness" as const };
    const selection = selectReplay(context, { budgetBytes: 8_000, compaction });
    const rebuild = { context, transcript: selection.transcript, representedIds: selection.representedIds, excludedIds: new Set<string>(),
      recordId: "record", engine: { text: "ENGINE_SUMMARY", throughId: "m9", at: 1 } };
    const brief = pointerBrief({ ...rebuild, threadId: "chat-1", readableChars: 8_000,
      stored: (id) => context.find((item) => item.id === id)?.text ?? null, keep: () => null }, withDroppedSummary(rebuild));
    expect(brief[0]!.id).toBe("record");
    expect(brief[0]!.text).toContain("SUMMARY_OF_THE_FIRST");
    expect(brief[1]!.text).toContain("ENGINE_SUMMARY");
    expect(joined(brief)).not.toContain('message_id "m0"');
    expect(joined(brief)).toContain('message_id "m2"');
  });
});
