import { describe, expect, it } from "vitest";
import { sinceLastAsk, STOPPED_NOTICE, stoppedNotice } from "./stopped-notice.ts";

describe("the line a stopped turn leaves in the chat", () => {
  const reply = { role: "bot", kind: "text" } as const;
  it("says Stopped when the person stopped the turn", () => {
    expect(stoppedNotice({ stopped: { cause: "you" } }, [reply])).toEqual(STOPPED_NOTICE);
  });

  it("says nothing for a turn that ended any other way", () => {
    expect(stoppedNotice({}, [reply])).toBeUndefined();
    expect(stoppedNotice({ stopped: { cause: "engine" } }, [reply])).toBeUndefined();
    expect(stoppedNotice({ stopped: { cause: "infrastructure", detail: "stalled" } }, [reply])).toBeUndefined();
  });

  it("says it once when the chat already says the turn stopped", () => {
    const leftRunning = { role: "bot", kind: "activity", tool: { name: "Stopped here — Veri is still working; open to stop it too", ok: true } } as const;
    expect(stoppedNotice({ stopped: { cause: "you" } }, [reply, leftRunning])).toBeUndefined();
    expect(stoppedNotice({ stopped: { cause: "you" } }, [reply, { role: "bot", kind: "activity", tool: STOPPED_NOTICE }])).toBeUndefined();
  });

  it("looks only at what came after the person's last message", () => {
    const earlier = { role: "bot", kind: "activity", tool: STOPPED_NOTICE } as const;
    const ask = { role: "user", kind: "text" } as const;
    expect(sinceLastAsk([earlier, ask, reply])).toEqual([reply]);
    expect(stoppedNotice({ stopped: { cause: "you" } }, sinceLastAsk([earlier, ask, reply]))).toEqual(STOPPED_NOTICE);
  });
});
