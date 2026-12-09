import { afterEach, expect, it, vi } from "vitest";

const computer = vi.hoisted(() => ({ exec: vi.fn() }));
vi.mock("../computers.ts", () => ({
  engineComputer: async () => ({ box: { computerId: "cmp_dog", exec: computer.exec, write: async () => {}, read: async () => null }, stream: () => null }),
  jobComputer: async () => ({ state: "stopped" }),
}));

const { turnFileCheckpoints } = await import("./guest-turn-checkpoints.ts");

afterEach(() => {
  vi.restoreAllMocks();
  computer.exec.mockReset();
});

it("names the step that failed and how long it took when the dog's computer cannot list a turn's first files", async () => {
  const warned: string[] = [];
  vi.spyOn(console, "warn").mockImplementation((line: string) => { warned.push(line); });
  computer.exec.mockResolvedValue({ exitCode: 1, stdout: "", stderr: "" });
  const folders = { resolve: () => ({ path: "/work" }), sync: async () => {}, path: () => "/work" } as unknown as Parameters<typeof turnFileCheckpoints>[0];
  const checkpoints = turnFileCheckpoints(folders);
  expect(await checkpoints.snapshot("dog", "/work", "before", undefined, { pin: "p1" })).toBeNull();
  expect(warned).toHaveLength(1);
  expect(warned[0]).toMatch(/^The assigned computer could not capture the turn's initial file list: listing the files failed after \d+\.\d s \(The assigned computer could not check its working folder changes\)$/);
});
