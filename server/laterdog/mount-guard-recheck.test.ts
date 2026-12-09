import { afterEach, expect, it, vi } from "vitest";
import { createMountGuard, MountDown, type ComputerState } from "./mount-guard.ts";

const ROOT = "/mnt/dogs";
const FOLDER = `${ROOT}/lab`;
const ioError = () => Promise.reject(Object.assign(new Error("Working folder getattr did not answer"), { code: "ETIMEDOUT" }));

afterEach(() => { vi.useRealTimers(); });

it("rechecks a folder in trouble on its own and says it answers again when it really does", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const lines: string[] = [];
  const probes: number[] = [];
  let failures = 8;
  const guard = createMountGuard({
    roots: () => [ROOT], timeoutMs: 1_000, coolMs: 5_000, coolMaxMs: 120_000, now: () => Date.now(), log: (line) => lines.push(`${Date.now()} ${line}`),
    probe: () => { probes.push(Date.now()); return failures-- > 0 ? ioError() : Promise.resolve(); },
    computerState: async (): Promise<ComputerState> => "running",
  });
  const answered = vi.fn(() => Date.now());
  await expect(guard.run(`${FOLDER}/MEMORY.md`, ioError)).rejects.toBeInstanceOf(MountDown);
  guard.onAnswer(FOLDER, answered);
  expect(guard.trouble(FOLDER)).toBe("down");

  await vi.advanceTimersByTimeAsync(5_000);
  expect(probes).toEqual([5_000]);

  await vi.advanceTimersByTimeAsync(20 * 60_000);
  expect(probes).toHaveLength(9);
  expect(probes.slice(1).map((at, i) => at - probes[i]!)).toEqual(Array(8).fill(120_000));
  expect(answered).toHaveBeenCalledOnce();
  expect(answered.mock.results[0]!.value).toBe(probes.at(-1));
  const back = lines.filter((line) => line.includes("answers again"));
  expect(back).toEqual([`${probes.at(-1)} mount guard: ${FOLDER} answers again after ${Math.round(probes.at(-1)! / 1000)} s (down, 9 tries)`]);
  expect(guard.trouble(FOLDER)).toBeNull();

  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(probes).toHaveLength(9);
  guard.close();
});

it("stops rechecking once the folder's computer is asleep, and close clears what is left", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const lines: string[] = [];
  let state: ComputerState = "running";
  const probe = vi.fn(ioError);
  const guard = createMountGuard({ roots: () => [ROOT], timeoutMs: 1_000, coolMs: 5_000, coolMaxMs: 60_000, now: () => Date.now(), log: (line) => lines.push(line), probe, computerState: async () => state });
  await expect(guard.run(`${FOLDER}/MEMORY.md`, ioError)).rejects.toBeInstanceOf(MountDown);
  state = "asleep";
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(probe).not.toHaveBeenCalled();
  expect(lines.some((line) => line.includes("stops rechecking on its own; its computer is asleep"))).toBe(true);
  expect(vi.getTimerCount()).toBe(0);

  const listener = vi.fn();
  guard.onAnswer(FOLDER, listener);
  guard.close();
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(listener).not.toHaveBeenCalled();
});

it("tells a listener straight away when the folder is not in trouble", async () => {
  const guard = createMountGuard({ roots: () => [ROOT] });
  const listener = vi.fn();
  guard.onAnswer(FOLDER, listener);
  await Promise.resolve();
  expect(listener).toHaveBeenCalledOnce();
});

it("tells its owner when a folder stops answering, when it answers again and how long it was out, and when it stops rechecking", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const changes: unknown[] = [];
  let failures = 3;
  let state: ComputerState = "running";
  const guard = createMountGuard({
    roots: () => [ROOT], timeoutMs: 1_000, coolMs: 5_000, coolMaxMs: 60_000, now: () => Date.now(), log: () => {},
    probe: () => failures-- > 0 ? ioError() : Promise.resolve(),
    computerState: async () => state,
    onChange: (change) => changes.push(change),
  });
  await expect(guard.run(`${FOLDER}/MEMORY.md`, ioError)).rejects.toBeInstanceOf(MountDown);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(changes).toEqual([
    { change: "trouble", folder: FOLDER, trouble: "down", detail: expect.stringContaining("ETIMEDOUT") },
    { change: "answers", folder: FOLDER, trouble: "down", downMs: expect.any(Number), tries: 4 },
  ]);
  expect((changes[1] as { downMs: number }).downMs).toBeGreaterThanOrEqual(60_000);

  changes.length = 0;
  failures = 100;
  await expect(guard.run(`${FOLDER}/MEMORY.md`, ioError)).rejects.toBeInstanceOf(MountDown);
  state = "asleep";
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(changes).toEqual([
    { change: "trouble", folder: FOLDER, trouble: "down", detail: expect.any(String) },
    { change: "unwatched", folder: FOLDER, trouble: "down", downMs: expect.any(Number), computer: "asleep" },
  ]);
  guard.close();
});
