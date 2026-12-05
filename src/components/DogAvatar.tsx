import { forwardRef, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, type CSSProperties } from "react";
import type { DogState } from "@/lib/mascot";
import { BREEDS, DOG_BREEDS, type BreedLook, type DogBreed, type Shape } from "./dog-breeds";
import { mouthGeometry, nosePath, round, tonguePath } from "./dog-geometry";
import { blink, dogMatrix, dogMood, dogSeed, spin, type DogMood } from "./dog-motion";
import { BROWED, faceGain } from "./dog-acting";
import { RIGS, rigFor, SPARKS } from "./dog-rig";
import { dogStage, DogActor, POPPERS, snoozeGlyph, type FaceSetup, type Popper } from "./dog-stage";
import "./dog-avatar.css";

export { BREEDS, DOG_BREEDS, dogMood, nosePath, type BreedLook, type DogBreed, type DogMood };
export function isDogBreed(id: string | null | undefined): id is DogBreed {
  return (DOG_BREEDS as readonly string[]).includes(id ?? "");
}

const n = round;

const SPARK_PATH = "M0 -4C0.5 -1.1 1.1 -0.5 4 0C1.1 0.5 0.5 1.1 0 4C-0.5 1.1 -1.1 0.5 -4 0C-1.1 -0.5 -0.5 -1.1 0 -4Z";
const BANG_PATH = "M-2.6 -11H2.6L1.6 3H-1.6ZM0 5.4A2.5 2.5 0 1 1 0 10.4A2.5 2.5 0 1 1 0 5.4Z";
const DROP_PATH = "M0 -4.6C1.9 -1.8 3.1 0 3.1 1.6A3.1 3.1 0 0 1 -3.1 1.6C-3.1 0 -1.9 -1.8 0 -4.6Z";
const STREAKS = ["M-1 -7H-12", "M2 0H-15", "M-1 7H-10"];
const WHIRLS = ["M46 0A46 46 0 0 1 32.5 32.5", "M-46 0A46 46 0 0 1 -32.5 -32.5"];
const BROWS: Partial<Record<DogMood, readonly [rotation: number, offset: number]>> = {
  sad: [-16, 0.6], angry: [18, 1.6], ask: [6, -0.6], alert: [6, -0.6], work: [5, 0.6], search: [0, -0.4], listen: [4, -0.8], wait: [0, 1.2],
};
const POP_ART: Record<Popper, { d: string; className: string; scale: number }> = {
  alert: { d: BANG_PATH, className: "ld-dog-bang", scale: 1 },
  think: { d: SPARK_PATH, className: "ld-dog-idea", scale: 2.6 },
};

const shapes = (list: Shape[] | undefined) =>
  list?.map((shape, index) => <path key={index} className={`ld-t-${shape.tone}`} d={shape.d} />);

const matrix = (values: readonly number[]) => `matrix(${values.map(n).join(" ")})`;

function nudge(value: number | undefined): number {
  return Math.max(-1, Math.min(1, value ?? 0));
}

export interface BreedAvatarHandle {
  blink(): void;
  spin(durationMs?: number): void;
  setExpression(index: number): void;
}

export interface DogFaceProps {
  look: BreedLook;
  breed?: string;
  color: string;
  mood?: DogMood;
  size?: number;
  title?: string | null;
  name?: string;
  gaze?: { x?: number; y?: number };
  paused?: boolean;
  sleep?: boolean;
}

export const DogFace = forwardRef<BreedAvatarHandle, DogFaceProps>(function DogFace(
  { look, breed, color, mood = "rest", size = 44, title, name, gaze, paused = false, sleep = false },
  ref,
) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const svg = useRef<SVGSVGElement>(null);
  const actor = useRef<DogActor | null>(null);
  const rig = useMemo(() => (isDogBreed(breed) && BREEDS[breed] === look ? RIGS[breed] : rigFor(look)), [breed, look]);
  const live = !paused;
  const setup: FaceSetup = {
    mood,
    rig,
    gain: faceGain(size),
    seed: dogSeed(name ?? title ?? ""),
    size,
    look: { x: nudge(gaze?.x), y: nudge(gaze?.y) },
    live,
    sleep: sleep && live,
  };
  useLayoutEffect(() => {
    if (!svg.current) return;
    if (actor.current) actor.current.update(setup);
    else actor.current = new DogActor(dogStage(), setup, svg.current);
  });
  useLayoutEffect(() => () => {
    actor.current?.dispose();
    actor.current = null;
  }, []);
  useImperativeHandle(ref, () => ({
    blink: () => actor.current?.beat([blink(0, 200)]),
    spin: (durationMs = 700) => actor.current?.beat([spin(0, Math.max(200, durationMs))]),
    setExpression: () => {},
  }), []);

  const { x, y, rx, ry, iris } = look.eyes;
  const ear = (side: "l" | "r") => (
    <g className={`ld-dog-ear ld-dog-ear--${side}`}>
      <g data-part={`ear-${side}`}>{shapes(look.ears.shapes)}</g>
    </g>
  );
  const ears = (
    <>
      {ear("l")}
      <g transform="matrix(-1 0 0 1 100 0)">{ear("r")}</g>
    </>
  );
  const arcs = mood === "sleep" || mood === "happy";
  const eyeArc = (cx: number, happy: boolean) =>
    `M${n(cx - rx * 1.05)} ${n(y + ry * (happy ? 0.35 : -0.1))}Q${n(cx)} ${n(y + ry * (happy ? -1.25 : 0.9))} ${n(cx + rx * 1.05)} ${n(y + ry * (happy ? 0.35 : -0.1))}`;
  const eye = (side: "l" | "r") => {
    const cx = side === "l" ? x : 100 - x;
    return (
      <g data-part={`eye-${side}`} className={`ld-dog-eye ld-dog-eye--${side}`}>
        {arcs ? (
          <path className="ld-s-ink" d={eyeArc(cx, mood === "happy")} fill="none" strokeWidth={mood === "happy" ? 2.8 : 2.6} strokeLinecap="round" />
        ) : (
          <>
            <ellipse className="ld-t-ink" cx={cx} cy={y} rx={rx} ry={ry} />
            {iris && <ellipse cx={cx} cy={y} rx={n(rx * 0.74)} ry={n(ry * 0.74)} fill={iris} />}
            {iris && <ellipse className="ld-t-ink" cx={cx} cy={y} rx={n(rx * 0.4)} ry={n(ry * 0.42)} />}
            <circle className="ld-dog-glint" cx={n(cx - rx * 0.3)} cy={n(y - ry * 0.36)} r={n(Math.min(rx, ry) * 0.36)} />
          </>
        )}
      </g>
    );
  };
  const brow = (side: "l" | "r") => {
    const right = side === "r";
    const cx = right ? 100 - x : x;
    const lean = BROWS[mood];
    const rotation = lean ? (right ? -lean[0] : lean[0]) : right ? -10 : 0;
    const offset = lean ? lean[1] : right ? -1.6 : 1;
    return (
      <g data-part={`brow-${side}`}>
        <path
          className={`ld-dog-brow ld-dog-brow--${side}`}
          d={`M${n(cx - rx * 1.1)} ${n(y - ry - 3.2)}Q${n(cx)} ${n(y - ry - 4.6)} ${n(cx + rx * 1.1)} ${n(y - ry - 3.2)}`}
          transform={matrix(dogMatrix({ x: 0, y: offset, rotation, sx: 1, sy: 1 }, cx, y - ry - 3.55))}
        />
      </g>
    );
  };
  const mouth = mouthGeometry(look);
  const snooze = (second: boolean) => {
    const glyph = snoozeGlyph(size, second);
    return <path data-part={second ? "z-2" : "z-1"} d={glyph.d} strokeWidth={glyph.width} opacity="0" />;
  };

  return (
    <svg
      ref={svg}
      viewBox="0 0 100 100"
      width={`${size}px`}
      height={`${size}px`}
      className="ld-dog"
      data-mood={mood}
      data-breed={breed}
      data-ears={look.ears.kind}
      data-paused={paused ? "" : undefined}
      style={{ "--dog-ink": color } as CSSProperties}
      role={title ? "img" : undefined}
      aria-label={title ?? undefined}
      aria-hidden={title ? undefined : true}
    >
      <defs>
        <clipPath id={`${uid}-head`}>
          <path d={look.head} />
        </clipPath>
        <radialGradient id={`${uid}-sheen`} cx="34%" cy="24%" r="78%">
          <stop offset="0" stopColor="#fff" stopOpacity="0.22" />
          <stop offset="0.5" stopColor="#fff" stopOpacity="0.05" />
          <stop offset="1" stopColor="#000" stopOpacity="0.08" />
        </radialGradient>
      </defs>
      <g data-part="body" className="ld-dog-body">
        {shapes(look.back)}
        {!look.ears.front && ears}
        <path className="ld-dog-head ld-t-fur" d={look.head} />
        <g clipPath={`url(#${uid}-head)`}><g data-part="surface">{shapes(look.markings)}</g></g>
        <path d={look.head} fill={`url(#${uid}-sheen)`} />
        <g clipPath={`url(#${uid}-head)`}><g data-part="face" className="ld-dog-muzzle">{shapes(look.muzzle)}</g></g>
        {shapes(look.front)}
        {look.details && (
          <g data-part="face" className="ld-dog-details" fill="none" strokeLinecap="round" strokeLinejoin="round">
            {look.details.map((line, index) => (
              <path key={index} className={`ld-s-${line.tone}`} d={line.d} strokeWidth={line.width} />
            ))}
          </g>
        )}
        {eye("l")}
        {eye("r")}
        {BROWED.includes(mood) && (
          <g className="ld-dog-brows ld-s-ink" fill="none" strokeWidth="2.2" strokeLinecap="round">
            {brow("l")}
            {brow("r")}
          </g>
        )}
        <g data-part="face" className="ld-dog-nose">
          <g data-part="jaw" opacity="0">
            <ellipse className="ld-dog-jaw" cx={50} cy={n(mouth.join + 3.6)} rx={5.6} ry={4.6} />
          </g>
          <g data-part="tongue" opacity="0">
            <path className="ld-dog-tongue" d={tonguePath(mouth.join)} />
          </g>
          <path className="ld-dog-mouth ld-s-ink" d={mouth.d} fill="none" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          <path className="ld-t-ink" d={nosePath(look.nose.y, look.nose.w, look.nose.h)} />
          <ellipse className="ld-dog-glint" cx={n(50 - look.nose.w * 0.17)} cy={n(look.nose.y - look.nose.h * 0.22)} rx={n(look.nose.w * 0.15)} ry={n(look.nose.h * 0.12)} opacity="0.7" />
        </g>
        {look.ears.front && ears}
        <g data-part="sweat" opacity="0">
          <path className="ld-dog-drop" d={DROP_PATH} />
        </g>
      </g>
      <g data-part="smear" className="ld-dog-trail" opacity="0" fill="none" strokeWidth="2.4" strokeLinecap="round">
        {STREAKS.map((d) => <path key={d} d={d} />)}
      </g>
      <g data-part="whirl" className="ld-dog-trail" opacity="0" fill="none" strokeWidth="2.6" strokeLinecap="round">
        {WHIRLS.map((d) => <path key={d} d={d} />)}
      </g>
      {POPPERS.map((popper) => (
        <g key={popper} data-part={`pop-${popper}`} opacity="0">
          <path className={POP_ART[popper].className} d={POP_ART[popper].d} transform={POP_ART[popper].scale === 1 ? undefined : `scale(${POP_ART[popper].scale})`} />
        </g>
      ))}
      {Array.from({ length: SPARKS.count }, (_, index) => (
        <g key={index} data-part={`spark-${index}`} opacity="0">
          <path className={index % 2 === 0 ? "ld-t-fur" : "ld-t-shade"} d={SPARK_PATH} />
        </g>
      ))}
      {setup.sleep && (
        <g className="ld-dog-snooze" fill="none" strokeLinecap="round" strokeLinejoin="round">
          {snooze(false)}
          {snooze(true)}
        </g>
      )}
    </svg>
  );
});

export interface BreedAvatarProps {
  breed: DogBreed;
  color: string;
  state?: DogState;
  size?: number;
  title?: string | null;
  name?: string;
  gaze?: { x?: number; y?: number };
  paused?: boolean;
}

export const BreedAvatar = forwardRef<BreedAvatarHandle, BreedAvatarProps>(function BreedAvatar(
  { breed, color, state, size = 44, title, name, gaze, paused = false },
  ref,
) {
  return (
    <DogFace ref={ref} look={BREEDS[breed] ?? BREEDS.dog} breed={breed} color={color} mood={dogMood(state)} size={size}
      title={title} name={name ?? title ?? undefined} gaze={gaze} paused={paused} sleep={state === "sleeping"} />
  );
});
