import { isUnsent, type Notification, type NotificationOutcome } from "../notify.ts";
import type { DiagnosticFields } from "./diagnostics-journal.ts";
import { PUSH_DECISION, type PhonePush, type PushNote } from "./phone-push.ts";
import type { NotPushedWhy } from "./push-gate.ts";

export interface NotifierDeps {
  broadcast: (notification: Notification) => void;
  notPushed: (notification: Notification) => NotPushedWhy | null;
  push: Pick<PhonePush, "send">;
  note: PushNote;
}

export function createNotifier(deps: NotifierDeps): (outcome: NotificationOutcome) => void {
  return (outcome) => {
    const turn: DiagnosticFields = outcome.turnId ? { turnId: outcome.turnId } : {};
    if (isUnsent(outcome)) {
      deps.note(PUSH_DECISION, { botId: outcome.botId, threadId: outcome.threadId, fields: { pushKind: outcome.kind, ...turn, outcome: "built-null", why: outcome.unsent } });
      return;
    }
    deps.broadcast(outcome);
    const why = deps.notPushed(outcome);
    if (why) {
      deps.note(PUSH_DECISION, { botId: outcome.botId, threadId: outcome.threadId, fields: { pushKind: outcome.kind, ...turn, outcome: "not-worthy", why } });
      return;
    }
    void deps.push.send(outcome);
  };
}
