import { describe, expect, it } from "vitest";
import { coldStartGlances } from "./cold-start-glance.ts";

const GLANCE_MS = 40;

function folder(state: "present" | "writing" | "missing") {
  let finish: () => void = () => {};
  const written = new Promise<void>((resolve) => { finish = resolve; });
  const files = {
    readText: async (path: string) => {
      if (state === "missing") return null;
      if (state === "writing") await written;
      return `{"read":"${path}"}`;
    },
    isFolder: async () => {
      if (state === "missing") return false;
      if (state === "writing") await written;
      return true;
    },
  };
  return { glances: coldStartGlances(files, GLANCE_MS), finish };
}

async function timed<T>(work: Promise<T>): Promise<{ value: T; ms: number }> {
  const began = Date.now();
  const value = await work;
  return { value, ms: Date.now() - began };
}

describe("a cold engine start glances at the dog's folders instead of waiting for them", () => {
  it("reads a folder and a project file that are there", async () => {
    const { glances } = folder("present");
    expect(await glances.folder("/data/.laterdog/workspaces/rex")).toBe(true);
    expect(await glances.text("/w/rex/.mcp.json")).toBe('{"read":"/w/rex/.mcp.json"}');
  });

  it("goes on without a folder that is still being written, and uses it once it has answered", async () => {
    const { glances, finish } = folder("writing");
    const looked = await timed(glances.folder("/data/.laterdog/workspaces/new"));
    const read = await timed(glances.text("/w/new/.mcp.json"));
    expect(looked.value).toBe(false);
    expect(read.value).toBeNull();
    expect(looked.ms).toBeLessThan(1_000);
    expect(read.ms).toBeLessThan(1_000);
    finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await glances.folder("/data/.laterdog/workspaces/new")).toBe(true);
    expect(await glances.text("/w/new/.mcp.json")).toBe('{"read":"/w/new/.mcp.json"}');
  });

  it("answers at once that a missing folder and file are not there", async () => {
    const { glances } = folder("missing");
    expect(await glances.folder("/data/.laterdog/workspaces/gone")).toBe(false);
    expect(await glances.text("/w/gone/.mcp.json")).toBeNull();
  });
});
