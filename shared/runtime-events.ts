import type { AskQuestion } from "./ask-question.ts";
import type { Helper } from "./helpers.ts";
import type { NativeObservation } from "./native-runs.ts";
import type { ToolTouch } from "./turn-results.ts";

export type DriverKind = string;
export type InstanceId = string;
export type ThreadId = string;
export type TurnId = string;

export const RESTORE_FILES_RESOURCE = "work-folder";

export interface ModelVariantOption {
  id: string;
  label: string;
}

export interface ModelVariantState {
  options: ModelVariantOption[];
  currentValue?: string;
}

export interface RuntimeEventBase {
  eventId: string;
  provider: DriverKind;
  providerInstanceId?: InstanceId;
  threadId: ThreadId;
  createdAt: string;
  turnId?: TurnId;
  itemId?: string;
  requestId?: string;
  nativeActorId?: string;
  nativeSequence?: number;
  raw?: { source: string; payload: unknown };
  synthetic?: boolean;
}

export type CompactionEvent =
  | { type: "session.compacting"; summaryHook?: boolean }
  | {
      type: "session.compacted";
      ok: boolean;
      skipped?: boolean;
      error?: string;
      trigger?: "auto" | "manual";
      preTokens?: number;
      postTokens?: number;
    };

export interface EngineLeftRunning {
  engine: string;
  group?: number;
}

export interface ServedBy {
  engine?: string;
  model?: string;
  label?: string;
}

export interface EngineForkPoint {
  session: string;
  at: string;
}

export type RuntimeEvent = RuntimeEventBase &
  (
    | {
        type: "session.started"; sessionId: string | null; model?: string | null;
        rebuilt?: boolean;
      }
    | { type: "session.model-variants"; model: string; variants: ModelVariantState }
    | { type: "session.exited"; reason?: string }
    | CompactionEvent
    | { type: "turn.started" }
    | {
        type: "turn.retrying";
        attempt: number;
        delayMs: number;
        reason: string;
      }
    | {
        type: "turn.completed";
        ok: boolean;
        stopReason?: string | null;
        cost?: number | null;
        denials?: string[];
        usage?: { input: number; output: number; cachedInput?: number; cachedWrite?: number };
        forkPoint?: EngineForkPoint;
        servedBy?: ServedBy;
      }
    | { type: "turn.replied"; helpersSince?: number }
    | {
        type: "turn.wait_started";
        resource: string;
        position?: number;
        holder?: { name: string; task?: string };
      }
    | {
        type: "turn.wait_ended";
        resource: string;
        holder?: { name: string; task?: string };
        waitedMs: number;
        outcome: "acquired" | "gave_up" | "parked" | "stopped";
      }
    | {
        type: "item.started";
        itemType: "tool" | "reasoning";
        title?: string;
        summary?: string;
        input?: string;
        inputDigest?: string;
        touches?: ToolTouch;
      }
    | { type: "item.updated"; itemType: "tool" | "reasoning"; tokens?: number | null }
    | { type: "item.completed"; itemType: "tool"; ok: boolean; output?: string; answerDigest?: string }
    | { type: "item.completed"; itemType: "assistant_text"; text: string }
    | { type: "item.completed"; itemType: "assistant_image"; data: string; alt?: string }
    | { type: "content.delta"; streamKind: "assistant_text" | "reasoning_text"; delta: string; summary?: boolean }
    | {
        type: "request.opened";
        requestType: "permission" | "question";
        tool: string;
        summary: string;
        argsDigest?: string;
        argsUnknown?: true;
        callDigest?: string;
        command?: { command: string; cwd: string };
        input?: Record<string, unknown>;
        wholeInput?: Record<string, unknown>;
        choices?: string[];
        questions?: AskQuestion[];
        origin?: "tool" | "output";
        approvalScope?: "local-computer";
        requiresExplicitApproval?: boolean;
        nativeReview?: "active" | "inactive";
        allowSession?: boolean;
      }
    | {
        type: "request.resolved";
        behavior: "allow" | "deny" | "answer";
        source: "user" | "auto" | "timeout" | "system" | "unavailable" | "peer";
        resolvedExternally?: boolean;
        approvalScope?: "local-computer";
      }
    | {
        type: "thread.token-usage.updated"; input: number; output: number; cachedInput?: number; cachedWrite?: number;
        contextTokens?: number; contextWindow?: number;
      }
    | {
        type: "runtime.error"; message: string; setup?: boolean; terminal?: boolean; claudeUpdate?: boolean; cause?: string; written?: boolean;
        quota?: { resetsAt?: string; kind?: string; scope?: "model" };
      }
    | { type: "runtime.notice"; message: string; leftRunning?: EngineLeftRunning }
    | { type: "model.changed"; from: string; to: string; cause: "safeguards" | "unavailable"; scope?: string }
    | { type: "helper.updated"; helper: Helper }
    | { type: "native.observed"; observation: NativeObservation }
  );

export type RuntimeEventListener = (event: RuntimeEvent) => void;
