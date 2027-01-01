import { randomUUID } from "node:crypto";
import { appendNative, type NativeEntry } from "../drivers/native.ts";
import { createInterface } from "node:readline";
import { newEventId, type RuntimeEvent, type RuntimeEventListener, type SendTurnInput } from "../contracts.ts";
import { redactSecretsInText } from "../redact.ts";
import type { GuestRequest } from "./guest-provider-types.ts";
import type { EngineProcess } from "./engine-remote.ts";

const STDERR_CAP_BYTES = 8_192;
const DIAGNOSTIC_MAX_CHARS = 400;
const CLOUD_PREFIX = /^\[cloud computer\]\s*/i;
const GENERIC_STDERR_LINE = /^The connection to the cloud computer ended during this turn\./;
const NODE_WARNING_LINE = /^(?:\(node:\d+\)\s+(?:ExperimentalWarning|DeprecationWarning|Warning):|\(Use [`'"]node --trace-warnings\b)/i;

function parsedStderrLines(stderr: string): Array<{ cloud: boolean; text: string }> {
  const result: Array<{ cloud: boolean; text: string }> = [];
  for (const raw of stderr.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed || NODE_WARNING_LINE.test(trimmed)) continue;
    const cloud = CLOUD_PREFIX.test(trimmed);
    const text = cloud ? trimmed.replace(CLOUD_PREFIX, "").trim() : trimmed;
    if (!text || NODE_WARNING_LINE.test(text)) continue;
    result.push({ cloud, text });
  }
  return result;
}

export function extractGuestDiagnostic(stderr: string): string | null {
  const lines = parsedStderrLines(stderr);
  if (!lines.length) return null;
  const reversed = [...lines].reverse();
  const picked =
    reversed.find(line => line.cloud && !GENERIC_STDERR_LINE.test(line.text)) ??
    reversed.find(line => !line.cloud && !GENERIC_STDERR_LINE.test(line.text)) ??
    reversed.find(line => line.cloud);
  if (!picked) return null;
  return redactSecretsInText(picked.text).slice(0, DIAGNOSTIC_MAX_CHARS);
}

export class GuestProviderChannel {
  private sequence = 0;
  private readonly eventScope = randomUUID();
  private readonly pending = new Map<number, { done: (value: unknown) => void; fail: (error: Error) => void; read?: () => void }>();
  private ended = false;
  private turnId?: string;
  private completion?: Extract<RuntimeEvent, { type: "turn.completed" }>;
  private sending = false;
  private disposing?: Promise<void>;
  private stderr = "";
  readonly closed: Promise<void>;

  private readonly engine: EngineProcess;
  private readonly driver: string;
  private readonly instanceId: string;
  private readonly threadId: string;
  readonly turn: SendTurnInput;
  private readonly publish: RuntimeEventListener;

  constructor(
    engine: EngineProcess,
    driver: string,
    instanceId: string,
    threadId: string,
    turn: SendTurnInput,
    publish: RuntimeEventListener,
    onDiagnostic?: (diagnostic: string) => void,
  ) {
    this.engine = engine;
    this.driver = driver;
    this.instanceId = instanceId;
    this.threadId = threadId;
    this.turn = turn;
    this.publish = publish;
    const lines = createInterface({ input: engine.stdout });
    lines.on("line", line => this.receive(line));
    engine.stderr.on("data", (chunk: Buffer | string) => {
      this.stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (this.stderr.length > STDERR_CAP_BYTES) this.stderr = this.stderr.slice(-STDERR_CAP_BYTES);
    });
    this.closed = new Promise(resolve => engine.once("close", () => {
      this.ended = true;
      const diagnostic = extractGuestDiagnostic(this.stderr);
      const hasCloudDiagnostic = parsedStderrLines(this.stderr).some(line => line.cloud);
      if (diagnostic && (engine.exitCode !== 0 || hasCloudDiagnostic)) onDiagnostic?.(diagnostic);
      const fallbackReason = engine.notDispatched
        ? "The computer could not start the engine."
        : "The connection to the engine on this dog's computer ended.";
      const reason = diagnostic ?? fallbackReason;
      const error = new Error(reason);
      for (const call of this.pending.values()) call.fail(error);
      this.pending.clear();
      if (this.completion) {
        if (this.completion.ok && engine.exitCode !== 0 && this.turnId) {
          const base = { threadId, turnId: this.turnId, provider: driver, providerInstanceId: instanceId, createdAt: new Date().toISOString() };
          const notice = diagnostic
            ? `The reply finished, but saving the computer's state afterward had a problem: ${diagnostic}`
            : "The reply finished, but the computer connection closed before state finished saving.";
          publish({ ...base, eventId: newEventId(), type: "runtime.notice", message: notice });
        }
        publish(this.completion);
      } else if (this.turnId) {
        const base = { threadId, turnId: this.turnId, provider: driver, providerInstanceId: instanceId, createdAt: new Date().toISOString() };
        publish({ ...base, eventId: newEventId(), type: "runtime.error", message: reason, terminal: true });
        publish({ ...base, eventId: newEventId(), type: "turn.completed", ok: false, stopReason: engine.notDispatched ? "not_dispatched" : "disconnected" });
      }
      resolve();
    }));
  }

  private receive(line: string) {
    let frame: { native?: NativeEntry; id?: number; read?: number; event?: RuntimeEvent; value?: unknown; error?: string };
    try { frame = JSON.parse(line); } catch { return; }
    if (frame.native) {
      const { dir, source, msg } = frame.native;
      if ((dir === "in" || dir === "out") && typeof source === "string") appendNative(this.threadId, { dir, source, msg });
      return;
    }
    const event = frame.event;
    if (event) {
      if (event.threadId !== this.threadId || event.provider !== this.driver || (event.providerInstanceId && event.providerInstanceId !== this.instanceId)) return;
      event.eventId = this.eventScope + "-" + event.eventId;
      if (event.type === "turn.started") this.turnId = event.turnId;
      if (event.type === "turn.completed") {
        this.completion = { ...event, providerInstanceId: this.instanceId };
        if (!this.sending) void this.dispose();
      } else this.publish({ ...event, providerInstanceId: this.instanceId });
      return;
    }
    if (frame.read !== undefined) { this.pending.get(frame.read)?.read?.(); return; }
    if (frame.id === undefined) return;
    const call = this.pending.get(frame.id);
    if (!call) return;
    this.pending.delete(frame.id);
    if (typeof frame.error === "string") call.fail(new Error(frame.error));
    else call.done(frame.value);
  }

  request<T>(request: GuestRequest, read?: () => void): Promise<T> {
    if (this.ended) return Promise.reject(new Error("The engine connection has ended."));
    const id = ++this.sequence;
    return new Promise((done, fail) => {
      this.pending.set(id, { done: value => done(value as T), fail, read });
      this.engine.stdin.write(JSON.stringify({ id, request }) + "\n", error => {
        if (!error) return;
        this.pending.delete(id);
        fail(error);
      });
    });
  }

  async send(turn: Extract<GuestRequest, { op: "send" }>["turn"]) {
    this.sending = true;
    try {
      const result = await this.request<{ turnId: string }>({ op: "send", turn });
      this.turnId = result.turnId;
      return result;
    } finally {
      this.sending = false;
      if (this.completion) void this.dispose();
    }
  }

  abort() { this.engine.kill(); }

  get finishing() { return Boolean(this.completion) || Boolean(this.disposing); }

  dispose(): Promise<void> {
    return this.disposing ??= (async () => {
      if (this.ended) return;
      const timer = setTimeout(() => this.engine.kill(), 12_000);
      timer.unref();
      try { await this.request({ op: "dispose" }); } catch {} finally {
        clearTimeout(timer);
        this.engine.stdin.end();
      }
      await this.closed;
    })();
  }
}
