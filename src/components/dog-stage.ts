import { amplify, liveAct, lookAt, mixAct, moodAct, mountedSince, type Beat } from "./dog-acting";
import { blendAmount, dogMotionTiming, snoozePose, type DogAct, type DogMood, type Move } from "./dog-motion";
import { dogMatrices, MARK, SPARKS, type DogMatrices, type DogRig } from "./dog-rig";

export interface StageHost {
  now(): number;
  request(run: () => void): number;
  cancel(handle: number): void;
}

export interface FaceSetup {
  mood: DogMood;
  rig: DogRig;
  gain: number;
  seed: number;
  size: number;
  look: { x: number; y: number };
  live: boolean;
  sleep: boolean;
}

export type SnoozeLook = ReturnType<typeof snoozePose>;

export interface FaceFrame {
  matrices: DogMatrices;
  popper: DogMood;
  snooze: readonly [SnoozeLook, SnoozeLook] | null;
}

interface Clock {
  since: number;
  startedAt: number;
  holders: number;
}

interface Leaving {
  mood: DogMood;
  clock: Pick<Clock, "since" | "startedAt"> | null;
  beats: readonly Beat[];
  frozen: DogAct | null;
}

export const POPPERS = ["alert", "think"] as const satisfies readonly DogMood[];
export type Popper = (typeof POPPERS)[number];

function pops(mood: DogMood): boolean {
  return (POPPERS as readonly DogMood[]).includes(mood);
}

export const SNOOZE_LAYOUT = [
  { font: 1, top: 0.2, right: 0.55 },
  { font: 0.75, top: 0.15, right: 0.4125 },
] as const;

export function snoozeUnits(size: number): number {
  return (Math.max(7, Math.round(size * 0.42)) * 100) / size;
}

export function snoozeSpot(size: number, second: boolean) {
  const units = snoozeUnits(size);
  const layout = SNOOZE_LAYOUT[second ? 1 : 0];
  const font = units * layout.font;
  const right = 100 + units * layout.right;
  const top = -units * layout.top;
  return { font, x: right, y: top + 0.8 * font, cx: right - 0.27 * font, cy: top + 0.5 * font, step: units * layout.font };
}

function fixed(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function snoozeGlyph(size: number, second: boolean): { d: string; width: number } {
  const spot = snoozeSpot(size, second);
  const halfWidth = 0.2 * spot.font, halfHeight = 0.22 * spot.font;
  const left = fixed(spot.cx - halfWidth), right = fixed(spot.cx + halfWidth);
  const top = fixed(spot.cy - halfHeight), bottom = fixed(spot.cy + halfHeight);
  return { d: `M${left} ${top}H${right}L${left} ${bottom}H${right}`, width: fixed(0.12 * spot.font) };
}

const transforms = new WeakMap<Element, string>();
const opacities = new WeakMap<Element, string>();

function put(element: Element, matrix: readonly number[], opacity?: number) {
  const transform = `matrix(${fixed(matrix[0])} ${fixed(matrix[1])} ${fixed(matrix[2])} ${fixed(matrix[3])} ${fixed(matrix[4])} ${fixed(matrix[5])})`;
  if (transforms.get(element) !== transform) {
    element.setAttribute("transform", transform);
    transforms.set(element, transform);
  }
  if (opacity === undefined) return;
  const shown = String(fixed(Math.max(0, Math.min(1, opacity))));
  if (opacities.get(element) !== shown) {
    element.setAttribute("opacity", shown);
    opacities.set(element, shown);
  }
}

type Parts = Map<string, Element[]>;

export function faceParts(face: Element): Parts {
  const parts: Parts = new Map();
  for (const element of face.querySelectorAll("[data-part]")) {
    const name = element.getAttribute("data-part") ?? "";
    const list = parts.get(name);
    if (list) list.push(element);
    else parts.set(name, [element]);
  }
  return parts;
}

const MATRIX_PARTS = {
  body: "body", surface: "surface", face: "face",
  "eye-l": "eyeLeft", "eye-r": "eyeRight", "brow-l": "browLeft", "brow-r": "browRight", "ear-l": "left", "ear-r": "right",
} as const satisfies Record<string, keyof Omit<DogMatrices, "marks" | "sparks">>;

const MARK_PARTS = { jaw: MARK.jaw, tongue: MARK.tongue, smear: MARK.smear, whirl: MARK.whirl, sweat: MARK.sweat } as const;

function slice(all: readonly number[], index: number): [number[], number] {
  const at = index * 7;
  return [all.slice(at, at + 6), all[at + 6]];
}

export function paintFace(parts: Parts, frame: FaceFrame, size: number) {
  const { matrices } = frame;
  for (const [part, key] of Object.entries(MATRIX_PARTS)) {
    for (const element of parts.get(part) ?? []) put(element, matrices[key]);
  }
  for (const [part, index] of Object.entries(MARK_PARTS)) {
    const [matrix, opacity] = slice(matrices.marks, index);
    for (const element of parts.get(part) ?? []) put(element, matrix, opacity);
  }
  const [popMatrix, popOpacity] = slice(matrices.marks, MARK.pop);
  for (const mood of POPPERS) {
    for (const element of parts.get(`pop-${mood}`) ?? []) put(element, popMatrix, mood === frame.popper ? popOpacity : 0);
  }
  for (let index = 0; index < SPARKS.count; index += 1) {
    const [matrix, opacity] = slice(matrices.sparks, index);
    for (const element of parts.get(`spark-${index}`) ?? []) put(element, matrix, opacity);
  }
  frame.snooze?.forEach((look, index) => {
    const spot = snoozeSpot(size, index === 1);
    const tx = look.x * spot.step, ty = look.y * spot.step, k = look.scale;
    for (const element of parts.get(`z-${index + 1}`) ?? []) put(element, [k, 0, 0, k, tx + spot.cx * (1 - k), ty + spot.cy * (1 - k)], look.opacity);
  });
}

function beatEnd(moves: readonly Move[]): number {
  return Math.max(...moves.map((move) => move[1] + move[2]));
}

export class DogActor {
  private setup: FaceSetup;
  private shown: DogMood;
  private clock: Clock | null = null;
  private leaving: Leaving | null = null;
  private changedAt = -Infinity;
  private gaze = { x: 0, y: 0 };
  private gazeAt = -Infinity;
  private beats: Beat[] = [];
  private parts: Parts = new Map();
  seen = true;

  constructor(private readonly stage: DogStage, setup: FaceSetup, readonly face: Element) {
    this.setup = setup;
    this.shown = setup.mood;
    this.gaze = { ...setup.look };
    stage.join(this);
    this.update(setup);
  }

  update(setup: FaceSetup) {
    const time = this.stage.host.now();
    const before = this.setup;
    this.setup = setup;
    this.parts = faceParts(this.face);
    const moodChanged = setup.mood !== this.shown;
    if (setup.live && (!this.clock || setup.seed !== before.seed)) {
      if (moodChanged) this.leave(time);
      if (this.clock) this.stage.drop(before.seed, this.shown);
      this.shown = setup.mood;
      this.clock = this.stage.hold(setup.seed, setup.mood, time, moodChanged);
    } else if (setup.live && moodChanged) {
      this.leave(time);
      this.stage.drop(before.seed, this.shown);
      this.shown = setup.mood;
      this.clock = this.stage.hold(setup.seed, setup.mood, time, true);
    } else if (!setup.live && (this.clock || moodChanged)) {
      this.leave(time);
      if (this.clock) this.stage.drop(before.seed, this.shown);
      this.clock = null;
      this.beats = [];
      this.shown = setup.mood;
    }
    this.stage.track(this);
    this.draw(time);
  }

  beat(moves: readonly Move[]) {
    if (!this.clock || this.stage.reduced) return;
    this.beats.push({ at: this.stage.host.now(), moves });
    this.stage.track(this);
  }

  see(seen: boolean) {
    this.seen = seen;
    this.stage.track(this);
  }

  needsTicks(): boolean {
    return this.seen && !this.stage.reduced && (this.clock !== null || this.leaving !== null);
  }

  dispose() {
    if (this.clock) this.stage.drop(this.setup.seed, this.shown);
    this.clock = null;
    this.leaving = null;
    this.stage.part(this);
  }

  draw(time: number) {
    paintFace(this.parts, this.frame(time), this.setup.size);
  }

  frame(time: number): FaceFrame {
    const { rig, gain, look, sleep, live } = this.setup;
    if (this.stage.reduced) {
      const snooze = sleep ? ([snoozePose(0, false, false), snoozePose(0, true, false)] as const) : null;
      return { matrices: dogMatrices(amplify(lookAt(moodAct(this.shown), look.x, look.y), gain), this.shown, rig), popper: this.shown, snooze };
    }
    this.beats = this.beats.filter((one) => time - one.at < beatEnd(one.moves));
    if (this.leaving && time - this.changedAt >= dogMotionTiming.blend) this.leaving = null;
    const { values, popper } = this.blended(time);
    const step = live ? 1 - Math.exp(-Math.max(0, time - this.gazeAt) / dogMotionTiming.gaze) : 1;
    this.gaze = { x: this.gaze.x + (look.x - this.gaze.x) * step, y: this.gaze.y + (look.y - this.gaze.y) * step };
    this.gazeAt = time;
    const shown = amplify(lookAt(values, this.gaze.x, this.gaze.y), gain);
    const snooze = sleep && this.clock ? this.snooze(time) : null;
    return { matrices: dogMatrices(shown, this.shown, rig), popper, snooze };
  }

  private blended(time: number): { values: DogAct; popper: DogMood } {
    const target = this.clock ? liveAct(this.shown, time, this.clock.since, this.clock.startedAt, this.setup.seed, this.beats) : moodAct(this.shown);
    const leaving = this.leaving;
    if (!leaving || time - this.changedAt >= dogMotionTiming.blend) return { values: target, popper: this.shown };
    const from = leaving.frozen ?? (leaving.clock ? liveAct(leaving.mood, time, leaving.clock.since, leaving.clock.startedAt, this.setup.seed, leaving.beats) : moodAct(leaving.mood));
    return { values: mixAct(from, target, blendAmount(time, this.changedAt)), popper: pops(this.shown) ? this.shown : leaving.mood };
  }

  private snooze(time: number): readonly [SnoozeLook, SnoozeLook] {
    const cycle = dogMotionTiming.snooze;
    const phase = (at: number) => (((at % cycle) + cycle) % cycle) / cycle;
    return [snoozePose(phase(time), false, true), snoozePose(phase(time - dogMotionTiming.snoozeDelay), true, true)];
  }

  private leave(time: number) {
    const midway = this.leaving !== null && time - this.changedAt < dogMotionTiming.blend;
    this.leaving = {
      mood: this.shown,
      clock: this.clock ? { since: this.clock.since, startedAt: this.clock.startedAt } : null,
      beats: this.beats,
      frozen: midway ? this.blended(time).values : null,
    };
    this.changedAt = time;
  }
}

export class DogStage {
  readonly host: StageHost;
  reduced = false;
  private readonly actors = new Set<DogActor>();
  private readonly active = new Set<DogActor>();
  private readonly clocks = new Map<string, Clock>();
  private readonly watched = new Map<Element, DogActor>();
  private observer: IntersectionObserver | null = null;
  private handle: number | null = null;

  constructor(host: StageHost) {
    this.host = host;
  }

  hold(seed: number, mood: DogMood, time: number, entering: boolean): Clock {
    const key = `${seed}:${mood}`;
    let clock = this.clocks.get(key);
    if (!clock) {
      clock = { since: entering ? time : mountedSince(mood, time, seed), startedAt: time, holders: 0 };
      this.clocks.set(key, clock);
    }
    clock.holders += 1;
    return clock;
  }

  drop(seed: number, mood: DogMood) {
    const key = `${seed}:${mood}`;
    const clock = this.clocks.get(key);
    if (!clock) return;
    clock.holders -= 1;
    if (clock.holders <= 0) this.clocks.delete(key);
  }

  holders(seed: number, mood: DogMood): number {
    return this.clocks.get(`${seed}:${mood}`)?.holders ?? 0;
  }

  join(actor: DogActor) {
    this.actors.add(actor);
    if (typeof IntersectionObserver === "function") {
      this.observer ??= new IntersectionObserver((entries) => {
        for (const entry of entries) this.watched.get(entry.target)?.see(entry.isIntersecting);
      }, { rootMargin: "48px" });
      this.watched.set(actor.face, actor);
      this.observer.observe(actor.face);
    }
  }

  part(actor: DogActor) {
    this.actors.delete(actor);
    this.active.delete(actor);
    if (this.watched.get(actor.face) === actor) {
      this.watched.delete(actor.face);
      this.observer?.unobserve(actor.face);
    }
    if (this.active.size === 0 && this.handle !== null) {
      this.host.cancel(this.handle);
      this.handle = null;
    }
  }

  track(actor: DogActor) {
    if (this.actors.has(actor) && actor.needsTicks()) this.active.add(actor);
    else this.active.delete(actor);
    this.schedule();
  }

  setReduced(reduced: boolean) {
    if (reduced === this.reduced) return;
    this.reduced = reduced;
    const time = this.host.now();
    for (const actor of this.actors) {
      actor.draw(time);
      this.track(actor);
    }
  }

  wake() {
    const time = this.host.now();
    for (const clock of this.clocks.values()) clock.startedAt = time;
  }

  private schedule() {
    if (this.handle === null && this.active.size > 0) this.handle = this.host.request(this.run);
  }

  private readonly run = () => {
    this.handle = null;
    const time = this.host.now();
    for (const actor of this.active) {
      actor.draw(time);
      if (!actor.needsTicks()) this.active.delete(actor);
    }
    this.schedule();
  };
}

function prefersReduced(query: MediaQueryList | null): boolean {
  return document.documentElement.dataset.reducedMotion === "true" || (query?.matches ?? false);
}

let shared: DogStage | null = null;

export function dogStage(): DogStage {
  if (shared) return shared;
  const stage = new DogStage({
    now: () => performance.now(),
    request: (run) => requestAnimationFrame(run),
    cancel: (handle) => cancelAnimationFrame(handle),
  });
  const query = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  const refresh = () => stage.setReduced(prefersReduced(query));
  query?.addEventListener?.("change", refresh);
  if (typeof MutationObserver === "function") new MutationObserver(refresh).observe(document.documentElement, { attributes: true, attributeFilter: ["data-reduced-motion"] });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") stage.wake();
  });
  stage.reduced = prefersReduced(query);
  shared = stage;
  return stage;
}
