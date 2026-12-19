import { restartMayGo, type RestartKeep } from "./box-keeping";
import type { Model, Step } from "./explore";

export interface SaveRules {
  restartAnyway: boolean;
  changedPackFails: boolean;
  packNeedsRoom: boolean;
  cutSaveStops: boolean;
  marksTheEnd: boolean;
  noHold: boolean;
  restsUnsaved: boolean;
}

export const RULES_TODAY: SaveRules = {
  restartAnyway: false, changedPackFails: false, packNeedsRoom: false, cutSaveStops: false, marksTheEnd: false, noHold: false, restsUnsaved: false,
};

export interface SaveBounds { dogs: number; writes: number; resets: number; images: number; fills: number }

export const SAVE_BOUNDS: SaveBounds = { dogs: 2, writes: 2, resets: 2, images: 2, fills: 1 };

interface DogState { disk: number | null; copy: number | null; mark: number | null; running: boolean; wrote: number }
interface Saving { dog: number; of: number; dirty: boolean }
interface RestartRun { need: number[]; saved: number[]; failed: number[] }

export interface SaveState {
  dogs: DogState[];
  saving: Saving | null;
  run: RestartRun | null;
  held: boolean;
  full: boolean;
  imageWanted: boolean;
  resetsLeft: number;
  imagesLeft: number;
  fillsLeft: number;
  lost: string | null;
  dropped: string | null;
}

export const LOST = "a dog's home left the computer holding work its saved copy lacks";
export const DROPPED = "a save that ran to its end kept nothing";

const name = (dog: number): string => `dog${dog + 1}`;
const changed = (dog: DogState): boolean => dog.disk !== null && dog.disk > (dog.mark ?? 0);
const unsavedWork = (dog: DogState): boolean => dog.disk !== null && dog.disk > (dog.copy ?? 0);
const copyOf = (state: SaveState): SaveState => structuredClone(state);

function leaveTheComputer(state: SaveState, dogs: number[], how: string): void {
  for (const at of dogs) {
    const dog = state.dogs[at]!;
    if (unsavedWork(dog) && !state.lost) state.lost = `${name(at)} ${how} at version ${dog.disk} with a copy at ${dog.copy ?? "none"}`;
    dog.disk = null;
    dog.running = false;
  }
}

function keepOf(state: SaveState): RestartKeep {
  const run = state.run!;
  return { present: state.dogs.flatMap((dog, at) => (dog.disk === null ? [] : [name(at)])), saved: run.saved.map(name), failed: run.failed.map(name) };
}

export function saveModel(rules: SaveRules = RULES_TODAY, bounds: SaveBounds = SAVE_BOUNDS): Model<SaveState> {
  const start: SaveState = {
    dogs: Array.from({ length: bounds.dogs }, () => ({ disk: 0, copy: null, mark: null, running: false, wrote: 0 })),
    saving: null, run: null, held: false, full: false, imageWanted: false,
    resetsLeft: bounds.resets, imagesLeft: bounds.images, fillsLeft: bounds.fills, lost: null, dropped: null,
  };

  const steps = (state: SaveState): Step<SaveState>[] => {
    if (state.lost || state.dropped) return [];
    const out: Step<SaveState>[] = [];
    const step = (label: string, change: (next: SaveState) => void) => {
      const next = copyOf(state);
      change(next);
      out.push({ label, next });
    };
    const attempted = state.run ? [...state.run.saved, ...state.run.failed] : [];

    state.dogs.forEach((dog, at) => {
      const onDisk = dog.disk !== null;
      if (onDisk && !dog.running && !state.held) step(`a program starts for ${name(at)}`, (next) => { next.dogs[at]!.running = true; });
      if (dog.running) step(`the program ends for ${name(at)}`, (next) => { next.dogs[at]!.running = false; });
      if (onDisk && dog.running && !state.held && dog.wrote < bounds.writes) {
        step(`a file is written by ${name(at)}`, (next) => {
          const mine = next.dogs[at]!;
          mine.disk = mine.disk! + 1;
          mine.wrote += 1;
          if (next.saving?.dog === at) next.saving.dirty = true;
        });
      }
      const dueInRun = state.run ? state.run.need.includes(at) && !attempted.includes(at) : true;
      if (onDisk && !state.saving && changed(dog) && dueInRun) {
        step(`a save starts for ${name(at)}`, (next) => { next.saving = { dog: at, of: dog.disk!, dirty: false }; });
      }
      if (onDisk && dog.copy !== null && !dog.running && !state.run && state.saving?.dog !== at && (rules.restsUnsaved || !changed(dog))) {
        step(`room is made by resting ${name(at)}`, (next) => leaveTheComputer(next, [at], "was rested"));
      }
      if (!onDisk) {
        step(`the home comes back for ${name(at)}`, (next) => {
          const mine = next.dogs[at]!;
          mine.disk = mine.copy ?? 0;
          mine.mark = mine.copy;
        });
      }
    });

    if (state.saving) {
      const { dog: at, of, dirty } = state.saving;
      step(`the save ends for ${name(at)}`, (next) => {
        const failed = (dirty && rules.changedPackFails) || (next.full && rules.packNeedsRoom);
        next.saving = null;
        if (failed) {
          next.dropped = `${name(at)}'s save from version ${of} ran to its end and was thrown away`;
          next.run?.failed.push(at);
          return;
        }
        const mine = next.dogs[at]!;
        mine.copy = of;
        mine.mark = rules.marksTheEnd ? mine.disk : of;
        next.run?.saved.push(at);
      });
      if (state.resetsLeft > 0) {
        step(`a deploy cuts the save of ${name(at)}`, (next) => {
          next.resetsLeft -= 1;
          next.saving = null;
          next.run?.failed.push(at);
          if (!rules.cutSaveStops) return;
          leaveTheComputer(next, next.dogs.map((_, dog) => dog), "was on a computer that stopped");
          next.run = null;
          next.held = false;
        });
      }
    }

    if (state.fillsLeft > 0) step("the disk fills up", (next) => { next.fillsLeft -= 1; next.full = true; });
    if (state.imagesLeft > 0 && !state.imageWanted) step("a new image is wanted", (next) => { next.imagesLeft -= 1; next.imageWanted = true; });

    if (state.imageWanted && !state.run && !state.saving) {
      step("the restart holds every program", (next) => {
        next.held = !rules.noHold;
        next.run = { need: next.dogs.flatMap((dog, at) => (changed(dog) ? [at] : [])), saved: [], failed: [] };
      });
    }
    if (state.run && !state.saving && state.run.need.every((at) => attempted.includes(at))) {
      if (rules.restartAnyway || restartMayGo(keepOf(state))) {
        step("the computer restarts", (next) => {
          leaveTheComputer(next, next.dogs.map((_, dog) => dog), "was on a computer that restarted");
          next.run = null;
          next.held = false;
          next.imageWanted = false;
        });
      } else {
        step("the restart is put off", (next) => { next.run = null; next.held = false; next.imageWanted = false; });
      }
    }
    return out;
  };

  return { start, steps, kind: (label) => label.replace(/ dog\d+$/, ""), broken: (state) => (state.lost ? `${LOST}: ${state.lost}` : state.dropped ? `${DROPPED}: ${state.dropped}` : null) };
}
