import { describe, expect, it } from "vitest";
import { fromHelper, helperCompaction } from "./helper-hook.ts";

const helper = { session_id: "s1", agent_id: "a90189604ec048b48", agent_type: "general-purpose" };
const chat = { session_id: "s1" };

describe("a hook a helper fired", () => {
  it("is known by the helper's id, which the chat's own hooks never carry", () => {
    expect(fromHelper(helper)).toBe(true);
    expect(fromHelper(chat)).toBe(false);
    expect(fromHelper({ ...chat, agent_id: "" })).toBe(false);
    expect(fromHelper({ ...chat, agent_id: 7 })).toBe(false);
    expect(fromHelper({ ...chat, agent_type: "general-purpose" })).toBe(false);
  });

  it("counts as a helper's compaction at each of the three steps of one", () => {
    expect(helperCompaction("PreCompact", { ...helper, trigger: "auto" })).toBe(true);
    expect(helperCompaction("SessionStart", { ...helper, source: "compact" })).toBe(true);
    expect(helperCompaction("PostCompact", { ...helper, trigger: "auto", compact_summary: "What the helper did." })).toBe(true);
  });

  it("leaves the chat's own compaction, and a helper's other hooks, to their own rules", () => {
    expect(helperCompaction("PreCompact", { ...chat, trigger: "auto" })).toBe(false);
    expect(helperCompaction("SessionStart", { ...chat, source: "compact" })).toBe(false);
    expect(helperCompaction("PostCompact", { ...chat, compact_summary: "What the chat did." })).toBe(false);
    expect(helperCompaction("SessionStart", { ...helper, source: "startup" })).toBe(false);
    expect(helperCompaction("PreToolUse", { ...helper, tool_name: "Read" })).toBe(false);
    expect(helperCompaction("Stop", helper)).toBe(false);
  });
});
