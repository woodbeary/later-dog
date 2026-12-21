import type { TokenUsage } from "./ai";
import { DISK_GB_SECOND_USD, MEMORY_GIB_SECOND_USD, VCPU_SECOND_USD } from "./pool-policy";

export type Provider = "elevenlabs" | "cloudflare" | "xai" | "anthropic";
export type Service = "dictation" | "voice" | "chat" | "typing" | "decisions" | "box";
export type Spend = { service: Service; provider: Provider; units: number; micros: number };

export const PROVIDERS: readonly Provider[] = ["elevenlabs", "cloudflare", "xai", "anthropic"];
export const SERVICES: readonly Service[] = ["dictation", "voice", "chat", "typing", "decisions", "box"];

export type DictationEngine = "elevenlabs" | "nova-3" | "whisper";
export type VoiceEngine = "elevenlabs" | "aura";
export type ChatSource = "anthropic" | "grok" | "workers";

const DICTATION: Record<DictationEngine, { provider: Provider; microsPerSecond: number }> = {
  elevenlabs: { provider: "elevenlabs", microsPerSecond: 220_000 / 3_600 },
  "nova-3": { provider: "cloudflare", microsPerSecond: 5_200 / 60 },
  whisper: { provider: "cloudflare", microsPerSecond: 500 / 60 },
};

const VOICE: Record<VoiceEngine, { provider: Provider; microsPerChar: number }> = {
  elevenlabs: { provider: "elevenlabs", microsPerChar: 50 },
  aura: { provider: "cloudflare", microsPerChar: 30 },
};

const CHAT: Record<ChatSource, { provider: Provider; input: number; cached: number; output: number }> = {
  anthropic: { provider: "anthropic", input: 0.1, cached: 0.01, output: 0.5 },
  grok: { provider: "xai", input: 0.2, cached: 0.05, output: 0.5 },
  workers: { provider: "cloudflare", input: 0.3, cached: 0.006, output: 1.2 },
};

const WORKERS_CHAT: Record<string, { input: number; cached: number; output: number }> = {
  "@cf/deepseek-ai/deepseek-v4.1-flash-1214": { input: 0.3, cached: 0.006, output: 1.2 },
  "@cf/zai-org/glm-5.3": { input: 1.4, cached: 0.26, output: 4.4 },
  "@cf/openai/gpt-oss-120b": { input: 0.35, cached: 0.35, output: 0.75 },
  "@cf/qwen/qwen3.8-27b": { input: 0.45, cached: 0.05, output: 3.2 },
};

function chatPrice(source: ChatSource, model?: string) {
  if (source === "workers" && model && Object.hasOwn(WORKERS_CHAT, model)) {
    return { provider: "cloudflare" as const, ...WORKERS_CHAT[model]! };
  }
  return CHAT[source];
}

const CALL: Record<"typing" | "decisions", { provider: Provider; micros: number }> = {
  typing: { provider: "cloudflare", micros: 28 },
  decisions: { provider: "cloudflare", micros: 480 },
};

const whole = (value: number) => (Number.isFinite(value) && value > 0 ? Math.ceil(value) : 0);

export function dictationSpend(engine: DictationEngine, seconds: number): Spend | null {
  const units = whole(seconds);
  const price = DICTATION[engine];
  return units > 0 ? { service: "dictation", provider: price.provider, units, micros: Math.round(units * price.microsPerSecond) } : null;
}

export function voiceSpend(engine: VoiceEngine, chars: number): Spend | null {
  const units = whole(chars);
  const price = VOICE[engine];
  return units > 0 ? { service: "voice", provider: price.provider, units, micros: Math.round(units * price.microsPerChar) } : null;
}

function chatParts(usage: TokenUsage) {
  const units = whole(usage.total);
  const output = Math.min(units, whole(usage.output));
  const cached = Math.min(units - output, whole(usage.cached));
  return { units, output, cached, fresh: units - output - cached };
}

export function chatSpend(source: ChatSource, usage: TokenUsage, model?: string): Spend | null {
  const { units, output, cached, fresh } = chatParts(usage);
  if (units === 0) return null;
  const price = chatPrice(source, model);
  return { service: "chat", provider: price.provider, units, micros: Math.round(fresh * price.input + cached * price.cached + output * price.output) };
}

export function allowanceTokens(source: ChatSource, usage: TokenUsage, model?: string): number {
  const { units, cached } = chatParts(usage);
  const price = chatPrice(source, model);
  return units - cached + Math.round((cached * price.cached) / price.input);
}

export type Instance = "standard-1" | "standard-2" | "standard-3" | "standard-4";
export type CustomInstanceSpec = { readonly vcpu: number; readonly memoryMib: number; readonly diskMb: number };
export type InstanceSpec = Instance | CustomInstanceSpec;
export type InstanceShape = { vcpus: number; memoryGib: number; diskGb: number };

export const INSTANCE_SHAPES: Record<Instance, InstanceShape> = {
  "standard-1": { vcpus: 0.5, memoryGib: 4, diskGb: 8 },
  "standard-2": { vcpus: 1, memoryGib: 6, diskGb: 12 },
  "standard-3": { vcpus: 2, memoryGib: 8, diskGb: 16 },
  "standard-4": { vcpus: 4, memoryGib: 12, diskGb: 20 },
};

const nonNegative = (value: number) => (Number.isFinite(value) && value > 0 ? value : 0);

export function instanceShape(spec: InstanceSpec): InstanceShape {
  if (typeof spec === "string") return INSTANCE_SHAPES[spec];
  return {
    vcpus: nonNegative(spec.vcpu),
    memoryGib: nonNegative(spec.memoryMib) / 1024,
    diskGb: nonNegative(spec.diskMb) / 1000,
  };
}

export function machineSpend(seconds: number, instance: InstanceSpec, cpuShare: number): Spend | null {
  const units = whole(seconds);
  if (units === 0) return null;
  const shape = instanceShape(instance);
  const share = Number.isFinite(cpuShare) ? Math.min(1, Math.max(0, cpuShare)) : 1;
  const usdPerSecond = shape.memoryGib * MEMORY_GIB_SECOND_USD + shape.diskGb * DISK_GB_SECOND_USD + shape.vcpus * share * VCPU_SECOND_USD;
  return { service: "box", provider: "cloudflare", units, micros: Math.round(units * usdPerSecond * 1_000_000) };
}

export function boxSpend(seconds: number, cpuShare: number, instance: InstanceSpec = "standard-4"): Spend | null {
  return machineSpend(seconds, instance, cpuShare);
}

export function callSpend(service: "typing" | "decisions"): Spend {
  const price = CALL[service];
  return { service, provider: price.provider, units: 1, micros: price.micros };
}

export function isSpend(value: unknown): value is Spend {
  if (!value || typeof value !== "object") return false;
  const spend = value as Partial<Spend>;
  return (SERVICES as readonly unknown[]).includes(spend.service)
    && (PROVIDERS as readonly unknown[]).includes(spend.provider)
    && typeof spend.units === "number" && Number.isFinite(spend.units) && spend.units >= 0
    && typeof spend.micros === "number" && Number.isFinite(spend.micros) && spend.micros >= 0;
}
