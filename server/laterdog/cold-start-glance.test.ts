import { describe, expect, it } from "vitest";
import { coldStartReads } from "./cold-start-glance.ts";

const WAITS = { glanceMs: 40, textMs: 1_000, folderMs: 1_000 };

function dogFolder(answer: "at once" | "slowly" | "while being written" | "never existed") {
  let finish: () => void = () => {};
  const written = new Promise<void>((resolve) => { finish = resolve; });
  const settle = async () => {
    if (answer === "slowly") await new Promise((resolve) => setTimeout(resolve, 200));
    if (answer === "while being written") await written;
  };
  const files = {
    readText: async (path: string) => { await settle(); return answer === "never existed" ? null : `{"read":"${path}"}`; },
    isFolder: async () => { await settle(); return answer !== "never existed"; },
  };
  return { reads: coldStartReads(files, WAITS), finish };
}

async function timed<T>(work: Promise<T>): Promise<{ value: T; ms: number }> {
  const began = Date.now();
  const value = await work;
  return { value, ms: Date.now() - began };
}

describe("only a brand-new dog's first engine start glances at its folder", () => {
  it("starts a new dog's first chat without waiting for the folder still being written", async () => {
    const { reads, finish } = dogFolder("while being written");
    reads.newDogCreated("rex", "rex-chat");
    const start = reads.forStart("rex", "rex-chat");
    const looked = await timed(start.folder("/data/workspaces/rex"));
    const read = await timed(start.text("/w/rex/.mcp.json"));
    expect(looked).toMatchObject({ value: false });
    expect(read).toMatchObject({ value: null });
    expect(looked.ms + read.ms).toBeLessThan(500);
    finish();
  });

  it("gives an existing dog with a slow folder its folder root and its chat's files", async () => {
    const { reads } = dogFolder("slowly");
    const start = reads.forStart("old", "old-chat");
    expect(await start.folder("/data/workspaces/old")).toBe(true);
    expect(await start.text("/w/old/.mcp.json")).toBe('{"read":"/w/old/.mcp.json"}');
  });

  it("waits for the folder again once the new dog's first start has happened", async () => {
    const { reads } = dogFolder("slowly");
    reads.newDogCreated("rex", "rex-chat");
    reads.started("rex");
    expect(await reads.forStart("rex", "rex-chat").folder("/data/workspaces/rex")).toBe(true);
  });

  it("waits for the folder in a new dog's other chats", async () => {
    const { reads } = dogFolder("slowly");
    reads.newDogCreated("rex", "rex-chat");
    expect(await reads.forStart("rex", "rex-task").folder("/data/workspaces/rex")).toBe(true);
  });

  it("answers at once that a folder and file that were never made are not there", async () => {
    const { reads } = dogFolder("never existed");
    const start = reads.forStart("gone", "gone-chat");
    expect(await timed(start.folder("/data/workspaces/gone"))).toMatchObject({ value: false });
    expect(await start.text("/w/gone/.mcp.json")).toBeNull();
  });
});
