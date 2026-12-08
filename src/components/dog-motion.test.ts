import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ACTING, actIndex, amplify, blinkLid, BROWED, faceGain, lidAt, liveAct, lookAt, mixAct, moodAct, mountedSince, PLANS, SMALL_FACE, spinsOnEntry, swapLid, sweepAt, TURN, turned } from "./dog-acting";
import { BREEDS, DOG_BREEDS } from "./dog-breeds";
import { ACT_KEYS, blendAmount, blink, CH, dogMatrix, dogMood, dogSeed, EYE_LEAD, playMoves, pose, sameMatrix, spin, type Act, type ActKey, type DogAct, type DogMood } from "./dog-motion";
import { dogMatrices, earBase, MARK, RIGS, sparkAt, SPARKS, SPHERE, stillMatrices } from "./dog-rig";
import { MOTION_FACE_MS } from "./Avatar";

const MINUTE = 60_000;
const SEED = dogSeed("Clover");
const RIG = RIGS.dog;
const MOODS = Object.keys(PLANS) as DogMood[];
const AWAKE = MOODS.filter((mood) => mood !== "sleep");
const point = (matrix: readonly number[], x: number, y: number) => [matrix[0] * x + matrix[2] * y + matrix[4], matrix[1] * x + matrix[3] * y + matrix[5]];
const at = (mood: DogMood, local: number, since = 0, seed = SEED) => liveAct(mood, local, since, 0, seed);
const sweep = (mood: DogMood, from: number, to: number, step = 10) => Array.from({ length: Math.floor((to - from) / step) }, (_, index) => at(mood, from + index * step));
const range = (acts: DogAct[], key: keyof DogAct) => [Math.min(...acts.map((each) => each[key])), Math.max(...acts.map((each) => each[key]))];
const peaks = (values: number[], over: number) => values.filter((value, index) => index > 0 && index < values.length - 1 && value > over && value >= values[index - 1] && value > values[index + 1]).length;
const BIG = { yaw: 20, roll: 12, pitch: 12, lift: 5, x: 5, grow: 0.1, stretch: 0.08, spin: 300 } as const;
type BigKey = keyof typeof BIG;
const BIG_KEYS = Object.keys(BIG) as BigKey[];

function track(plan: Act, key: ActKey): number[] {
  return Array.from({ length: Math.ceil(plan.length / 10) }, (_, index) => {
    const out = ACT_KEYS.map(() => 0);
    playMoves(plan.moves, index * 10, out);
    return out[CH[key]];
  });
}

function reach(plan: Act): Record<BigKey, number> {
  return Object.fromEntries(BIG_KEYS.map((key) => [key, Math.max(...track(plan, key).map(Math.abs)) / BIG[key]])) as Record<BigKey, number>;
}

const allActs = (mood: DogMood) => [...PLANS[mood].acts, ...(PLANS[mood].entry ? [PLANS[mood].entry] : [])];

function headOutline(d: string): [number, number][] {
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
      for (let step = 1; step <= 24; step += 1) {
        const t = step / 24, u = 1 - t;
        points.push([u * u * u * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3, u * u * u * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3]);
      }
      x = x3;
      y = y3;
    } else index += 1;
  }
  return points;
}

function halfWidth(points: [number, number][], y: number): number {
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

const WIDTH_STEP = 0.05;

function widthAt(points: [number, number][]): (y: number) => number {
  const table = Array.from({ length: Math.round(100 / WIDTH_STEP) + 1 }, (_, index) => halfWidth(points, index * WIDTH_STEP));
  return (y) => {
    const spot = Math.min(table.length - 1, Math.max(0, y / WIDTH_STEP));
    const low = Math.floor(spot);
    const high = Math.min(table.length - 1, low + 1);
    return table[low] + (table[high] - table[low]) * (spot - low);
  };
}

describe("dog state contract", () => {
  it("does not infer sleeping from idle, thinking or completed work, asks with its own face and waits on other dogs with another", () => {
    expect(dogMood(undefined)).toBe("rest");
    expect(dogMood("idle")).toBe("rest");
    expect(dogMood("thinking")).toBe("think");
    expect(dogMood("working")).toBe("work");
    expect(dogMood("writing")).toBe("write");
    expect(dogMood("searching")).toBe("search");
    expect(dogMood("curious")).toBe("ask");
    expect(dogMood("waiting")).toBe("wait");
    expect(dogMood("happy")).toBe("happy");
    expect(dogMood("sleeping")).toBe("sleep");
    expect(dogMood("drowsy")).toBe("sleep");
  });

  it("has news for the person with its own face, apart from the startle of a failure", () => {
    expect(dogMood("notifying")).toBe("notify");
    expect(dogMood("alerting")).toBe("alert");
    expect(moodAct("notify")).not.toEqual(moodAct("alert"));
    expect(moodAct("notify")).not.toEqual(moodAct("rest"));
  });

  it("acts out the step a busy dog is on, and keeps its own face whenever it is not busy", () => {
    const steps = { thinking: "think", reading: "read", page: "read", writing: "write", editing: "edit", running: "run", searching: "search", web: "look", screen: "use", computer: "use", team: "team", working: "work", retrying: "retry", replying: "reply" } as const;
    for (const [doing, mood] of Object.entries(steps)) {
      expect(dogMood("working", doing as keyof typeof steps), doing).toBe(mood);
      expect(dogMood("thinking", doing as keyof typeof steps), doing).toBe(mood);
    }
    expect(dogMood("working", null)).toBe("work");
    expect(dogMood("thinking")).toBe("think");
    expect(dogMood("idle", "reading")).toBe("rest");
    expect(dogMood("curious", "running")).toBe("ask");
    expect(dogMood("waiting", "writing")).toBe("wait");
    expect(dogMood("happy", "editing")).toBe("happy");
  });
});

describe("the dog turns its head like a ball", () => {
  it("keeps both eyes clear of the edge of its head, both brows inside it, and each brow above its eye, through every act of every state, for every breed, at life size and on a small face", () => {
    const frames = MOODS.flatMap((mood) => {
      const base = moodAct(mood);
      return allActs(mood).flatMap((each) =>
        Array.from({ length: Math.ceil(each.length / 40) }, (_, step) => {
          const values = ACT_KEYS.map((key) => base[key]);
          playMoves(each.moves, step * 40, values);
          const posed = Object.fromEntries(ACT_KEYS.map((key, index) => [key, values[index]])) as DogAct;
          return [1, SMALL_FACE.most].map((gain) => ({ mood, local: step * 40, posed, act: amplify(posed, gain), browed: BROWED.includes(mood) }));
        }).flat(),
      );
    });
    const outside: string[] = [];
    for (const breed of DOG_BREEDS) {
      const rig = RIGS[breed];
      const look = BREEDS[breed];
      const width = widthAt(headOutline(look.head));
      for (const { mood, local, posed, act, browed } of frames) {
        const shown = dogMatrices(act, mood, rig);
        for (const [side, eye, brow, x] of [["left", shown.eyeLeft, shown.browLeft, rig.eyeX], ["right", shown.eyeRight, shown.browRight, 100 - rig.eyeX]] as const) {
          const [eyeX, eyeY] = point(eye, x, rig.eyeY);
          if (Math.abs(eyeX - 50) + look.eyes.rx * eye[0] > width(eyeY) - SPHERE.eyeEdge + 0.05) outside.push(`${breed} ${mood} ${local} ms ${side} eye`);
          if (!browed) continue;
          const [browX, browY] = point(brow, x, rig.browY);
          if (Math.abs(browX - 50) + 1.1 * look.eyes.rx * brow[0] > width(browY) + rig.browSlack + 0.05) outside.push(`${breed} ${mood} ${local} ms ${side} brow`);
          if (browY > eyeY - look.eyes.ry * eye[3] / Math.max(0.04, posed.lid) - 1 && posed[side === "left" ? "browLeft" : "browRight"] >= 0) outside.push(`${breed} ${mood} ${local} ms ${side} brow on eye`);
        }
      }
    }
    expect(outside).toEqual([]);
  });

  it("turns its head without its face leaving it: the hardest turn carries the eyes about a tenth of the head across, the markings less, the whole head a little with them, front ears with the face and back ears against it", () => {
    for (const breed of DOG_BREEDS) {
      const rig = RIGS[breed];
      const look = BREEDS[breed];
      const outline = headOutline(look.head);
      const across = 2 * halfWidth(outline, rig.eyeY);
      const straight = stillMatrices("rest", rig);
      for (const side of [-1, 1]) {
        const full = dogMatrices({ ...moodAct("rest"), yaw: side * 90 }, "rest", rig);
        const eye = side * (point(full.eyeLeft, rig.eyeX, rig.eyeY)[0] - point(straight.eyeLeft, rig.eyeX, rig.eyeY)[0]);
        const markings = side * (point(full.surface, 50, 52)[0] - point(straight.surface, 50, 52)[0]);
        const head = side * (full.body[4] - straight.body[4]);
        expect(eye / across, `${breed} eye travel`).toBeGreaterThan(0.06);
        expect(eye / across, `${breed} eye travel`).toBeLessThan(0.16);
        expect(markings, `${breed} markings`).toBeGreaterThan(0);
        expect(markings, `${breed} markings`).toBeLessThan(eye);
        expect(head, `${breed} head`).toBeGreaterThan(0);
        expect(head, `${breed} head`).toBeLessThan(markings);
        expect((side > 0 ? full.eyeRight : full.eyeLeft)[0], `${breed} far eye narrows`).toBeLessThan(0.95);
        const [nose] = point(full.face, 50, rig.noseY);
        expect(Math.abs(nose - 50) + (look.nose.w / 2) * full.face[0], `${breed} nose`).toBeLessThanOrEqual(halfWidth(outline, look.nose.y));
        const [mouth] = point(full.face, 50, rig.mouthY);
        expect(Math.abs(mouth - 50) + look.mouth.w * full.face[0], `${breed} mouth`).toBeLessThanOrEqual(halfWidth(outline, look.mouth.y));
      }
    }
    const turnedRest = dogMatrices({ ...moodAct("rest"), yaw: 40 }, "rest", RIG);
    const straight = stillMatrices("rest", RIG);
    expect(point(turnedRest.left, RIG.earX, RIG.earY)[0]).toBeGreaterThan(point(straight.left, RIG.earX, RIG.earY)[0]);
    const shepherd = RIGS.shepherd;
    expect(point(dogMatrices({ ...moodAct("rest"), yaw: 40 }, "rest", shepherd).left, shepherd.earX, shepherd.earY)[0]).toBeLessThan(point(stillMatrices("rest", shepherd).left, shepherd.earX, shepherd.earY)[0]);
    expect(DOG_BREEDS.filter((breed) => RIGS[breed].front)).toEqual(["dog", "beagle", "pug", "poodle"]);
  });

  it("eases every turn into a soft limit, so a hard turn reads as a glance and a slight one is left as it is", () => {
    expect(turned(4)).toBeCloseTo(4, 0);
    expect(turned(90)).toBeLessThanOrEqual(TURN.most);
    expect(turned(90)).toBeGreaterThan(turned(30));
    expect(turned(30)).toBeGreaterThan(turned(20));
    expect(turned(-30)).toBe(-turned(30));
  });

  it("looks with its eyes first and lets the head follow 90 ms later", () => {
    const look = pose(0, 1000, { yaw: 30 });
    const early = ACT_KEYS.map(() => 0);
    playMoves([look], 40, early);
    expect(early[CH.gazeX] / EYE_LEAD.yaw).toBeGreaterThan(early[CH.yaw] * 1.5);
    const late = ACT_KEYS.map(() => 0);
    playMoves([look], 1000 - EYE_LEAD.ms + 10, late);
    expect(late[CH.yaw]).toBeGreaterThan(0);
    expect(late[CH.gazeX]).toBe(0);
  });

  it("turns its head and eyes toward the pointer: right and down when the pointer is right of and below the face", () => {
    const rest = moodAct("rest");
    const looking = lookAt(rest, 1, 1);
    expect(looking.yaw).toBeGreaterThan(rest.yaw + 10);
    expect(looking.pitch).toBeLessThan(rest.pitch - 6);
    expect(looking.gazeX).toBeGreaterThan(rest.gazeX);
    expect(looking.gazeY).toBeLessThan(rest.gazeY);
    expect(lookAt(rest, 0, 0)).toBe(rest);
  });
});

describe("the dog blinks like something alive", () => {
  it("closes for a fifth of a second, at uneven moments, sometimes twice in a row", () => {
    expect(lidAt(0)).toBe(1);
    expect(lidAt(ACTING.blink.close + 10)).toBeCloseTo(0.08);
    expect(lidAt(ACTING.blink.close + ACTING.blink.shut + ACTING.blink.open)).toBe(1);
    const closings: number[] = [];
    let shut = 0;
    let longest = 0;
    for (let time = 0, open = true; time < 10 * MINUTE; time += 10) {
      const lid = blinkLid(time, SEED, false);
      if (open && lid < 0.5) closings.push(time);
      shut = lid < 0.5 ? shut + 10 : 0;
      longest = Math.max(longest, shut);
      open = lid >= 0.5;
    }
    const gaps = closings.slice(1).map((time, index) => time - closings[index]);
    expect(closings.length).toBeGreaterThan(120);
    expect(gaps.filter((gap) => gap < 400).length).toBeGreaterThan(5);
    expect(Math.max(...gaps.filter((gap) => gap >= 400))).toBeGreaterThan(Math.min(...gaps.filter((gap) => gap >= 400)) * 3);
    expect(longest).toBeLessThanOrEqual(150);
  });

  it("blinks slowly while it thinks or waits", () => {
    let slow = 0;
    for (let time = 0; time < MINUTE; time += 10) if (blinkLid(time, SEED, true) < 0.5) slow += 10;
    let quick = 0;
    for (let time = 0; time < MINUTE; time += 10) if (blinkLid(time, SEED, false) < 0.5) quick += 10;
    expect(slow).toBeGreaterThan(quick * 1.4);
  });

  it("changes expression behind a quick blink, and winks one eye at a time", () => {
    expect(swapLid(0)).toBe(1);
    expect(swapLid(ACTING.swap.peak)).toBeCloseTo(0.15);
    expect(swapLid(ACTING.swap.length)).toBe(1);
    expect(at("work", 70, 0).lid).toBeLessThan(0.2);
    const wink = dogMatrices({ ...moodAct("rest"), wink: 1 }, "rest", RIG);
    expect(wink.eyeRight[3]).toBeLessThan(0.1);
    expect(wink.eyeLeft[3]).toBeGreaterThan(0.9);
  });
});

describe("each state acts out several different things", () => {
  it("acts out each state as one story, its acts in the same order every time and for every dog, and keeps that order when it thins out", () => {
    for (const mood of MOODS) {
      const count = PLANS[mood].acts.length;
      expect(count, mood).toBeGreaterThanOrEqual(4);
      expect(count, mood).toBeLessThanOrEqual(6);
      const order = Array.from({ length: count }, (_, index) => index);
      expect(Array.from({ length: 2 * count }, (_, cycle) => actIndex(count, cycle)), mood).toEqual([...order, ...order]);
      expect(Array.from({ length: count }, (_, turn) => actIndex(count, turn * 2, 2)), mood).toEqual(order);
      expect(Array.from({ length: count }, (_, turn) => actIndex(count, turn * 4, 4)), mood).toEqual(order);
    }
    for (const mood of ["read", "edit", "think"] as const) {
      for (let time = 0; time < 30_000; time += 170) {
        const one = at(mood, time, 0, 7), other = at(mood, time, 0, 9000);
        expect([one.yaw, one.pitch, one.roll, one.lift], `${mood} ${time}`).toEqual([other.yaw, other.pitch, other.roll, other.lift]);
      }
    }
  });

  it("moves big enough to read on a small face in every awake act: a 20° turn, a 12° tilt or nod, a lift or step of 5, a tenth bigger, an 8% squash or a spin", () => {
    for (const mood of AWAKE) {
      for (const [index, each] of allActs(mood).entries()) expect(Math.max(...Object.values(reach(each))), `${mood} act ${index}`).toBeGreaterThanOrEqual(1);
    }
  });

  it("mixes at least three kinds of move in each state", () => {
    for (const mood of MOODS) {
      const kinds = PLANS[mood].acts.map((each) => {
        const most = reach(each);
        return BIG_KEYS.reduce((best, key) => (most[key] > most[best] ? key : best), "yaw");
      });
      expect(new Set(kinds).size, mood).toBeGreaterThanOrEqual(3);
    }
  });

  it("sleeps gently: slow breaths and a nod now and then, never a hop or a spin", () => {
    expect(PLANS.sleep.acts[0].length).toBeGreaterThanOrEqual(3500);
    expect(PLANS.sleep.acts.some((each) => reach(each).pitch >= 1)).toBe(true);
    for (const each of PLANS.sleep.acts) {
      expect(reach(each).lift).toBeLessThan(1.5);
      expect(reach(each).spin).toBe(0);
    }
  });

  it("thinks with its eyes up and to one side, then swings its head across to the other", () => {
    expect(moodAct("think").pitch).toBeGreaterThan(8);
    expect(moodAct("think").gazeY).toBeGreaterThan(0.4);
    const swing = sweep("think", 0, 2600);
    expect(range(swing, "yaw")[0]).toBeLessThan(-10);
    expect(range(swing, "yaw")[1]).toBeGreaterThan(25);
    expect(range(swing, "roll")[1]).toBeGreaterThan(8);
  });

  it("works with its head down, reading across lines with quick returns, then nodding in bursts", () => {
    expect(moodAct("work").pitch).toBeLessThan(-10);
    const reading = sweep("work", 0, 2600);
    const [left, right] = range(reading, "yaw");
    expect(left).toBeLessThan(-20);
    expect(right).toBeGreaterThan(20);
    expect(peaks(reading.map((each) => each.yaw), 15)).toBe(2);
    expect(peaks(track(PLANS.work.acts[1], "pitch"), 5)).toBeGreaterThanOrEqual(4);
  });

  it("ponders without an idea mark: it never pops a symbol over its head while it thinks", () => {
    for (const each of PLANS.think.acts) expect(Math.max(...track(each, "pop"))).toBe(0);
  });

  it("reads line by line: head down, sweeping slowly across each line and back for the next with the eyes leading, turning a page now and then", () => {
    expect(moodAct("read").pitch).toBeLessThan(-10);
    const first = PLANS.read.acts[0];
    const yaw = track(first, "yaw");
    expect(Math.min(...yaw)).toBeLessThan(-20);
    expect(Math.max(...yaw)).toBeGreaterThan(20);
    expect(peaks(yaw, 15)).toBe(2);
    const steps = yaw.slice(1).map((value, index) => value - yaw[index]);
    expect(-Math.min(...steps)).toBeGreaterThan(1.4 * Math.max(...steps));
    const back = steps.indexOf(Math.min(...steps));
    const gaze = track(first, "gazeX");
    expect(Math.min(...gaze.slice(back - 20, back + 1))).toBeLessThan(-0.4);
    expect(PLANS.read.acts.some((each) => Math.min(...track(each, "pitch")) < -12)).toBe(true);
  });

  it("returns to the next line without the speed lines a quick turn draws, so a reading face stays calm", () => {
    const { smear, sample } = ACTING;
    const first = PLANS.read.acts[0];
    for (let at = 0; at <= first.length; at += 4) {
      const now = ACT_KEYS.map(() => 0);
      const before = ACT_KEYS.map(() => 0);
      playMoves(first.moves, at, now);
      playMoves(first.moves, at - sample, before);
      expect(Math.abs(sweepAt(now, before)), `at ${at} ms`).toBeLessThan(smear.from);
    }
  });

  it("writes with its tongue out, typing in quick little bobs as its head moves along the line", () => {
    expect(moodAct("write").tongue).toBeGreaterThan(0.3);
    const first = PLANS.write.acts[0];
    expect(peaks(track(first, "pitch"), 2)).toBeGreaterThanOrEqual(6);
    const yaw = track(first, "yaw");
    expect(Math.max(...yaw) - Math.min(...yaw)).toBeGreaterThan(40);
  });

  it("makes a change by stopping at the spot and nodding it in, then moving across to the next", () => {
    const first = PLANS.edit.acts[0];
    const yaw = track(first, "yaw"), pitch = track(first, "pitch");
    const nods = pitch.flatMap((value, index) => (index > 0 && index < pitch.length - 1 && value < -10 && value <= pitch[index - 1] && value < pitch[index + 1] ? [index] : []));
    expect(nods).toHaveLength(2);
    for (const index of nods) expect(Math.abs(yaw[index] - yaw[index - 10])).toBeLessThan(2);
    expect(Math.sign(yaw[nods[0]])).not.toBe(Math.sign(yaw[nods[1]]));
  });

  it("tries things out wide-eyed with its ears up, its eyes running down the output again and again", () => {
    expect(moodAct("run").open).toBeGreaterThan(1.1);
    expect(moodAct("run").earLeft).toBeGreaterThan(0);
    expect(moodAct("run").earLift).toBeGreaterThan(0);
    expect(peaks(track(PLANS.run.acts[0], "pitch").map((value) => -value), 10)).toBe(3);
  });

  it("shakes itself off before it tries again, then tries it out the same way", () => {
    expect(peaks(track(PLANS.retry.entry!, "roll"), 5)).toBeGreaterThanOrEqual(3);
    expect(PLANS.retry.acts).toBe(PLANS.run.acts);
    expect(moodAct("retry")).toEqual(moodAct("run"));
  });

  it("searches with its nose down, sniffing as it sweeps one way and then the other, and perks up when it catches something", () => {
    expect(moodAct("search").pitch).toBeLessThan(-10);
    const [left, right, caught] = PLANS.search.acts;
    expect(Math.min(...track(left, "yaw"))).toBeLessThan(-25);
    expect(Math.max(...track(right, "yaw"))).toBeGreaterThan(25);
    for (const each of [left, right]) expect(peaks(track(each, "sniff"), 0.5)).toBeGreaterThanOrEqual(5);
    expect(Math.max(...track(caught, "pitch"))).toBeGreaterThan(12);
  });

  it("looks things up head high, squinting into the distance and panning all the way across", () => {
    expect(moodAct("look").pitch).toBeGreaterThan(0);
    expect(moodAct("look").lid).toBeLessThan(0.9);
    const yaw = track(PLANS.look.acts[0], "yaw");
    expect(Math.min(...yaw)).toBeLessThan(-25);
    expect(Math.max(...yaw)).toBeGreaterThan(25);
  });

  it("uses its computer by looking from spot to spot and nodding a click at each", () => {
    const first = PLANS.use.acts[0];
    expect(peaks(track(first, "pitch").map((value) => -value), 6)).toBe(3);
    const yaw = track(first, "yaw");
    expect(Math.min(...yaw)).toBeLessThan(-20);
    expect(Math.max(...yaw)).toBeGreaterThan(20);
  });

  it("checks in with the others by turning to one side to talk, then to the other to listen", () => {
    const [talk, listen] = PLANS.team.acts;
    expect(Math.min(...track(talk, "yaw"))).toBeLessThan(-20);
    expect(peaks(track(talk, "mouth"), 0.2)).toBeGreaterThanOrEqual(4);
    expect(Math.max(...track(listen, "yaw"))).toBeGreaterThan(20);
  });

  it("writes back facing the person: perks up when the answer comes, mouths the words as it types in little bobs, and looks up at them now and then", () => {
    const base = moodAct("reply");
    expect(Math.abs(base.yaw)).toBeLessThan(4);
    expect(base.pitch).toBeLessThan(0);
    expect(base.pitch).toBeGreaterThan(moodAct("write").pitch);
    expect(base.mouth).toBeGreaterThan(0.05);
    expect(base.tongue).toBe(0);
    expect(base.lid).toBeLessThan(0.85);
    expect(base.roll).toBeGreaterThan(4);
    expect(BROWED).not.toContain("reply");
    expect(BROWED).toContain("run");
    const entry = PLANS.reply.entry!;
    expect(Math.max(...track(entry, "lift"))).toBeGreaterThan(5);
    expect(Math.max(...track(entry, "open"))).toBeGreaterThan(0.1);
    const typing = PLANS.reply.acts[0];
    expect(peaks(track(typing, "pitch"), 2)).toBeGreaterThanOrEqual(6);
    expect(peaks(track(typing, "mouth"), 0.08)).toBeGreaterThanOrEqual(3);
    expect(Math.max(...track(typing, "pitch"))).toBeGreaterThan(12);
    expect(Math.max(...track(typing, "gazeY"))).toBeGreaterThan(0.5);
  });

  it("asks for the person by tilting its head all the way to each side", () => {
    const tilt = sweep("ask", 0, 1900);
    expect(range(tilt, "roll")[0]).toBeLessThan(-12);
    expect(range(tilt, "roll")[1]).toBeGreaterThan(12);
    expect(moodAct("ask").open).toBeGreaterThan(1.1);
  });

  it("waits on other dogs looking aside with heavy eyes, and glances back now and then", () => {
    expect(moodAct("wait").yaw).toBeLessThan(-10);
    expect(moodAct("wait").lid).toBeLessThan(0.7);
    expect(PLANS.wait.acts.some((each) => Math.max(...track(each, "yaw")) > 30)).toBe(true);
  });

  it("rests between acts, so a busy face is still part of the time and is not redrawn then", () => {
    for (const mood of ["work", "think", "wait"] as const) {
      const frames = Array.from({ length: 3000 }, (_, index) => dogMatrices(at(mood, index * 10), mood, RIG));
      const still = frames.slice(1).filter((frame, index) => sameMatrix(frames[index].body, frame.body) && sameMatrix(frames[index].face, frame.face) && sameMatrix(frames[index].left, frame.left));
      expect(still.length, mood).toBeGreaterThan(frames.length * 0.25);
    }
  });

  it("thins its acts out after a minute, and again after five", () => {
    const { cycle } = PLANS.work;
    const rest = moodAct("work");
    const playing = (turn: number) => Array.from({ length: cycle / 50 }, (_, index) => at("work", turn * cycle + index * 50)).some((each) => each.yaw !== rest.yaw || each.pitch !== rest.pitch || each.lift !== rest.lift);
    const share = (from: number, to: number) => {
      const turns = Array.from({ length: Math.floor((to - from) / cycle) }, (_, index) => Math.ceil(from / cycle) + index);
      return turns.filter(playing).length / turns.length;
    };
    expect(share(0, MINUTE - cycle)).toBe(1);
    expect(share(MINUTE + cycle, 5 * MINUTE - cycle)).toBeCloseTo(0.5, 1);
    expect(share(5 * MINUTE + cycle, 12 * MINUTE)).toBeCloseTo(0.25, 1);
  });

  it("never switches an act off halfway through when it starts thinning out", () => {
    const { cycle, acts } = PLANS.work;
    const since = MINUTE - 500 - 16 * cycle;
    const start = since + 16 * cycle;
    const chosen = acts[actIndex(acts.length, 16)];
    for (let local = 500; local < chosen.length; local += 20) {
      const out = ACT_KEYS.map(() => 0);
      playMoves(chosen.moves, local, out);
      expect(at("work", start + local, since).pitch).toBeCloseTo(moodAct("work").pitch + out[CH.pitch], 9);
    }
    expect(at("work", start + cycle + 300, since).pitch).toBe(moodAct("work").pitch);
  });
});

describe("a face that is already in a state when it appears", () => {
  it("starts calmly in that state's pose, with no leap, no squash and no blink, and begins its first act within the cycle", () => {
    for (const mood of MOODS) {
      for (const seed of [0, SEED, 9972]) {
        const since = mountedSince(mood, 50_000, seed);
        const first = liveAct(mood, 50_000, since, 50_000, seed);
        const base = moodAct(mood);
        for (const key of ["lift", "stretch", "yaw", "roll", "spin", "pop"] as const) expect(first[key], `${mood} ${seed} ${key}`).toBeCloseTo(base[key], 6);
        expect(first.spark, `${mood} ${seed}`).toBe(-1);
        const moving = Array.from({ length: PLANS[mood].cycle / 20 }, (_, index) => liveAct(mood, 50_000 + index * 20, since, 50_000, seed)).some((each) => ACT_KEYS.some((key) => key !== "lid" && Math.abs(each[key] - base[key]) > 0.05));
        expect(moving, `${mood} ${seed}`).toBe(true);
      }
    }
  });

  it("gives dogs that appear together different starting beats", () => {
    const starts = ["Clover", "Juniper", "Mabel", "Otis", "Pepper"].map((name) => mountedSince("rest", 10_000, dogSeed(name)));
    expect(new Set(starts.map(Math.round)).size).toBe(starts.length);
  });
});

describe("finishing and startling play once", () => {
  it("celebrates finished work before the motion lets go of the face: a crouch, a leap with a full spin, sparkles at the top, a squash on landing", () => {
    const entry = PLANS.happy.entry!;
    const crouch = at("happy", 120);
    expect(crouch.lift).toBeLessThan(0);
    expect(crouch.stretch).toBeLessThan(0.95);
    const leap = sweep("happy", 0, entry.length);
    expect(range(leap, "lift")[1]).toBeGreaterThan(15);
    expect(range(leap, "spin")[1]).toBeGreaterThanOrEqual(360);
    expect(leap.some((each) => each.spark >= 0)).toBe(true);
    expect(leap.filter((_, index) => index * 10 > 850 && index * 10 < 1050).some((each) => each.stretch < 0.9)).toBe(true);
    const settled = dogMatrices(at("happy", MOTION_FACE_MS), "happy", RIG);
    expect(Math.max(...Array.from({ length: SPARKS.count }, (_, index) => settled.sparks[index * 7 + 6]))).toBe(0);
    expect(Math.abs(at("happy", MOTION_FACE_MS).lift)).toBeLessThan(0.5);
    expect(sweep("happy", entry.length, entry.length + 6000).every((each) => Math.abs(each.spin) < 1)).toBe(true);
  });

  it("throws six sparkles outward from the top of the leap, and only when it finishes", () => {
    expect(sparkAt(0, -1)[6]).toBe(0);
    const early = sparkAt(0, 100);
    const late = sparkAt(0, 450);
    expect(early[6]).toBe(1);
    expect(Math.hypot(late[4] - SPARKS.center[0], late[5] - SPARKS.center[1])).toBeGreaterThan(Math.hypot(early[4] - SPARKS.center[0], early[5] - SPARKS.center[1]));
    const gone = SPARKS.stagger * (SPARKS.count - 1) + SPARKS.length;
    for (let index = 0; index < SPARKS.count; index += 1) expect(sparkAt(index, gone)[6]).toBe(0);
    for (const mood of MOODS.filter((each) => each !== "happy")) for (const each of allActs(mood)) expect(Math.max(...track(each, "spark")), mood).toBe(0);
    expect(at("rest", 2000).spark).toBe(-1);
    expect(dogMatrices(at("happy", 700), "happy", RIG).sparks.length).toBe(SPARKS.count * 7);
  });

  it("startles when something needs it: a crouch, a jump with wide eyes and a mark over its head, then a shiver", () => {
    const entry = PLANS.alert.entry!;
    const jump = sweep("alert", 0, entry.length);
    expect(at("alert", 80).lift).toBeLessThan(0);
    expect(range(jump, "lift")[1]).toBeGreaterThan(12);
    expect(range(jump, "open")[1]).toBeGreaterThan(1.3);
    expect(range(jump, "pop")[1]).toBeGreaterThan(0.9);
    expect(range(sweep("alert", 760, 1200), "x").map(Math.abs).every((value) => value > 0.3)).toBe(true);
  });

  it("knows which states spin on their way in, so a celebration spins once", () => {
    expect(MOODS.filter(spinsOnEntry)).toEqual(["happy"]);
  });
});

describe("one-off beats on top of the act", () => {
  it("spins a full turn and blinks shut when asked, then hands back to the act", () => {
    const beats = [{ at: 1000, moves: [spin(0, 700)] }];
    const turns = Array.from({ length: 70 }, (_, index) => liveAct("rest", 1000 + index * 10, -100_000, 0, SEED, beats).spin);
    expect(Math.max(...turns)).toBeGreaterThanOrEqual(360);
    expect(Math.max(...Array.from({ length: 70 }, (_, index) => liveAct("rest", 1000 + index * 10, -100_000, 0, SEED, beats).whirl))).toBeGreaterThan(0.8);
    expect(liveAct("rest", 1800, -100_000, 0, SEED, beats).spin).toBe(liveAct("rest", 1800, -100_000, 0, SEED).spin);
    const shut = liveAct("work", 2100, -100_000, 0, SEED, [{ at: 2000, moves: [blink(0, 200)] }]);
    expect(shut.lid).toBeLessThan(0.1);
  });
});

describe("speed lines", () => {
  it("streaks behind a fast turn and whirls around a spin, never on a slow look", () => {
    const reading = sweep("work", 0, 2600);
    expect(Math.max(...reading.map((each) => Math.abs(each.smear)))).toBeGreaterThan(0.5);
    expect(sweep("think", 2700, 4200).every((each) => each.smear === 0)).toBe(true);
    expect(Math.max(...sweep("happy", 0, 1500).map((each) => each.whirl))).toBeGreaterThan(0.8);
    expect(sweep("work", 0, 6000).every((each) => each.whirl === 0)).toBe(true);
  });
});

describe("moving between states", () => {
  it("eases into the next state in 420 ms with a small overshoot", () => {
    expect(blendAmount(1_000, 1_000)).toBe(0);
    expect(blendAmount(1_210, 1_000)).toBeGreaterThan(0.8);
    expect(Math.max(...Array.from({ length: 42 }, (_, index) => blendAmount(1_000 + index * 10, 1_000)))).toBeGreaterThan(1.02);
    expect(blendAmount(1_420, 1_000)).toBe(1);
    const from = moodAct("think");
    const to = moodAct("work");
    expect(mixAct(from, to, 0).roll).toBe(from.roll);
    expect(mixAct(from, to, 1).roll).toBe(to.roll);
    expect(mixAct(from, to, 0.5).roll).toBeCloseTo((from.roll + to.roll) / 2);
  });

  it("turns the short way back when a state changes mid-spin, and lets sparkles finish", () => {
    const spinning = { ...moodAct("happy"), spin: 350, spark: 300 };
    const mixed = mixAct(spinning, moodAct("rest"), 0.5);
    expect(mixed.spin).toBeCloseTo(-5);
    expect(mixed.spark).toBe(300);
  });

  it("pops a little when the state changes: a squash, then a stretch", () => {
    expect(at("work", 90).stretch).toBeLessThan(moodAct("work").stretch - 0.03);
    expect(at("work", 280).stretch).toBeGreaterThan(moodAct("work").stretch);
  });

  it("gives each dog its own beat, the same on every screen", () => {
    expect(dogSeed("Juniper")).toBe(dogSeed("Juniper"));
    expect(dogSeed("Juniper")).not.toBe(dogSeed("Mabel"));
    expect(dogSeed("Juniper")).toBeGreaterThanOrEqual(0);
    expect(dogSeed("Juniper")).toBeLessThan(10_000);
    expect(at("think", 5_000, 0, 41)).toEqual(at("think", 5_000, 0, 41));
  });

  it("only counts a pose as changed when it moves by more than a hair", () => {
    const body = stillMatrices("work", RIG).body;
    expect(sameMatrix(body, [...body])).toBe(true);
    expect(sameMatrix(null, body)).toBe(false);
    expect(sameMatrix(body, body.map((value, index) => (index === 5 ? value + 0.01 : value)))).toBe(false);
  });

  it("squashes from the chin, spins around the middle of the head and tilts from the neck", () => {
    const matrix = dogMatrix({ x: 0, y: -2.2, sx: 0.99, sy: 1.01, rotation: 0 }, 50, 84);
    expect(point(matrix, 50, 84)[0]).toBeCloseTo(50);
    expect(point(matrix, 50, 84)[1]).toBeCloseTo(81.8);
    const squashed = dogMatrices({ ...moodAct("rest"), stretch: 0.8 }, "rest", RIG).body;
    expect(point(squashed, 50, 84)).toEqual([expect.closeTo(50, 6), expect.closeTo(84, 6)]);
    const spun = dogMatrices({ ...moodAct("rest"), spin: 180 }, "rest", RIG).body;
    expect(point(spun, 50, 52)).toEqual([expect.closeTo(50, 6), expect.closeTo(52, 6)]);
    const tilted = dogMatrices({ ...moodAct("rest"), roll: 20 }, "rest", RIG).body;
    expect(point(tilted, 50, 82)).toEqual([expect.closeTo(50, 6), expect.closeTo(82, 6)]);
  });
});

describe("the mouth, tongue and marks", () => {
  it("opens the mouth and slides the tongue out from where the mouth meets, and hides both when shut", () => {
    const shut = dogMatrices(moodAct("rest"), "rest", RIG).marks;
    expect(shut[MARK.jaw * 7 + 6]).toBe(0);
    expect(shut[MARK.tongue * 7 + 6]).toBe(0);
    const open = dogMatrices({ ...moodAct("rest"), mouth: 1, tongue: 0.5 }, "rest", RIG).marks;
    expect(open[MARK.jaw * 7 + 6]).toBe(1);
    expect(open[MARK.jaw * 7 + 3]).toBeCloseTo(1);
    expect(open[MARK.tongue * 7 + 3]).toBeCloseTo(0.5);
    expect(open[MARK.tongue * 7 + 5]).toBeCloseTo(RIG.join * 0.5);
    expect(moodAct("happy").tongue).toBe(1);
  });

  it("shows a sweat drop only while it slides, and the mark over its head only while it pops", () => {
    const marks = (change: Partial<DogAct>) => dogMatrices({ ...moodAct("work"), ...change }, "work", RIG).marks;
    expect(marks({})[MARK.sweat * 7 + 6]).toBe(0);
    expect(marks({ sweat: 0.5 })[MARK.sweat * 7 + 6]).toBe(1);
    expect(marks({ pop: 0 })[MARK.pop * 7 + 6]).toBe(0);
    expect(marks({ pop: 1 })[MARK.pop * 7 + 6]).toBe(1);
  });
});

describe("reduced motion keeps each state's face", () => {
  it("holds a still pose that still says what the dog is doing", () => {
    const think = stillMatrices("think", RIG);
    expect(point(think.eyeLeft, RIG.eyeX, RIG.eyeY)[1]).toBeLessThan(RIG.eyeY - 2);
    const listen = stillMatrices("listen", RIG).body;
    expect((Math.atan2(listen[1], listen[0]) * 180) / Math.PI).toBeCloseTo(-12);
    expect(point(stillMatrices("sleep", RIG).body, 50, 30)[1]).toBeGreaterThan(30);
    expect(stillMatrices("work", RIG).eyeLeft[3]).toBeLessThan(0.85);
    expect(point(stillMatrices("wait", RIG).eyeLeft, RIG.eyeX, RIG.eyeY)[0]).toBeLessThan(RIG.eyeX - 4);
    expect(earBase("floppy", "work", false).rotation).toBe(4);
    expect(earBase("floppy", "think", false).rotation).toBe(18);
    expect(earBase("upright", "sleep", true)).toMatchObject({ rotation: -24, y: 2 });
  });
});

describe("a small face", () => {
  it("turns and tilts a little more so its moves still read, 1.3 times on the 20 px work line and life size from 56 up", () => {
    expect(SMALL_FACE).toEqual({ full: 56, most: 1.3 });
    expect([faceGain(20), faceGain(35), faceGain(56), faceGain(80), faceGain(0), faceGain(Number.NaN)]).toEqual([1.3, 1.3, 1, 1, 1, 1]);
    expect(faceGain(48)).toBeCloseTo(56 / 48, 9);
    const think = moodAct("think");
    const big = amplify(think, 1.3);
    expect(big.yaw).toBeCloseTo(think.yaw * 1.3, 9);
    expect(big.roll).toBeCloseTo(think.roll * 1.3, 9);
    expect([big.lift, big.stretch, big.open, big.lid, big.spin, big.spark]).toEqual([think.lift, think.stretch, think.open, think.lid, think.spin, think.spark]);
    expect(amplify(think, 1)).toBe(think);
  });

  it("draws past its box, so a hop, a spin or a mark never gets cut off by the face itself", () => {
    expect(readFileSync(new URL("./dog-avatar.css", import.meta.url), "utf8")).toMatch(/\.ld-dog \{\n  overflow: visible;/);
    for (const mood of MOODS) {
      for (const local of [200, 500, 800, 1100]) {
        const body = dogMatrices(at(mood, local), mood, RIG).body;
        for (const [x, y] of [[18, 19], [82, 19], [18, 85], [82, 85]]) {
          const [left, top] = point(body, x, y);
          expect(Math.min(left, top), `${mood} ${local}`).toBeGreaterThan(-28);
          expect(Math.max(left, top), `${mood} ${local}`).toBeLessThan(128);
        }
      }
    }
  });
});
