import { newEventId, newId } from "../contracts.ts";
import type {
  DriverCreateInput,
  ProviderDriver,
  ProviderInstance,
  RequestOutcome,
  RuntimeEvent,
  RuntimeEventBase,
  RuntimeEventListener,
} from "../contracts.ts";
import { MAC_RELAY_INSTANCE_ID, MacRelayQueue } from "../laterdog/mac-relay.ts";
import type { RelayedEvent } from "../laterdog/mac-relay-events.ts";

export const macRelayQueue = new MacRelayQueue();

const MODELS = {
  default: MAC_RELAY_INSTANCE_ID,
  options: [{ id: MAC_RELAY_INSTANCE_ID, label: "Runs on your Mac" }],
};

type Base = Omit<RuntimeEventBase, "eventId" | "createdAt" | "itemId" | "requestId">;

export function runtimeEventFrom(relayed: RelayedEvent, base: Base): RuntimeEvent {
  const at = relayed.createdAt && Number.isFinite(Date.parse(relayed.createdAt)) ? relayed.createdAt : new Date().toISOString();
  const located = { ...base, eventId: newEventId(), createdAt: at, ...(relayed.itemId ? { itemId: relayed.itemId } : {}) };
  switch (relayed.type) {
    case "content.delta":
      return { ...located, type: relayed.type, streamKind: relayed.streamKind, delta: relayed.delta, ...(relayed.summary === undefined ? {} : { summary: relayed.summary }) };
    case "item.started":
      return { ...located, type: relayed.type, itemType: relayed.itemType, title: relayed.title, summary: relayed.summary, input: relayed.input };
    case "item.updated":
      return { ...located, type: relayed.type, itemType: relayed.itemType, tokens: relayed.tokens };
    case "item.completed":
      return relayed.itemType === "tool"
        ? { ...located, type: relayed.type, itemType: "tool", ok: relayed.ok === true, output: relayed.output }
        : { ...located, type: relayed.type, itemType: "assistant_text", text: relayed.text ?? "" };
    case "thread.token-usage.updated":
      return { ...located, type: relayed.type, input: relayed.input, output: relayed.output, cachedInput: relayed.cachedInput, contextTokens: relayed.contextTokens, contextWindow: relayed.contextWindow };
    case "runtime.notice":
    case "runtime.error":
      return { ...located, type: relayed.type, message: relayed.message };
    case "turn.retrying":
      return { ...located, type: relayed.type, attempt: relayed.attempt, delayMs: relayed.delayMs, reason: relayed.reason };
    case "turn.wait_started":
      return { ...located, type: relayed.type, resource: relayed.resource, position: relayed.position, holder: relayed.holder };
    case "turn.wait_ended":
      return { ...located, type: relayed.type, resource: relayed.resource, holder: relayed.holder, waitedMs: relayed.waitedMs, outcome: relayed.outcome };
    case "request.opened":
      return {
        ...located, requestId: relayed.requestId, type: relayed.type, requestType: relayed.requestType, tool: relayed.tool, summary: relayed.summary,
        choices: relayed.choices, questions: relayed.questions, origin: relayed.origin, requiresExplicitApproval: relayed.requiresExplicitApproval, allowSession: relayed.allowSession,
      };
    case "request.resolved":
      return { ...located, requestId: relayed.requestId, type: relayed.type, behavior: relayed.behavior, source: relayed.source };
    case "helper.updated":
      return { ...located, type: relayed.type, helper: relayed.helper };
  }
}

const ANSWERED: Record<"allow" | "deny" | "answer", RequestOutcome> = { allow: "allowed-once", deny: "rejected", answer: "answered" };

export const MacRelayDriver: ProviderDriver<Record<string, never>> = {
  driverKind: MAC_RELAY_INSTANCE_ID,
  metadata: { displayName: "Your Mac" },
  models: MODELS,
  decodeConfig: () => ({}),
  defaultConfig: () => ({}),
  async create(input: DriverCreateInput<Record<string, never>>): Promise<ProviderInstance> {
    const listeners = new Set<RuntimeEventListener>();
    const emit = (event: RuntimeEvent) => { for (const listener of Array.from(listeners)) listener(event); };
    return {
      instanceId: input.instanceId,
      driverKind: MAC_RELAY_INSTANCE_ID,
      displayName: input.displayName,
      enabled: input.enabled,
      models: MODELS,
      snapshot: async () => ({ state: "available" }),
      adapter: {
        provider: MAC_RELAY_INSTANCE_ID,
        capabilities: { sessionModelSwitch: "unsupported" },
        async sendTurn(turnInput) {
          const turnId = newId();
          const base: Base = { provider: MAC_RELAY_INSTANCE_ID, providerInstanceId: input.instanceId, threadId: turnInput.threadId, turnId };
          const now = () => ({ ...base, eventId: newEventId(), createdAt: new Date().toISOString() });
          emit({ ...now(), type: "turn.started" });
          let replied = false;
          const botId = turnInput.botId ?? input.instanceId;
          macRelayQueue.requestTurn(botId, turnInput.threadId, turnInput.text, (events) => {
            for (const relayed of events) {
              if (relayed.type === "item.completed" && relayed.itemType === "assistant_text") replied = true;
              emit(runtimeEventFrom(relayed, base));
            }
          }).then(
            (end) => {
              if (end.kind === "stopped") return emit({ ...now(), type: "turn.completed", ok: false, stopReason: "interrupted" });
              if (!replied && end.text) emit({ ...now(), type: "item.completed", itemType: "assistant_text", text: end.text });
              emit({ ...now(), type: "turn.completed", ok: true });
            },
            (error: unknown) => {
              emit({ ...now(), type: "runtime.error", message: error instanceof Error ? error.message : String(error) });
              emit({ ...now(), type: "turn.completed", ok: false });
            },
          );
          return { turnId };
        },
        async interruptTurn(threadId) {
          macRelayQueue.stop(threadId);
        },
        async respondToRequest(threadId, requestId, decision) {
          const sent = macRelayQueue.answer(threadId, requestId, {
            behavior: decision.behavior,
            ...(decision.message === undefined ? {} : { message: decision.message }),
            ...(decision.always === undefined ? {} : { always: decision.always }),
          });
          return sent ? ANSWERED[decision.behavior] : "unavailable";
        },
        async steer(threadId, text) {
          return macRelayQueue.steer(threadId, text) ? "steered" : "refused";
        },
        hasSession: () => false,
        async stopAll() {},
        onEvent: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
      },
      dispose: async () => { listeners.clear(); },
    };
  },
};
