import type { DogState } from "@/lib/mascot";

export type DogMood = "rest" | "wait" | "listen" | "ask" | "think" | "work" | "search" | "alert" | "happy" | "sleep" | "sad" | "angry";
export type DogPose = { x: number; y: number; rotation: number; sx: number; sy: number };
export type DogMatrix = [number, number, number, number, number, number];

const MOODS = {
  idle: "rest", humming: "rest", orbit: "rest", waiting: "wait",
  listening: "listen", dictating: "listen", receiving: "listen", curious: "ask",
  thinking: "think", confused: "think", suspicious: "think",
  working: "work", writing: "work", sending: "work", uploading: "work", loading: "work", dragging: "work", progress: "work",
  searching: "search", radar: "search",
  alerting: "alert", notifying: "alert", scared: "alert", surprised: "alert", waking: "alert", spawning: "alert",
  happy: "happy", excited: "happy", laughing: "happy", playful: "happy", celebrate: "happy", bouncing: "happy", proud: "happy",
  sleeping: "sleep", drowsy: "sleep", "powering-down": "sleep", bored: "sleep",
  sad: "sad", shy: "sad",
  angry: "angry",
} satisfies Record<DogState, DogMood>;

export function dogMood(state: DogState | undefined): DogMood {
  return (state && MOODS[state]) ?? "rest";
}

export const dogMotionTiming = { snooze: 3000, snoozeDelay: 1500, blend: 420, gaze: 120 } as const;

export const BLEND_OVERSHOOT = 1.1;

function bezier(progress: number, x1: number, x2: number, y1: number, y2: number): number {
  if (progress <= 0 || progress >= 1) return progress;
  let low = 0, high = 1, t = progress;
  for (let i = 0; i < 10; i += 1) {
    const x = 3 * (1 - t) ** 2 * t * x1 + 3 * (1 - t) * t ** 2 * x2 + t ** 3;
    if (x < progress) low = t;
    else high = t;
    t = (low + high) / 2;
  }
  return 3 * (1 - t) ** 2 * t * y1 + 3 * (1 - t) * t ** 2 * y2 + t ** 3;
}

export function clampUnit(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

export function smooth(value: number): number {
  const x = clampUnit(value);
  return x * x * (3 - 2 * x);
}

export function backOut(value: number, overshoot: number): number {
  const x = clampUnit(value) - 1;
  return 1 + (overshoot + 1) * x * x * x + overshoot * x * x;
}

export function blendAmount(time: number, since: number): number {
  return backOut((time - since) / dogMotionTiming.blend, BLEND_OVERSHOOT);
}

export function dogMatrix(pose: DogPose, cx: number, cy: number): DogMatrix {
  const radians = pose.rotation * Math.PI / 180;
  const a = Math.cos(radians) * pose.sx, b = Math.sin(radians) * pose.sx;
  const c = -Math.sin(radians) * pose.sy, d = Math.cos(radians) * pose.sy;
  return [a, b, c, d, cx + pose.x - a * cx - c * cy, cy + pose.y - b * cx - d * cy];
}

export function sameMatrix(one: readonly number[] | null, other: readonly number[]): boolean {
  if (one === null || one.length !== other.length) return false;
  for (let i = 0; i < other.length; i += 1) if (Math.abs(one[i] - other[i]) > 0.0005) return false;
  return true;
}

export function dogSeed(name: string): number {
  let h = 0x811c9dc5;
  for (let index = 0; index < name.length; index += 1) {
    h ^= name.charCodeAt(index);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % 9973;
}

export function snoozePose(phase: number, second: boolean, moving: boolean) {
  if (!moving) return { opacity: second ? 0.6 : 0.8, x: second ? 0.45 : 0, y: second ? -0.5 : 0.15, scale: 1 };
  const drift = bezier(phase, 0, 0.58, 0, 1);
  const opacity = phase <= 0.2 ? 0.9 * bezier(phase / 0.2, 0, 0.58, 0, 1) : 0.9 * (1 - bezier((phase - 0.2) / 0.8, 0, 0.58, 0, 1));
  return { opacity, x: 0.45 * drift, y: 0.35 - 1.1 * drift, scale: 0.6 + 0.45 * drift };
}

export const ACT_KEYS = ["x", "lift", "stretch", "grow", "roll", "spin", "yaw", "pitch", "gazeX", "gazeY", "open", "lid", "wink", "browLeft", "browRight", "earLeft", "earRight", "earLift", "sniff", "mouth", "tongue", "pop", "smear", "whirl", "sweat", "spark"] as const;

export type ActKey = (typeof ACT_KEYS)[number];
export type DogAct = Record<ActKey, number>;
export type Move = readonly number[];
export interface Act {
  length: number;
  moves: readonly Move[];
}

export const CH = Object.fromEntries(ACT_KEYS.map((key, index) => [key, index])) as Record<ActKey, number>;

export const MOVE = { pose: 0, wave: 1, hop: 2, spin: 3, blink: 4, pop: 5, burst: 6, sweat: 7, keys: 8, jitter: 9 } as const;
export const WAVE = { bell: 0, shake: 1, steady: 2 } as const;
export const EYE_LEAD = { ms: 90, yaw: 0.022, pitch: 0.03 } as const;

export function pose(start: number, length: number, set: Partial<DogAct>, rise = 220, fall = 300): Move {
  return [MOVE.pose, start, length, rise, fall, ...Object.entries(set).flatMap(([key, value]) => [CH[key as ActKey], value as number])];
}

export function wave(start: number, length: number, key: ActKey, amount: number, cycles: number, shape: keyof typeof WAVE = "bell"): Move {
  return [MOVE.wave, start, length, CH[key], amount, cycles, WAVE[shape]];
}

export function keys(start: number, length: number, key: ActKey, ...values: number[]): Move {
  return [MOVE.keys, start, length, CH[key], ...values];
}

export function hop(start: number, length: number, height: number, squash = 0.12): Move {
  return [MOVE.hop, start, length, height, squash];
}

export function spin(start: number, length: number, turns = 1): Move {
  return [MOVE.spin, start, length, turns];
}

export function blink(start: number, length = 240, side = 0): Move {
  return [MOVE.blink, start, length, side];
}

export function pop(start: number, length: number): Move {
  return [MOVE.pop, start, length];
}

export function burst(start: number, length = 1000): Move {
  return [MOVE.burst, start, length];
}

export function sweat(start: number, length: number): Move {
  return [MOVE.sweat, start, length];
}

export function jitter(start: number, length: number, amount: number): Move {
  return [MOVE.jitter, start, length, amount];
}

export function act(...moves: Move[]): Act {
  return { length: Math.max(...moves.map((move) => move[1] + move[2])), moves };
}

function poseWeight(move: Move, t: number): number {
  const length = move[2], rise = move[3], fall = move[4];
  if (t <= 0 || t >= length) return 0;
  if (t < rise) return backOut(t / rise, 1.2);
  if (t > length - fall) return 1 - smooth((t - length + fall) / fall);
  return 1;
}

function keysAt(move: Move, t: number): number {
  const last = move.length - 5;
  const f = Math.max(0, Math.min(1, t / move[2])) * last;
  const i = Math.min(last - 1, Math.floor(f));
  const u = f - i;
  const p0 = move[4 + Math.max(0, i - 1)], p1 = move[4 + i], p2 = move[5 + i], p3 = move[4 + Math.min(last, i + 2)];
  return 0.5 * (2 * p1 + (p2 - p0) * u + (2 * p0 - 5 * p1 + 4 * p2 - p3) * u * u + (3 * p1 - p0 - 3 * p2 + p3) * u * u * u);
}

function cubicInOut(q: number): number {
  return q < 0.5 ? 4 * q * q * q : 1 - (2 - 2 * q) ** 3 / 2;
}

function leadEyes(channel: number, value: number, out: number[]) {
  if (channel === CH.yaw) out[CH.gazeX] += EYE_LEAD.yaw * value;
  else if (channel === CH.pitch) out[CH.gazeY] += EYE_LEAD.pitch * value;
}

export function playMoves(moves: readonly Move[], local: number, out: number[]) {
  for (const move of moves) {
    const t = local - move[1];
    const length = move[2];
    if (t < 0 || t >= length) continue;
    const p = t / length;
    const kind = move[0];
    if (kind === MOVE.pose) {
      const weight = poseWeight(move, t);
      const ahead = poseWeight(move, t + EYE_LEAD.ms);
      for (let i = 5; i < move.length; i += 2) {
        out[move[i]] += move[i + 1] * weight;
        leadEyes(move[i], move[i + 1] * ahead, out);
      }
    } else if (kind === MOVE.keys) {
      out[move[3]] += keysAt(move, t);
      leadEyes(move[3], keysAt(move, t + EYE_LEAD.ms), out);
    } else if (kind === MOVE.wave) {
      const shape = move[6];
      const envelope = shape === WAVE.bell ? Math.sin(Math.PI * p) : shape === WAVE.shake ? (1 - p) * (1 - p) * smooth(p * 10) : smooth(p * 6) * smooth((1 - p) * 6);
      out[move[3]] += move[4] * envelope * Math.sin(2 * Math.PI * move[5] * p);
    } else if (kind === MOVE.hop) {
      const height = move[3], squash = move[4];
      if (p < 0.18) {
        const crouch = smooth(p / 0.18);
        out[CH.lift] -= 0.1 * height * crouch;
        out[CH.stretch] -= squash * crouch;
        out[CH.earLift] -= 0.3 * height * crouch;
      } else if (p < 0.8) {
        const a = (p - 0.18) / 0.62;
        out[CH.lift] += height * 4 * a * (1 - a) - 0.1 * height * (1 - smooth(a / 0.12));
        out[CH.stretch] += squash * (2 * smooth(a / 0.1) - 1 - smooth((a - 0.1) / 0.4) + 0.4 * smooth((a - 0.6) / 0.4));
        out[CH.earLift] -= 0.3 * height * (1 - 2 * a);
      } else {
        const u = (p - 0.8) / 0.2;
        const land = Math.sin(Math.PI * Math.min(1, u / 0.8));
        out[CH.lift] -= 0.12 * height * land;
        out[CH.stretch] += squash * (0.4 * (1 - smooth(u / 0.12)) - 1.1 * land);
        out[CH.earLift] += 0.3 * height * (1 - smooth(u / 0.3)) - 0.2 * height * land;
      }
    } else if (kind === MOVE.spin) {
      const turn = 360 * move[3];
      out[CH.spin] += p < 0.14 ? -26 * smooth(p / 0.14) : p < 0.86 ? -26 + (turn + 38) * cubicInOut((p - 0.14) / 0.72) : turn + 12 * (1 - smooth((p - 0.86) / 0.14));
    } else if (kind === MOVE.blink) {
      const shut = Math.sin(Math.PI * p) ** 0.6;
      if (move[3] === 0) out[CH.lid] -= 0.94 * shut;
      else out[CH.wink] += move[3] * shut;
    } else if (kind === MOVE.pop) {
      const shown = t < 240 ? backOut(t / 240, 1.7) : t > length - 200 ? 1 - smooth((t - length + 200) / 200) : 1;
      out[CH.pop] = Math.max(out[CH.pop], shown);
    } else if (kind === MOVE.burst) {
      out[CH.spark] = t;
    } else if (kind === MOVE.sweat) {
      out[CH.sweat] = p;
    } else if (kind === MOVE.jitter) {
      const amount = move[3] * smooth(p * 5) * smooth((1 - p) * 5);
      const s = t / 1000;
      out[CH.x] += amount * (0.6 * Math.sin(s * 71) + 0.4 * Math.sin(s * 113 + 1.3));
      out[CH.lift] += 0.6 * amount * Math.sin(s * 89 + 0.7);
      out[CH.roll] += 1.6 * amount * Math.sin(s * 67 + 2.1);
    }
  }
}
