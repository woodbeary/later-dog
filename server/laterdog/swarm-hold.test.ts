import { describe, expect, it } from "vitest";
import type { RoomHandoff } from "../room-handoffs.ts";
import { swarmHeldText, swarmHold, type SwarmHoldSources } from "./swarm-hold.ts";
import { gatherLine, type SwarmRecord } from "./swarm.ts";

type Line = ReturnType<SwarmHoldSources["path"]>[number];

const request = (over: Partial<RoomHandoff> = {}): RoomHandoff =>
  ({ id: "request", rootId: "root", parentId: "root", threadId: "chat", botId: "dog", status: "running", ...over }) as RoomHandoff;
const said = (over: Partial<Line> = {}): Line => ({ role: "user", kind: "text", ...over });
const answered: Line = { role: "bot", kind: "text" };
const record = { parts: [{ state: "done" }, { state: "done" }] } as unknown as SwarmRecord;
const results = (interim = false): Line => ({ role: "bot", kind: "activity", tool: { name: gatherLine([record], interim), ok: true } });

function hold(facts: { requests?: RoomHandoff[]; path?: Line[]; joining?: string; unasked?: boolean; routineRoot?: boolean } = {}) {
  return swarmHold({
    requests: () => facts.requests ?? [],
    rootOf: () => request({ id: "root", parentId: undefined, ...(facts.routineRoot ? { routineRunId: "run" } : {}) }),
    joining: (id) => id === facts.joining,
    unasked: () => facts.unasked === true,
    path: () => facts.path ?? [said()],
  }, "chat");
}

describe("when a dog with swarm may not start one in this turn", () => {
  it("lets a turn answering the person start one", () => {
    expect(hold()).toBeUndefined();
    expect(hold({ path: [] })).toBeUndefined();
  });

  it("holds it while a teammate waits for this chat's answer, through cards and resumes and a request joining the turn", () => {
    for (const status of ["running", "resume", "needs-you"] as const) expect(hold({ requests: [request({ status })] })).toBe("teammate");
    expect(hold({ requests: [request({ status: "queued" })], joining: "request" })).toBe("teammate");
  });

  it("leaves it alone for requests that are not in hand here, want no answer, or are the dog's own", () => {
    for (const status of ["queued", "waiting", "completed", "failed", "cancelled"] as const) expect(hold({ requests: [request({ status })] })).toBeUndefined();
    expect(hold({ requests: [request({ reply: "none" })] })).toBeUndefined();
    expect(hold({ requests: [request({ parentId: undefined })] })).toBeUndefined();
    expect(hold({ requests: [request({ threadId: "other" })] })).toBeUndefined();
    expect(hold({ requests: [request({ groupId: "room" })] })).toBeUndefined();
  });

  it("holds it for routine, webhook and unattended runs and for what carries them on, until the person writes", () => {
    expect(hold({ unasked: true })).toBe("unasked");
    expect(hold({ requests: [request({ reply: "none" })], routineRoot: true })).toBe("unasked");
    expect(hold({ path: [said({ fromRoutine: true }), answered] })).toBe("unasked");
    expect(hold({ path: [said({ fromRoutine: true }), answered, said()] })).toBeUndefined();
  });

  it("holds it once swarm results have come back here, so results never start the next swarm by themselves", () => {
    expect(hold({ path: [said(), answered, results()] })).toBe("results");
    expect(hold({ path: [said(), results(true), answered] })).toBe("results");
    expect(hold({ path: [said(), results(), answered, { role: "bot", kind: "activity", tool: { name: "Read", ok: true } }] })).toBe("results");
    expect(hold({ path: [said(), results(), answered, said()] })).toBeUndefined();
  });

  it("says why and what to do instead", () => {
    for (const why of ["teammate", "unasked", "results"] as const) {
      expect(swarmHeldText(why)).toMatch(/^start_swarm is not available in this turn: .+\. Do the work here or with your own helpers\.$/);
    }
    expect(new Set((["teammate", "unasked", "results"] as const).map(swarmHeldText)).size).toBe(3);
  });
});
