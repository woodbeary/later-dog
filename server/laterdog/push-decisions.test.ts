import { describe, expect, it, vi } from "vitest";
import { composeNotification, type Notification } from "../notify.ts";
import type { DiagnosticDetails } from "./diagnostics-journal.ts";
import { createNotifier } from "./push-decisions.ts";
import { whyNotPushed } from "./push-gate.ts";

const bot = { id: "b1", name: "Biscuit", threadId: "t1" };

function setup(state = { fullAccess: false, helper: false }) {
  const entries: Array<{ kind: string } & DiagnosticDetails> = [];
  const shown: Notification[] = [];
  const send = vi.fn(async () => ({ phones: 1, accepted: 1, errors: [] }));
  const notify = createNotifier({
    broadcast: (notification) => shown.push(notification),
    notPushed: (notification) => whyNotPushed(notification, state),
    push: { send },
    note: (kind, details) => { entries.push({ kind, ...details }); },
  });
  return { notify, entries, shown, send };
}

describe("every ping decision lands in the diagnostics journal", () => {
  it("records a finished turn that had nothing to say, which used to vanish without a trace", () => {
    const { notify, entries, shown, send } = setup();
    notify(composeNotification("done", bot, "t1", "  ", { turnId: "turn-1" }));
    expect(shown).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    expect(entries).toEqual([{ kind: "push.decision", botId: "b1", threadId: "t1", fields: { pushKind: "done", turnId: "turn-1", outcome: "built-null", why: "nothing-to-say" } }]);
  });

  it("records a dog whose pings are turned off", () => {
    const { notify, entries } = setup();
    notify(composeNotification("question", { ...bot, notifications: false }, "t1", "which branch?"));
    expect(entries).toEqual([{ kind: "push.decision", botId: "b1", threadId: "t1", fields: { pushKind: "question", outcome: "built-null", why: "notifications-off" } }]);
  });

  it("shows a ping in the app but records why it stayed off the phone", () => {
    const { notify, entries, shown, send } = setup({ fullAccess: false, helper: true });
    notify(composeNotification("done", bot, "t1", "all done", { turnId: "turn-2" }));
    expect(shown).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
    expect(entries).toEqual([{ kind: "push.decision", botId: "b1", threadId: "t1", fields: { pushKind: "done", turnId: "turn-2", outcome: "not-worthy", why: "helper-dog" } }]);
  });

  it("hands a worthy ping to the phone, which journals the push service's answer itself", () => {
    const { notify, entries, send } = setup();
    notify(composeNotification("done", bot, "t1", "all done", { turnId: "turn-3" }));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ kind: "done", turnId: "turn-3", body: "all done" }));
    expect(entries).toEqual([]);
  });
});
