import { useCallback, useEffect, useRef, useState } from "react";
import type { HomeSpaceAnswer, HomeSpaceArea, HomeSpaceCleanAnswer, HomeSpaceFrame, HomeSpaceLevel, HomeSpaceState } from "../../shared/home-space";
import { isHomeSpaceLevel } from "../../shared/home-space";
import { api } from "@/lib/api";
import { activeLocale } from "@/lib/i18n";
import { listenLiveFrames } from "@/lib/live-events";

export const HOME_SPACE_PATH = "/api/storage/space";
export const HOME_SPACE_CLEAN_PATH = "/api/storage/clean";
export const HOME_SPACE_CLEAN_WAIT_MS = 60_000;
export const AREAS_SHOWN = 3;

export interface HomeSpaceView {
  at: number;
  level: HomeSpaceLevel | null;
  space: HomeSpaceState | null;
  cleaning: boolean;
}

export const NO_HOME_SPACE: HomeSpaceView = { at: Number.NEGATIVE_INFINITY, level: null, space: null, cleaning: false };

export function fetchHomeSpace(): Promise<HomeSpaceAnswer> {
  return api<HomeSpaceAnswer>(HOME_SPACE_PATH, { rideWake: false });
}

export function cleanHomeSpace(): Promise<HomeSpaceCleanAnswer> {
  return api<HomeSpaceCleanAnswer>(HOME_SPACE_CLEAN_PATH, { method: "POST", body: "{}", timeoutMs: HOME_SPACE_CLEAN_WAIT_MS });
}

export function viewFromAnswer(current: HomeSpaceView, answer: HomeSpaceAnswer): HomeSpaceView {
  const space = answer.space && isHomeSpaceLevel(answer.space.level) ? answer.space : null;
  const cleaning = answer.cleaning === true;
  if (!space) return { ...current, space: null, cleaning };
  if (space.at < current.at) return { ...current, cleaning };
  return { at: space.at, level: space.level, space, cleaning };
}

export function viewFromFrame(current: HomeSpaceView, frame: HomeSpaceFrame): HomeSpaceView {
  if (!isHomeSpaceLevel(frame.level) || frame.at < current.at) return current;
  const space = current.space ? { ...current.space, at: frame.at, level: frame.level, allowanceLeft: frame.allowanceLeft, workBytes: frame.workBytes } : null;
  return { ...current, at: frame.at, level: frame.level, space };
}

export function sizeLabel(bytes: number, locale: string = activeLocale()): string {
  const safe = Math.max(0, bytes);
  if (safe >= 1024 ** 3) return new Intl.NumberFormat(locale, { style: "unit", unit: "gigabyte", maximumFractionDigits: 1 }).format(safe / 1024 ** 3);
  return new Intl.NumberFormat(locale, { style: "unit", unit: "megabyte", maximumFractionDigits: 0 }).format(safe / 1024 ** 2);
}

export type MeasuredArea = HomeSpaceArea & { bytes: number };

export function areasToShow(areas: readonly HomeSpaceArea[], shown = AREAS_SHOWN): MeasuredArea[] {
  const measured = areas.filter((area): area is MeasuredArea => area.bytes !== null && area.bytes > 0);
  const over = (area: MeasuredArea) => area.bytes - area.budgetBytes;
  return measured.sort((left, right) => Number(over(right) > 0) - Number(over(left) > 0) || right.bytes - left.bytes).slice(0, shown);
}

export function useHomeSpace(): HomeSpaceView & { refresh: () => void } {
  const [view, setView] = useState<HomeSpaceView>(NO_HOME_SPACE);
  const alive = useRef(true);
  const refresh = useCallback(() => {
    void fetchHomeSpace().then((answer) => { if (alive.current) setView((current) => viewFromAnswer(current, answer)); }, () => undefined);
  }, []);
  useEffect(() => {
    alive.current = true;
    refresh();
    const stop = listenLiveFrames({
      onFrame: (frame) => {
        if (frame.kind !== "home.space") return;
        setView((current) => viewFromFrame(current, frame));
        refresh();
      },
      onMissedFrames: refresh,
    });
    return () => {
      alive.current = false;
      stop();
    };
  }, [refresh]);
  return { ...view, refresh };
}
