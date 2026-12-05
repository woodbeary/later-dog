import { act, ACT_KEYS, blink, burst, CH, hop, jitter, keys, MOVE, playMoves, pop, pose, smooth, spin, sweat, wave, type Act, type ActKey, type DogAct, type DogMood, type Move } from "./dog-motion";

export interface MoodPlan {
  cycle: number;
  base: Partial<DogAct>;
  entry?: Act;
  acts: readonly Act[];
}

export const CALM = { lively: 60_000, slower: 300_000 } as const;

export function calmEvery(elapsed: number): number {
  if (!(elapsed >= CALM.lively)) return 1;
  return elapsed < CALM.slower ? 2 : 4;
}

const lookAround = act(
  keys(0, 2600, "yaw", 0, -34, -34, 32, 32, 0),
  keys(0, 2600, "roll", 0, -7, -7, 7, 7, 0),
  keys(0, 2600, "pitch", 0, 5, 5, 3, 3, 0),
  blink(1150),
);

const curiousTilt = act(
  pose(0, 1700, { roll: 24, yaw: 10, earLeft: 18, earRight: -8, browLeft: 2, open: 0.08 }, 200, 360),
  wave(150, 500, "earLeft", 14, 2, "shake"),
  hop(900, 520, 5, 0.08),
);

const yawn = act(
  pose(0, 2000, { pitch: 20, mouth: 1, tongue: 0.35, lid: -0.9, stretch: 0.1, earLeft: -12, earRight: -12 }, 520, 460),
  wave(2000, 600, "roll", 12, 3, "shake"),
  wave(2000, 600, "earLeft", 18, 3, "shake"),
  wave(2000, 600, "earRight", -18, 3, "shake"),
);

const sniffAir = act(
  pose(0, 1700, { pitch: 18, yaw: -12, lid: -0.25 }, 260, 340),
  wave(250, 1200, "sniff", 1, 5, "steady"),
  wave(250, 1200, "lift", 0.8, 5, "steady"),
);

const shakeOff = act(
  wave(0, 1000, "roll", 24, 4.5, "shake"),
  wave(0, 1000, "earLeft", 30, 4.5, "shake"),
  wave(0, 1000, "earRight", -30, 4.5, "shake"),
  wave(0, 1000, "x", 3, 4.5, "shake"),
  pose(0, 1000, { lid: -0.6 }, 80, 200),
  blink(1150),
);

const winkAtYou = act(
  pose(0, 1500, { grow: 0.1, open: 0.12, mouth: 0.25, roll: 8 }, 220, 380),
  hop(80, 480, 4, 0.08),
  blink(550, 380, 1),
);

export const PLANS: Record<DogMood, MoodPlan> = {
  rest: { cycle: 4600, base: {}, acts: [lookAround, curiousTilt, yawn, sniffAir, shakeOff, winkAtYou] },
  think: {
    cycle: 4200,
    base: { yaw: -14, pitch: 12, roll: -6, gazeX: -0.5, gazeY: 0.6, browLeft: 2.2 },
    acts: [
      act(
        keys(0, 2600, "yaw", 0, 44, 44, 44, 0),
        keys(0, 2600, "roll", 0, 16, 16, 16, 0),
        keys(0, 2600, "gazeX", 0, 1.1, 1.1, 1.1, 0),
        pose(0, 2600, { browRight: 3, browLeft: -2 }, 400, 400),
        blink(1700),
      ),
      act(
        keys(0, 2400, "yaw", 0, -16, -16, -16, 0),
        keys(0, 2400, "pitch", 0, 8, 8, 8, 0),
        keys(0, 2400, "roll", 0, -12, -12, -12, 0),
        keys(0, 2400, "lift", 0, 3, 3, 3, 0),
        keys(0, 2400, "gazeX", 0, -0.5, 0.2, -0.5, 0.2, 0),
        pose(0, 2400, { browLeft: 1.6, lid: -0.15 }, 300, 400),
      ),
      act(
        keys(0, 1800, "gazeX", 0, 0.9, 0, -0.9, 0, 0.6, 0),
        keys(0, 1800, "gazeY", 0, 0.4, 1, 0.4, -0.5, 0, 0),
        wave(0, 1800, "roll", 18, 1),
        wave(0, 1800, "yaw", 18, 1),
        wave(0, 1800, "x", 4, 1),
      ),
      act(
        pose(0, 2200, { lid: -0.4, browLeft: -2, browRight: -1, pitch: -6 }, 300, 400),
        wave(250, 1800, "pitch", 13, 2.5, "steady"),
        wave(250, 1800, "lift", 2, 2.5, "steady"),
      ),
      act(
        pose(0, 1600, { open: 0.25, browLeft: 1.5, browRight: 3, earLeft: 18, earRight: 18, yaw: 14, pitch: -10, mouth: 0.3 }, 140, 420),
        hop(60, 560, 10, 0.14),
        pop(220, 1200),
      ),
      act(
        keys(0, 2600, "roll", 0, 18, 18, -16, -16, 0),
        keys(0, 2600, "yaw", 0, 26, 26, -10, -10, 0),
        keys(0, 2600, "gazeX", 0, 0.8, 0.8, -0.8, -0.8, 0),
      ),
    ],
  },
  work: {
    cycle: 3600,
    base: { pitch: -14, gazeY: -0.6, lid: -0.18, earLeft: 6, earRight: 6 },
    acts: [
      act(
        keys(0, 2600, "yaw", 0, -26, -17, -9, 0, 9, 17, 26, -26, -17, -9, 0, 9, 17, 26, 0),
        keys(0, 2600, "pitch", 0, 0, 0, 0, 0, 0, 0, 0, -6, -6, -6, -6, -6, -6, -6, 0),
      ),
      act(
        wave(0, 1700, "pitch", 13, 6, "steady"),
        wave(0, 1700, "lift", 2.5, 6, "steady"),
        jitter(0, 1700, 1),
        wave(0, 1700, "earLeft", 10, 6, "steady"),
        wave(0, 1700, "earRight", 10, 6, "steady"),
      ),
      act(
        pose(0, 2200, { tongue: 0.6, mouth: 0.15, lid: -0.32, yaw: -12, roll: -14, browLeft: -1.5, browRight: -1.5 }, 280, 340),
        wave(300, 1600, "pitch", 4, 3, "steady"),
      ),
      act(
        wave(0, 1900, "lift", 5.5, 5, "steady"),
        wave(0, 1900, "roll", 10, 2.5, "steady"),
        wave(0, 1900, "earLeft", 16, 5, "steady"),
        wave(0, 1900, "earRight", -16, 5, "steady"),
        sweat(300, 1500),
      ),
      act(
        wave(0, 900, "yaw", 22, 3, "shake"),
        pose(0, 950, { browLeft: -2, browRight: -2, lid: -0.3 }, 100, 200),
        wave(1000, 800, "pitch", 13, 2),
        pose(1000, 1000, { open: 0.22, browLeft: 2.5, browRight: 2.5, mouth: 0.35, earLeft: 14, earRight: 14 }, 120, 320),
        hop(1050, 520, 7, 0.12),
      ),
      act(
        pose(0, 2000, { grow: 0.14, pitch: -10, open: 0.16, lift: -2, lid: 0.1 }, 300, 400),
        keys(200, 1600, "gazeX", 0, 0.5, -0.3, 0.6, -0.4, 0),
      ),
    ],
  },
  search: {
    cycle: 3400,
    base: { pitch: -8, yaw: 8, earLeft: 8, earRight: 8 },
    acts: [
      act(
        keys(0, 2600, "yaw", 0, -38, -38, 30, 30, 0),
        pose(0, 2600, { pitch: -10, lift: -2 }, 300, 400),
        wave(500, 500, "sniff", 1, 2.5, "steady"),
        wave(1500, 500, "sniff", 1, 2.5, "steady"),
        wave(0, 2600, "earLeft", 8, 2),
      ),
      act(
        keys(0, 2600, "yaw", 0, 30, 30, 30, -42, -42, -42, 0),
        pose(0, 2600, { lid: -0.45, pitch: 14, earLeft: 18, earRight: 18, browLeft: -1, browRight: -1 }, 300, 400),
      ),
      act(
        hop(0, 640, 11, 0.14),
        pose(0, 1400, { grow: 0.12, open: 0.15 }, 300, 400),
        wave(200, 700, "earLeft", 14, 2, "shake"),
        wave(200, 700, "earRight", -14, 2, "shake"),
      ),
      act(
        keys(0, 2000, "x", 0, -11, -11, -11, 0),
        keys(0, 2000, "yaw", 0, 28, 28, 28, 0),
        keys(0, 2000, "roll", 0, -16, -16, -16, 0),
        blink(1000),
      ),
      act(
        keys(0, 1300, "yaw", 0, -30, -30, 30, 30, -8, 0),
        pose(0, 1300, { open: 0.12 }, 120, 200),
        blink(620),
      ),
    ],
  },
  ask: {
    cycle: 3000,
    base: { roll: 14, pitch: 4, open: 0.14, browLeft: 1.6, browRight: 1.6, earLeft: 10, earRight: -6 },
    acts: [
      act(
        keys(0, 1900, "roll", 0, -30, -30, -30, 0),
        keys(0, 1900, "earLeft", 0, -16, -16, -16, 0),
        keys(0, 1900, "earRight", 0, 16, 16, 16, 0),
        hop(1000, 460, 5, 0.1),
      ),
      act(
        hop(0, 460, 8, 0.12),
        hop(460, 460, 6, 0.1),
        pose(0, 920, { open: 0.08, mouth: 0.3 }, 120, 200),
      ),
      act(
        pose(0, 1800, { grow: 0.14, roll: -14, open: 0.12, mouth: 0.2 }, 260, 400),
        blink(900, 300, -1),
      ),
      act(
        wave(0, 1300, "lift", 5.5, 4, "steady"),
        wave(0, 1300, "roll", 8, 2, "steady"),
        wave(0, 1300, "x", 3, 2, "steady"),
      ),
    ],
  },
  listen: {
    cycle: 3200,
    base: { roll: -12, open: 0.08, earLeft: 14, earRight: 14, earLift: 1.5 },
    acts: [
      act(
        keys(0, 1800, "yaw", 0, 28, 28, 28, 0),
        wave(100, 700, "earLift", 3.5, 2, "shake"),
        pose(0, 1800, { earLeft: 14, earRight: 14, open: 0.12, roll: -6 }, 150, 300),
      ),
      act(pose(0, 1900, { grow: 0.12, roll: -10, lid: -0.15, yaw: -12 }, 300, 400)),
      act(
        wave(0, 1900, "pitch", 13, 3, "steady"),
        pose(0, 1900, { mouth: 0.18 }, 300, 300),
      ),
      act(
        keys(0, 2000, "roll", 0, 26, 26, 26, 0),
        keys(0, 2000, "earLeft", 0, -10, -10, -10, 0),
      ),
    ],
  },
  wait: {
    cycle: 4800,
    base: { yaw: -16, roll: 5, gazeX: -0.7, lid: -0.4, earLeft: -6, earRight: -6 },
    acts: [
      act(
        wave(0, 3000, "roll", 16, 1.5),
        wave(0, 3000, "x", 4, 1.5),
      ),
      act(
        keys(0, 1800, "yaw", 0, 36, 36, 36, 0),
        pose(0, 1800, { lid: 0.32, gazeX: 0.7 }, 200, 300),
        blink(300),
      ),
      act(
        keys(0, 2200, "lift", 0, 4, -6, -6, 0),
        keys(0, 2200, "stretch", 0, 0.09, -0.08, -0.05, 0),
        pose(700, 1400, { lid: -0.3, earLeft: -10, earRight: -10, mouth: 0.25 }, 300, 400),
      ),
      act(
        wave(0, 1300, "pitch", 13, 4, "steady"),
        wave(0, 1300, "lift", 2.4, 4, "steady"),
        wave(0, 1300, "earLeft", 6, 4, "steady"),
      ),
      act(pose(0, 1800, { pitch: 16, mouth: 0.9, tongue: 0.3, lid: -0.55, stretch: 0.08 }, 480, 420)),
    ],
  },
  alert: {
    cycle: 2800,
    base: { open: 0.22, browLeft: 2.6, browRight: 2.6, earLeft: 14, earRight: 14, earLift: 2 },
    entry: act(
      hop(0, 720, 15, 0.2),
      pop(160, 1300),
      pose(0, 1400, { open: 0.15, earLift: 3 }, 120, 400),
      jitter(720, 520, 1.3),
    ),
    acts: [
      act(pop(0, 1100), hop(0, 520, 7, 0.12)),
      act(
        jitter(0, 800, 2),
        pose(0, 800, { stretch: -0.1, earLift: -2 }, 100, 200),
        wave(0, 800, "earLeft", 12, 6, "steady"),
        wave(0, 800, "earRight", -12, 6, "steady"),
      ),
      act(pose(0, 1500, { grow: 0.12 }, 200, 300), wave(0, 1500, "roll", 9, 2)),
      act(keys(0, 1600, "yaw", 0, -30, 30, 0), pose(0, 1600, { open: 0.1 }, 150, 300)),
    ],
  },
  happy: {
    cycle: 2400,
    base: { mouth: 0.35, tongue: 1, earLeft: 8, earRight: 8 },
    entry: act(
      hop(0, 1060, 18, 0.2),
      spin(140, 960),
      burst(560, 900),
      wave(1060, 380, "roll", 9, 1.5, "shake"),
    ),
    acts: [
      act(
        wave(0, 1600, "mouth", 0.3, 6, "steady"),
        wave(0, 1600, "lift", 1.4, 6, "steady"),
        wave(0, 1600, "tongue", 0.15, 6, "steady"),
        pose(0, 1600, { grow: 0.12, lid: -0.35 }, 250, 350),
      ),
      act(hop(0, 520, 9, 0.14), hop(520, 520, 7, 0.12)),
      act(wave(0, 1300, "roll", 13, 3), wave(0, 1300, "x", 4, 3)),
      act(pose(0, 1000, { roll: 15, grow: 0.08 }, 160, 300), blink(200, 380, 1)),
    ],
  },
  sleep: {
    cycle: 5200,
    base: { lift: -4, roll: 12, pitch: -8, earLeft: -12, earRight: -12 },
    acts: [
      act(wave(0, 4000, "stretch", 0.05, 1), wave(0, 4000, "lift", 1.6, 1)),
      act(
        keys(0, 2600, "pitch", 0, -6, -12, -16, 6, 0),
        keys(0, 2600, "lift", 0, -2, -4, -6, 2, 0),
        keys(0, 2600, "roll", 0, 4, 8, 10, -4, 0),
      ),
      act(
        wave(0, 600, "earLeft", 20, 2.5, "shake"),
        keys(400, 1400, "roll", 0, -8, -8, 0),
        keys(400, 1400, "stretch", 0, 0.05, 0, 0),
      ),
      act(
        wave(0, 1600, "mouth", 0.25, 3),
        wave(0, 1600, "roll", 5, 2),
        wave(300, 900, "sniff", 1, 3, "steady"),
      ),
    ],
  },
  sad: {
    cycle: 4800,
    base: { lift: -3, pitch: -12, gazeY: -0.6, lid: -0.22, browLeft: -1, browRight: -1, earLeft: -14, earRight: -14 },
    acts: [
      act(
        keys(0, 2200, "lift", 0, 3, -5, -5, 0),
        keys(0, 2200, "stretch", 0, 0.06, -0.06, -0.05, 0),
        pose(600, 1500, { lid: -0.35, earLeft: -8, earRight: -8 }, 300, 400),
      ),
      act(keys(0, 2200, "yaw", 0, -26, -26, 0), keys(0, 2200, "pitch", 0, -8, -8, 0)),
      act(pose(0, 1500, { gazeY: 1.4, browLeft: 2, browRight: 2, pitch: 12, open: 0.1 }, 300, 400)),
      act(wave(0, 1000, "roll", 5, 4, "shake"), pose(0, 1000, { mouth: 0.18, lid: -0.3, pitch: -14 }, 150, 300)),
    ],
  },
  angry: {
    cycle: 2800,
    base: { pitch: -6, lid: -0.38, earLeft: -16, earRight: -16 },
    acts: [
      act(
        wave(0, 900, "yaw", 32, 3.5, "shake"),
        wave(0, 900, "earLeft", 20, 3.5, "shake"),
        wave(0, 900, "earRight", -20, 3.5, "shake"),
      ),
      act(keys(0, 900, "stretch", 0, 0.09, -0.09, 0), pose(0, 900, { mouth: 0.35, lid: -0.15 }, 120, 250)),
      act(pose(0, 1600, { grow: 0.12, lid: -0.2, pitch: -10 }, 200, 300)),
      act(hop(0, 380, 4, 0.16), hop(420, 380, 4, 0.16)),
    ],
  },
};

export function spinsOnEntry(mood: DogMood): boolean {
  return PLANS[mood].entry?.moves.some((move) => move[0] === MOVE.spin) ?? false;
}

export const ACTING = {
  blink: { slot: 3800, close: 70, shut: 40, open: 120, again: 280, skip: 0.1, twice: 0.22, slow: 1.7 },
  swap: { length: 200, peak: 70 },
  take: { length: 380, squash: 0.08 },
  smear: { from: 0.09, full: 0.22, yaw: 0.5, roll: 0.56 },
  whirl: { from: 0.45, full: 1.1 },
  sample: 16,
} as const;

export const BROWED: readonly DogMood[] = ["think", "sad", "angry", "ask", "alert", "work", "search", "listen", "wait"];
const STEADY_EYES: readonly DogMood[] = ["sleep", "happy"];
const SLOW_BLINKS: readonly DogMood[] = ["think", "wait"];
const MULTIPLIED: readonly ActKey[] = ["stretch", "grow", "open", "lid"];

const NEUTRAL = ACT_KEYS.map((key) => (MULTIPLIED.includes(key) ? 1 : key === "spark" ? -1 : 0));

const BASES = Object.fromEntries(
  Object.entries(PLANS).map(([mood, plan]) => [mood, NEUTRAL.map((value, index) => value + (plan.base[ACT_KEYS[index]] ?? 0))]),
) as Record<DogMood, number[]>;

function toAct(values: readonly number[]): DogAct {
  const made = {} as DogAct;
  for (let index = 0; index < ACT_KEYS.length; index += 1) made[ACT_KEYS[index]] = values[index];
  return made;
}

export function moodAct(mood: DogMood): DogAct {
  return toAct(BASES[mood]);
}

function pick(slot: number, seed: number, salt: number): number {
  const value = slot * 1.618 + seed * 0.0137 + salt * 7.31;
  const x = Math.sin(value * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
}

export function lidAt(at: number): number {
  const { close, shut, open } = ACTING.blink;
  if (at <= 0 || at >= close + shut + open) return 1;
  if (at < close) return 1 - 0.92 * smooth(at / close);
  if (at < close + shut) return 0.08;
  return 0.08 + 0.92 * smooth((at - close - shut) / open);
}

export function blinkLid(time: number, seed: number, slow: boolean): number {
  const { slot: length, again, skip, twice, slow: slower } = ACTING.blink;
  const t = time + seed * 53;
  const slot = Math.floor(t / length);
  if (pick(slot, seed, 1) < skip) return 1;
  const at = (t - slot * length - (0.08 + 0.64 * pick(slot, seed, 2)) * length) / (slow ? slower : 1);
  return Math.min(lidAt(at), pick(slot, seed, 3) < twice ? lidAt(at - again) : 1);
}

export const CALM_BLINK = { every: 5400, length: ACTING.blink.close + ACTING.blink.shut + ACTING.blink.open } as const;

function calmAt(time: number): number {
  return ((time % CALM_BLINK.every) + CALM_BLINK.every) % CALM_BLINK.every;
}

export function calmBlinking(time: number): boolean {
  return calmAt(time) < CALM_BLINK.length;
}

export function nextCalmBlink(time: number): number {
  return Math.ceil(time / CALM_BLINK.every) * CALM_BLINK.every;
}

export function calmLid(mood: DogMood, time: number): number {
  return STEADY_EYES.includes(mood) ? 1 : lidAt(calmAt(time));
}

export function swapLid(sinceMood: number): number {
  const { length, peak } = ACTING.swap;
  if (sinceMood <= 0 || sinceMood >= length) return 1;
  const closing = sinceMood < peak ? sinceMood / peak : 1 - (sinceMood - peak) / (length - peak);
  return 1 - 0.85 * smooth(closing);
}

function coprime(step: number, count: number): boolean {
  let a = step, b = count;
  while (b !== 0) {
    const rest = a % b;
    a = b;
    b = rest;
  }
  return a === 1;
}

function blockStart(count: number, block: number, seed: number): number {
  const start = Math.floor(pick(block, seed, 12) * count) % count;
  return block === 0 && start === 0 ? 1 : start;
}

export function actIndex(count: number, cycle: number, seed: number): number {
  if (cycle <= 0 || count < 2) return 0;
  const n = cycle - 1;
  const block = Math.floor(n / count);
  const first = blockStart(count, block, seed);
  const next = blockStart(count, block + 1, seed);
  const offset = Math.floor(pick(block, seed, 13) * (count - 1));
  let step = 1;
  for (let tries = 0; tries < count - 1; tries += 1) {
    const candidate = 1 + ((offset + tries) % (count - 1));
    if (coprime(candidate, count) && (((first - candidate - next) % count) + count) % count !== 0) {
      step = candidate;
      break;
    }
  }
  return (first + (n - block * count) * step) % count;
}

const LONGEST = Object.fromEntries(
  Object.entries(PLANS).map(([mood, plan]) => [mood, Math.max(...plan.acts.map((one) => one.length))]),
) as Record<DogMood, number>;

export function mountedSince(mood: DogMood, time: number, seed: number): number {
  const plan = PLANS[mood];
  const quiet = Math.max(0, plan.cycle - LONGEST[mood]);
  return time - (plan.entry?.length ?? 0) - plan.cycle + quiet * pick(0, seed, 21);
}

function perform(mood: DogMood, time: number, sinceMood: number, startedAt: number, seed: number, out: number[]) {
  const plan = PLANS[mood];
  const since = time - sinceMood;
  if (!(since >= 0)) return;
  const entry = plan.entry;
  if (entry !== undefined && since < entry.length) {
    playMoves(entry.moves, since, out);
    return;
  }
  const clock = entry === undefined ? since : since - entry.length;
  const cycle = Math.floor(clock / plan.cycle);
  const local = clock - cycle * plan.cycle;
  if (cycle > 0 && cycle % calmEvery(time - local - startedAt) !== 0) return;
  const chosen = plan.acts[actIndex(plan.acts.length, entry === undefined ? cycle : cycle + 1, seed)];
  if (local < chosen.length) playMoves(chosen.moves, local, out);
}

function wrapTurn(degrees: number): number {
  return ((((degrees + 180) % 360) + 360) % 360) - 180;
}

export interface Beat {
  at: number;
  moves: readonly Move[];
}

function playBeats(beats: readonly Beat[], time: number, out: number[]) {
  for (const beat of beats) playMoves(beat.moves, time - beat.at, out);
}

export function liveAct(mood: DogMood, time: number, sinceMood: number, startedAt: number, seed: number, beats: readonly Beat[] = []): DogAct {
  const now = BASES[mood].slice();
  const before = BASES[mood].slice();
  perform(mood, time, sinceMood, startedAt, seed, now);
  perform(mood, time - ACTING.sample, sinceMood, startedAt, seed, before);
  playBeats(beats, time, now);
  playBeats(beats, time - ACTING.sample, before);
  const { smear, whirl, take, sample } = ACTING;
  const sweep = (now[CH.x] - before[CH.x] + smear.yaw * (now[CH.yaw] - before[CH.yaw]) + smear.roll * (now[CH.roll] - before[CH.roll])) / sample;
  now[CH.smear] = Math.sign(sweep) * smooth((Math.abs(sweep) - smear.from) / (smear.full - smear.from));
  now[CH.whirl] = smooth((Math.abs(wrapTurn(now[CH.spin] - before[CH.spin])) / sample - whirl.from) / (whirl.full - whirl.from));
  const since = time - sinceMood;
  if (since >= 0 && since < take.length) {
    const p = since / take.length;
    now[CH.stretch] -= take.squash * Math.sin(2 * Math.PI * p) * (1 - p);
  }
  const blinking = STEADY_EYES.includes(mood) ? 1 : blinkLid(time, seed, SLOW_BLINKS.includes(mood));
  now[CH.lid] = Math.max(0.04, Math.min(1.3, now[CH.lid] * Math.min(blinking, swapLid(since))));
  return toAct(now);
}

export function mixAct(from: DogAct, to: DogAct, amount: number): DogAct {
  const mixed = { ...to };
  for (const key of ACT_KEYS) mixed[key] = from[key] + (to[key] - from[key]) * amount;
  const start = wrapTurn(from.spin);
  mixed.spin = start + (wrapTurn(to.spin) - start) * amount;
  mixed.spark = to.spark >= 0 ? to.spark : from.spark;
  mixed.lid = Math.max(0.04, Math.min(1.3, mixed.lid));
  return mixed;
}

export const SMALL_FACE = { full: 56, most: 1.3 } as const;

const GAINED: readonly ActKey[] = ["yaw", "pitch", "roll", "gazeX", "gazeY", "browLeft", "browRight", "earLeft", "earRight", "earLift"];

export function faceGain(size: number): number {
  if (!(size > 0)) return 1;
  return Math.min(SMALL_FACE.most, Math.max(1, SMALL_FACE.full / size));
}

export function amplify(values: DogAct, gain: number): DogAct {
  if (gain === 1) return values;
  const louder = { ...values };
  for (const key of GAINED) louder[key] = values[key] * gain;
  return louder;
}

export const LOOK = { yaw: 12, pitch: -8, gazeX: 0.7, gazeY: -0.7 } as const;

export function lookAt(values: DogAct, x: number, y: number): DogAct {
  if (x === 0 && y === 0) return values;
  return { ...values, yaw: values.yaw + LOOK.yaw * x, pitch: values.pitch + LOOK.pitch * y, gazeX: values.gazeX + LOOK.gazeX * x, gazeY: values.gazeY + LOOK.gazeY * y };
}
