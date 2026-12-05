// @vitest-environment happy-dom
import { createElement, createRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BREEDS, DogFace, type BreedAvatarHandle, type DogFaceProps } from "./DogAvatar";
import { CALM_BLINK, faceGain, mountedSince, PLANS } from "./dog-acting";
import { dogSeed } from "./dog-motion";
import { RIGS, stillMatrices } from "./dog-rig";
import { dogStage } from "./dog-stage";

const loop = vi.hoisted(() => ({ now: 1000, next: 1, pending: new Map<number, () => void>(), sight: null as IntersectionObserverCallback | null }));

class Sight {
  constructor(callback: IntersectionObserverCallback) {
    loop.sight = callback;
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeAll(() => {
  vi.stubGlobal("IntersectionObserver", Sight);
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => {
    const id = loop.next++;
    loop.pending.set(id, run);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => loop.pending.delete(id));
  vi.spyOn(performance, "now").mockImplementation(() => loop.now);
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) flushSync(() => root.unmount());
  document.body.replaceChildren();
  delete document.documentElement.dataset.reducedMotion;
  dogStage().setReduced(false);
  loop.pending.clear();
});

function step(ms = 16) {
  loop.now += ms;
  const runs = [...loop.pending.values()];
  loop.pending.clear();
  for (const run of runs) run();
}

function face(props: Partial<DogFaceProps> = {}, ref = createRef<BreedAvatarHandle>()) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  const draw = (more: Partial<DogFaceProps> = {}) =>
    flushSync(() => root.render(createElement(DogFace, { look: BREEDS.dog, breed: "dog", color: "#009957", name: "Clover", ...props, ...more, ref })));
  draw();
  const svg = host.querySelector("svg")!;
  const part = (name: string) => svg.querySelector(`[data-part="${name}"]`)!;
  return { svg, part, draw, ref, root };
}

const numbers = (element: Element) => (element.getAttribute("transform")?.match(/-?\d*\.?\d+(?:e-?\d+)?/g) ?? []).map(Number);
const shown = (element: Element) => Number(element.getAttribute("opacity") ?? "1");

describe("a dog's face on screen", () => {
  it("is drawn in its state's pose before the first frame, with every moving part placed", () => {
    const { part, svg } = face({ mood: "think", paused: true });
    const still = stillMatrices("think", RIGS.dog, faceGain(44));
    expect(svg.hasAttribute("data-paused")).toBe(true);
    numbers(part("body")).forEach((value, index) => expect(value).toBeCloseTo(still.body[index], 2));
    numbers(part("eye-l")).forEach((value, index) => expect(value).toBeCloseTo(still.eyeLeft[index], 2));
    numbers(part("brow-r")).forEach((value, index) => expect(value).toBeCloseTo(still.browRight[index], 2));
    expect(shown(part("pop-think"))).toBe(0);
    expect(loop.pending.size).toBe(0);
  });

  it("acts on one shared frame loop however many faces are showing", () => {
    const one = face({ mood: "work" });
    face({ mood: "think", name: "Mabel" });
    expect(loop.pending.size).toBe(1);
    const before = one.part("body").getAttribute("transform");
    let moved = false;
    for (let frame = 0; frame < 300; frame += 1) {
      step();
      expect(loop.pending.size).toBe(1);
      moved ||= one.part("body").getAttribute("transform") !== before;
    }
    expect(moved).toBe(true);
  });

  it("moves in step wherever the same dog is drawn, and out of step with other dogs", () => {
    const sidebar = face({ mood: "think" });
    for (let frame = 0; frame < 44; frame += 1) step();
    const header = face({ mood: "think" });
    const other = face({ mood: "think", name: "Mabel" });
    let differs = false;
    for (let frame = 0; frame < 400; frame += 1) {
      step();
      expect(header.part("body").getAttribute("transform")).toBe(sidebar.part("body").getAttribute("transform"));
      expect(header.part("eye-l").getAttribute("transform")).toBe(sidebar.part("eye-l").getAttribute("transform"));
      differs ||= other.part("body").getAttribute("transform") !== sidebar.part("body").getAttribute("transform");
    }
    expect(differs).toBe(true);
  });

  it("eases into a new state and plays its way in: the celebration leaps, spins and throws sparkles", () => {
    const dog = face({ mood: "rest" });
    for (let frame = 0; frame < 20; frame += 1) step();
    dog.draw({ mood: "happy" });
    let sparkled = 0;
    let whirled = 0;
    for (let frame = 0; frame < 90; frame += 1) {
      step();
      sparkled = Math.max(sparkled, ...Array.from({ length: 6 }, (_, index) => shown(dog.part(`spark-${index}`))));
      whirled = Math.max(whirled, shown(dog.part("whirl")));
    }
    expect(sparkled).toBeGreaterThan(0.5);
    expect(whirled).toBeGreaterThan(0.5);
  });

  it("raises the right mark over its head when startled", () => {
    const dog = face({ mood: "rest" });
    step();
    dog.draw({ mood: "alert" });
    let bang = 0;
    let idea = 0;
    for (let frame = 0; frame < 60; frame += 1) {
      step();
      bang = Math.max(bang, shown(dog.part("pop-alert")));
      idea = Math.max(idea, shown(dog.part("pop-think")));
    }
    expect(bang).toBeGreaterThan(0.9);
    expect(idea).toBe(0);
  });

  it("appears calmly when it is already in a state: no leap and no mark as it is drawn, just its pose until its first act", () => {
    const quiet = mountedSince("alert", loop.now, dogSeed("Otis")) - loop.now + PLANS.alert.entry!.length + PLANS.alert.cycle;
    expect(quiet).toBeGreaterThan(700);
    const dog = face({ mood: "alert", name: "Otis" });
    const still = stillMatrices("alert", RIGS.dog, faceGain(44));
    for (let frame = 0; frame < 40; frame += 1) {
      step();
      expect(shown(dog.part("pop-alert"))).toBe(0);
      numbers(dog.part("body")).forEach((value, index) => expect(value).toBeCloseTo(still.body[index], 2));
    }
  });

  it("holds its pose when reduced motion is on, and stops asking for frames until it is off again", async () => {
    const dog = face({ mood: "work" });
    const still = stillMatrices("work", RIGS.dog, faceGain(44));
    const posed = () => numbers(dog.part("body")).every((value, index) => Math.abs(value - still.body[index]) < 0.01);
    for (let frame = 0; frame < 600 && posed(); frame += 1) step();
    expect(posed()).toBe(false);
    document.documentElement.dataset.reducedMotion = "true";
    await new Promise((done) => setTimeout(done, 0));
    expect(posed()).toBe(true);
    step();
    expect(loop.pending.size).toBe(0);
    delete document.documentElement.dataset.reducedMotion;
    await new Promise((done) => setTimeout(done, 0));
    expect(loop.pending.size).toBe(1);
  });

  it("rests while scrolled out of view and picks up again when it comes back", () => {
    const dog = face({ mood: "work" });
    loop.sight?.([{ target: dog.svg, isIntersecting: false } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
    step();
    expect(loop.pending.size).toBe(0);
    loop.sight?.([{ target: dog.svg, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
    expect(loop.pending.size).toBe(1);
  });

  it("spins and blinks on cue while it is acting, and ignores the cue when it is still", () => {
    const dog = face({ mood: "rest" });
    step();
    dog.ref.current!.spin(700);
    let whirled = 0;
    for (let frame = 0; frame < 45; frame += 1) {
      step();
      whirled = Math.max(whirled, shown(dog.part("whirl")));
    }
    expect(whirled).toBeGreaterThan(0.5);
    const still = face({ mood: "rest", paused: true, name: "Mabel" });
    loop.pending.clear();
    still.ref.current!.spin(700);
    still.ref.current!.blink();
    expect(loop.pending.size).toBe(0);
  });

  it("only blinks while it is awake but not acting, together with every other such face, and asks for no frames in between", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const one = face({ mood: "rest", acting: false });
      const two = face({ mood: "rest", acting: false, name: "Mabel" });
      const open = one.part("eye-l").getAttribute("transform");
      expect(loop.pending.size).toBe(0);
      expect(dogStage().holders(dogSeed("Clover"), "rest")).toBe(0);
      const wait = CALM_BLINK.every - (loop.now % CALM_BLINK.every);
      loop.now += wait;
      vi.advanceTimersByTime(wait);
      expect(loop.pending.size).toBe(1);
      step(CALM_BLINK.length / 2);
      const shut = one.part("eye-l").getAttribute("transform");
      expect(shut).not.toBe(open);
      expect(two.part("eye-l").getAttribute("transform")).toBe(shut);
      for (let frame = 0; frame < 30 && loop.pending.size > 0; frame += 1) step();
      expect(loop.pending.size).toBe(0);
      expect(one.part("eye-l").getAttribute("transform")).toBe(open);
      loop.now += 1000;
      vi.advanceTimersByTime(1000);
      expect(loop.pending.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets go of its clock and the frame loop when it goes", () => {
    const dog = face({ mood: "think" });
    expect(dogStage().holders(dogSeed("Clover"), "think")).toBe(1);
    flushSync(() => dog.root.unmount());
    roots.splice(roots.indexOf(dog.root), 1);
    expect(dogStage().holders(dogSeed("Clover"), "think")).toBe(0);
    expect(loop.pending.size).toBe(0);
  });
});
