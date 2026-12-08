import { BREEDS, DOG_BREEDS, type BreedLook, type DogBreed, type EarKind } from "./dog-breeds";
import { amplify, moodAct, TURN, turned } from "./dog-acting";
import { mouthGeometry } from "./dog-geometry";
import { backOut, dogMatrix, smooth, type DogAct, type DogMatrix, type DogMood, type DogPose } from "./dog-motion";

export interface DogRig {
  ears: EarKind;
  front: boolean;
  earX: number;
  earY: number;
  eyeX: number;
  eyeY: number;
  eyeRx: number;
  eyeRy: number;
  eyeReach: number;
  browY: number;
  browSlack: number;
  riseRoom: number;
  noseY: number;
  noseReach: number;
  mouthY: number;
  mouthReach: number;
  join: number;
  turn: number;
  widths: number[];
}

export interface DogMatrices {
  body: DogMatrix;
  surface: DogMatrix;
  face: DogMatrix;
  eyeLeft: DogMatrix;
  eyeRight: DogMatrix;
  browLeft: DogMatrix;
  browRight: DogMatrix;
  left: DogMatrix;
  right: DogMatrix;
  marks: number[];
  sparks: number[];
}

export const SPHERE = { center: [50, 52], tall: 26, surface: 0.6, drift: 6, ears: 9, frontEars: 3, frontFold: 0.3, rise: 18, earRise: 6, maxPitch: 30, far: 0.16, edge: 1.2, eyeEdge: 3.5, browEdge: 2.6, gaze: [3.6, 3], narrow: 0.6, flatten: 0.5, sniff: [0.8, 0.05], browReach: 1.1, browStroke: 1.1, browGap: 1.5 } as const;

export const OUTLINE = { from: -30, step: 2, count: 32, samples: 16 } as const;

export const PIVOT = { roll: [50, 82], spin: [50, 52], squash: [50, 84] } as const;

export const MARK = { jaw: 0, tongue: 1, pop: 2, smear: 3, whirl: 4, sweat: 5, count: 6, popAt: [100, 0], smearAt: 44, sweatAt: [79, 28], sweatDrop: 12 } as const;

export const SPARKS = {
  count: 6,
  length: 650,
  stagger: 35,
  center: [50, 34] as const,
  reach: [36, 22] as const,
  angles: [-160, -118, -90, -62, -20, 200] as const,
  sizes: [0.9, 1.15, 0.75, 1.1, 0.95, 0.7] as const,
  turn: 120,
} as const;

const HIDDEN = [0, 0, 0, 0, 0, 0, 0];

const EAR_LEANS: Record<EarKind, Partial<Record<DogMood, readonly [rotation: number, y: number]>>> = {
  floppy: { listen: [14, -1], alert: [14, -1], notify: [14, -1], ask: [14, -1], search: [14, -1], run: [14, -1], retry: [14, -1], look: [14, -1], team: [9, 0], reply: [9, 0], think: [18, 0], happy: [9, 0], work: [4, 0], read: [4, 0], write: [4, 0], edit: [4, 0], use: [6, 0], sleep: [-8, 1.5], sad: [-8, 1.5], angry: [-12, 0], wait: [-4, 0] },
  upright: { listen: [3, -1.5], alert: [3, -1.5], notify: [3, -1.5], ask: [3, -1.5], search: [3, -1.5], run: [3, -1.5], retry: [3, -1.5], look: [3, -1.5], think: [-10, 0], happy: [-5, 0], team: [-5, 0], reply: [-5, 0], sleep: [-24, 2], sad: [-24, 2], angry: [-30, 1], wait: [-6, 0] },
  fold: { listen: [10, -0.5], alert: [10, -0.5], notify: [10, -0.5], ask: [10, -0.5], search: [10, -0.5], run: [10, -0.5], retry: [10, -0.5], look: [10, -0.5], team: [10, -0.5], reply: [10, -0.5], happy: [10, -0.5], sleep: [-12, 1], sad: [-12, 1], angry: [-12, 1], wait: [-4, 0] },
  puff: { listen: [6, -1], alert: [6, -1], notify: [6, -1], ask: [6, -1], search: [6, -1], run: [6, -1], retry: [6, -1], look: [6, -1], team: [6, -1], reply: [6, -1], happy: [6, -1], sleep: [-4, 2], sad: [-4, 2], wait: [-4, 0] },
};

export function earBase(kind: EarKind, mood: DogMood, right: boolean): DogPose {
  const lean = right && mood === "think" ? undefined : EAR_LEANS[kind][mood];
  return { x: 0, y: lean === undefined ? 0 : lean[1], rotation: lean === undefined ? 0 : lean[0], sx: 1, sy: 1 };
}

export function chain(outer: DogMatrix, inner: DogMatrix): DogMatrix {
  return [
    outer[0] * inner[0] + outer[2] * inner[1],
    outer[1] * inner[0] + outer[3] * inner[1],
    outer[0] * inner[2] + outer[2] * inner[3],
    outer[1] * inner[2] + outer[3] * inner[3],
    outer[0] * inner[4] + outer[2] * inner[5] + outer[4],
    outer[1] * inner[4] + outer[3] * inner[5] + outer[5],
  ];
}

export function around(offset: number, angle: number, radius: number): [shift: number, scale: number] {
  const start = Math.asin(Math.max(-0.9, Math.min(0.9, offset / radius)));
  const to = start + angle;
  return [radius * Math.sin(to) - offset, Math.max(SPHERE.far, Math.cos(to) / Math.cos(start))];
}

export function headPoints(d: string): [number, number][] {
  const tokens = d.match(/[MCZ]|-?\d*\.?\d+/g) ?? [];
  const points: [number, number][] = [];
  let index = 0, x = 0, y = 0, command = "";
  const next = () => Number(tokens[index++]);
  while (index < tokens.length) {
    if (/[MCZ]/.test(tokens[index])) command = tokens[index++];
    if (command === "M") {
      x = next();
      y = next();
      points.push([x, y]);
    } else if (command === "C") {
      const [x1, y1, x2, y2, x3, y3] = [next(), next(), next(), next(), next(), next()];
      for (let step = 1; step <= OUTLINE.samples; step += 1) {
        const t = step / OUTLINE.samples, u = 1 - t;
        points.push([u * u * u * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3, u * u * u * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3]);
      }
      x = x3;
      y = y3;
    } else index += 1;
  }
  return points;
}

export function headRoom(points: readonly [number, number][], y: number): number {
  let left = 0, right = 0;
  for (let index = 0; index < points.length; index += 1) {
    const [x1, y1] = points[index], [x2, y2] = points[(index + 1) % points.length];
    if ((y1 - y) * (y2 - y) > 0 || y1 === y2) continue;
    const x = x1 + ((x2 - x1) * (y - y1)) / (y2 - y1);
    left = Math.max(left, 50 - x);
    right = Math.max(right, x - 50);
  }
  return Math.min(left, right);
}

export function reachAt(widths: readonly number[], eyeY: number, y: number): number {
  const last = widths.length - 1;
  const at = Math.max(0, Math.min(last, (y - eyeY - OUTLINE.from) / OUTLINE.step));
  const below = Math.min(last - 1, Math.floor(at));
  return widths[below] + (widths[below + 1] - widths[below]) * (at - below);
}

export function turnLimit(eyes: Pick<BreedLook["eyes"], "x" | "rx">, reach: number): number {
  const offset = 50 - eyes.x;
  for (let degrees = TURN.most; degrees > 8; degrees -= 1) {
    const [shift, scale] = around(offset, (degrees * Math.PI) / 180, reach);
    if (offset + shift + eyes.rx * scale <= reach - SPHERE.eyeEdge) return degrees;
  }
  return 8;
}

export function rigFor(look: BreedLook): DogRig {
  const points = headPoints(look.head);
  const widths = Array.from({ length: OUTLINE.count }, (_, index) => headRoom(points, look.eyes.y + OUTLINE.from + index * OUTLINE.step));
  const reach = (y: number) => reachAt(widths, look.eyes.y, y);
  const browY = look.eyes.y - look.eyes.ry - 3.55;
  const browNeed = 50 - look.eyes.x + SPHERE.browReach * look.eyes.rx + SPHERE.browStroke + SPHERE.edge;
  const browSlack = Math.max(0, browNeed - reach(browY));
  let fit = browY;
  while (fit > look.eyes.y + OUTLINE.from && reach(fit - 0.5) >= browNeed - browSlack) fit -= 0.5;
  return {
    ears: look.ears.kind,
    front: look.ears.front === true,
    earX: look.ears.hinge[0],
    earY: look.ears.hinge[1],
    eyeX: look.eyes.x,
    eyeY: look.eyes.y,
    eyeRx: look.eyes.rx,
    eyeRy: look.eyes.ry,
    eyeReach: reach(look.eyes.y),
    browY,
    browSlack,
    riseRoom: browY - fit,
    noseY: look.nose.y,
    noseReach: reach(look.nose.y) - look.nose.w / 2 - SPHERE.edge,
    mouthY: look.mouth.y,
    mouthReach: reach(look.mouth.y) - look.mouth.w - SPHERE.edge,
    join: mouthGeometry(look).join,
    turn: turnLimit(look.eyes, reach(look.eyes.y)),
    widths,
  };
}

export const RIGS = Object.fromEntries(DOG_BREEDS.map((breed) => [breed, rigFor(BREEDS[breed])])) as Record<DogBreed, DogRig>;

function clamp(value: number, low: number, high: number): number {
  return value < low ? low : value > high ? high : value;
}

function keepIn(center: number, half: number, room: number): number {
  const most = Math.max(0, room - half);
  return clamp(center, SPHERE.center[0] - most, SPHERE.center[0] + most);
}

function browAt(rig: DogRig, x: number, y: number, half: number, floor: number): [x: number, y: number] {
  const need = Math.abs(x - SPHERE.center[0]) + half + SPHERE.edge - rig.browSlack;
  let lowered = Math.max(y, floor);
  for (let index = 0; index < rig.widths.length; index += 1) {
    if (rig.widths[index] < need) continue;
    const above = index === 0 ? need : rig.widths[index - 1];
    const part = rig.widths[index] === above ? 0 : (need - above) / (rig.widths[index] - above);
    lowered = Math.max(y, Math.min(floor, rig.eyeY + OUTLINE.from + (index === 0 ? 0 : index - 1 + part) * OUTLINE.step));
    break;
  }
  return [keepIn(x, half, reachAt(rig.widths, rig.eyeY, lowered) - SPHERE.browEdge + rig.browSlack), lowered];
}

export function sparkAt(index: number, spark: number): number[] {
  if (spark < 0) return HIDDEN;
  const progress = (spark - SPARKS.stagger * index) / SPARKS.length;
  if (progress <= 0 || progress >= 1) return HIDDEN;
  const angle = (SPARKS.angles[index] * Math.PI) / 180;
  const out = 1 - (1 - progress) ** 3;
  const reach = SPARKS.reach[0] + SPARKS.reach[1] * out;
  const size = SPARKS.sizes[index] * Math.sin(Math.PI * progress) ** 0.7;
  const matrix = dogMatrix({ x: SPARKS.center[0] + reach * Math.cos(angle), y: SPARKS.center[1] + reach * Math.sin(angle), rotation: SPARKS.turn * progress, sx: size, sy: size }, 0, 0);
  return [...matrix, progress < 0.7 ? 1 : 1 - (progress - 0.7) / 0.3];
}

function mark(list: number[], matrix: DogMatrix, opacity: number) {
  if (opacity > 0.01) list.push(...matrix, Math.min(1, opacity));
  else list.push(...HIDDEN);
}

export function dogMatrices(act: DogAct, mood: DogMood, rig: DogRig): DogMatrices {
  const yaw = (turned(act.yaw, rig.turn) * Math.PI) / 180;
  const pitch = (clamp(act.pitch, -SPHERE.maxPitch, SPHERE.maxPitch) * Math.PI) / 180;
  const [cx, cy] = SPHERE.center;
  const stretch = Math.max(0.5, act.stretch);
  const squash = dogMatrix({ x: 0, y: 0, rotation: 0, sx: act.grow / Math.sqrt(stretch), sy: act.grow * stretch }, PIVOT.squash[0], PIVOT.squash[1]);
  const spun = chain(dogMatrix({ x: 0, y: 0, rotation: act.spin, sx: 1, sy: 1 }, PIVOT.spin[0], PIVOT.spin[1]), squash);
  const body = chain(dogMatrix({ x: act.x + SPHERE.drift * Math.sin(yaw), y: -act.lift, rotation: act.roll, sx: 1, sy: 1 }, PIVOT.roll[0], PIVOT.roll[1]), spun);
  const [leftShift, leftScale] = around(rig.eyeX - cx, yaw, rig.eyeReach);
  const [rightShift, rightScale] = around(cx - rig.eyeX, yaw, rig.eyeReach);
  const [turnedUp, flat] = around(rig.eyeY - cy, -pitch, SPHERE.tall);
  const rise = Math.max(turnedUp, -rig.riseRoom);
  const noseShift = rig.noseReach * Math.sin(yaw);
  const lean = (rig.mouthReach * Math.sin(yaw) - noseShift) / (rig.mouthY - rig.noseY);
  const narrow = Math.cos(yaw) ** SPHERE.narrow;
  const tall = 1 - SPHERE.flatten * Math.abs(Math.sin(pitch)) + SPHERE.sniff[1] * act.sniff;
  const noseRise = -SPHERE.rise * Math.sin(pitch) - SPHERE.sniff[0] * act.sniff;
  const gazeX = SPHERE.gaze[0] * clamp(act.gazeX, -1.3, 1.3);
  const gazeY = -SPHERE.gaze[1] * clamp(act.gazeY, -1.3, 1.3);
  const eyeRoom = reachAt(rig.widths, rig.eyeY, rig.eyeY + rise + gazeY) - SPHERE.eyeEdge;
  const leftEye = keepIn(rig.eyeX + leftShift + gazeX, rig.eyeRx * leftScale * act.open, eyeRoom) - rig.eyeX;
  const rightEye = keepIn(100 - rig.eyeX + rightShift + gazeX, rig.eyeRx * rightScale * act.open, eyeRoom) - (100 - rig.eyeX);
  const browUp = rig.browY + rise + 0.5 * gazeY;
  const browFloor = rig.eyeY + rise + gazeY - rig.eyeRy * flat * act.open - SPHERE.browGap;
  const [leftBrowX, leftBrowY] = browAt(rig, rig.eyeX + leftEye - 0.4 * gazeX, browUp - act.browLeft, SPHERE.browReach * rig.eyeRx * leftScale + SPHERE.browStroke, browFloor);
  const [rightBrowX, rightBrowY] = browAt(rig, 100 - rig.eyeX + rightEye - 0.4 * gazeX, browUp - act.browRight, SPHERE.browReach * rig.eyeRx * rightScale + SPHERE.browStroke, browFloor);
  const lidLeft = clamp(act.lid - 0.95 * Math.max(0, -act.wink), 0.04, 1.3);
  const lidRight = clamp(act.lid - 0.95 * Math.max(0, act.wink), 0.04, 1.3);
  const earShift = (rig.front ? SPHERE.frontEars : -SPHERE.ears) * Math.sin(yaw);
  const earDrop = SPHERE.earRise * Math.sin(pitch) - act.earLift;
  const left = earBase(rig.ears, mood, false);
  const right = earBase(rig.ears, mood, true);
  const fold = rig.front ? SPHERE.frontFold : 1;
  const leftTurn = left.rotation + act.earLeft + 2.5 * act.earLift;
  const rightTurn = right.rotation + act.earRight + 2.5 * act.earLift;
  const marks: number[] = [];
  mark(marks, dogMatrix({ x: 0, y: 0, rotation: 0, sx: 1, sy: clamp(act.mouth, 0, 1.2) }, cx, rig.join), act.mouth > 0.02 ? 1 : 0);
  mark(marks, dogMatrix({ x: 0, y: 0, rotation: 0, sx: 1, sy: clamp(act.tongue, 0, 1.2) }, cx, rig.join), act.tongue > 0.02 ? 1 : 0);
  const popped = Math.max(0, act.pop);
  mark(marks, dogMatrix({ x: MARK.popAt[0] + 0.5 * act.x, y: MARK.popAt[1] - 0.7 * act.lift, rotation: 16 * (1 - Math.min(1, popped)), sx: popped, sy: popped }, 0, 0), popped);
  const side = act.smear >= 0 ? 1 : -1;
  const streak = Math.abs(act.smear);
  mark(marks, dogMatrix({ x: cx - side * MARK.smearAt + act.x, y: cy - act.lift, rotation: 0, sx: side * (0.5 + 0.5 * streak), sy: 1 }, 0, 0), streak);
  mark(marks, dogMatrix({ x: cx + act.x, y: cy - act.lift, rotation: act.spin - 40, sx: 1, sy: 1 }, 0, 0), act.whirl);
  const drop = act.sweat;
  const dropSize = drop <= 0 || drop >= 1 ? 0 : drop < 0.15 ? backOut(drop / 0.15, 1.5) : drop > 0.8 ? 1 - smooth((drop - 0.8) / 0.2) : 1;
  mark(marks, dogMatrix({ x: MARK.sweatAt[0], y: MARK.sweatAt[1] + MARK.sweatDrop * drop, rotation: 0, sx: dropSize, sy: dropSize }, 0, 0), dropSize > 0 ? 1 : 0);
  const sparks: number[] = [];
  for (let index = 0; index < SPARKS.count; index += 1) sparks.push(...sparkAt(index, act.spark));
  return {
    body,
    surface: dogMatrix({ x: SPHERE.surface * rig.eyeReach * Math.sin(yaw), y: -0.6 * SPHERE.rise * Math.sin(pitch), rotation: 0, sx: Math.cos(yaw) ** 0.3, sy: 1 }, cx, cy),
    face: [narrow, 0, lean, tall, cx + noseShift - narrow * cx - lean * rig.noseY, rig.noseY + noseRise - tall * rig.noseY],
    eyeLeft: dogMatrix({ x: leftEye, y: rise + gazeY, rotation: 0, sx: leftScale * act.open, sy: flat * act.open * lidLeft }, rig.eyeX, rig.eyeY),
    eyeRight: dogMatrix({ x: rightEye, y: rise + gazeY, rotation: 0, sx: rightScale * act.open, sy: flat * act.open * lidRight }, 100 - rig.eyeX, rig.eyeY),
    browLeft: dogMatrix({ x: leftBrowX - rig.eyeX, y: leftBrowY - rig.browY, rotation: 0, sx: leftScale, sy: 1 }, rig.eyeX, rig.browY),
    browRight: dogMatrix({ x: rightBrowX - (100 - rig.eyeX), y: rightBrowY - rig.browY, rotation: 0, sx: rightScale, sy: 1 }, 100 - rig.eyeX, rig.browY),
    left: dogMatrix({ x: left.x + earShift, y: left.y + earDrop, rotation: leftTurn < 0 ? fold * leftTurn : leftTurn, sx: 1, sy: 1 }, rig.earX, rig.earY),
    right: dogMatrix({ x: right.x - earShift, y: right.y + earDrop, rotation: rightTurn < 0 ? fold * rightTurn : rightTurn, sx: 1, sy: 1 }, rig.earX, rig.earY),
    marks,
    sparks,
  };
}

export function stillMatrices(mood: DogMood, rig: DogRig, gain = 1): DogMatrices {
  return dogMatrices(amplify(moodAct(mood), gain), mood, rig);
}
