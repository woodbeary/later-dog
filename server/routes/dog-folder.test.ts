import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { FOLDER_NOT_SAVED } from "../laterdog/dog-folder.ts";
import { createDogFolderRoute, DOG_FOLDER_PATH } from "./dog-folder.ts";
import type { InternalRouteContext } from "./internal.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function call(route: ReturnType<typeof createDogFolderRoute>, body: unknown) {
  let answer: { status: number; body: unknown } | null = null;
  const context = {
    res: {}, path: DOG_FOLDER_PATH, method: "POST", sender: { id: "dog" }, threadId: "chat",
    json: (_res: unknown, status: number, value: unknown) => { answer = { status, body: value }; },
    readBody: async () => body,
  } as unknown as InternalRouteContext;
  return route(context).then(() => answer!);
}

it("answers a read of a picture with the picture, and a read of text with text alone", async () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "ld-folder-route-")));
  dirs.push(work);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  writeFileSync(join(work, "shot.png"), png);
  writeFileSync(join(work, "a.txt"), "hi");
  const route = createDogFolderRoute({ owns: () => true, folders: () => [work], run: (_path, op) => op() });
  const shown = await call(route, { action: "read", path: "shot.png" });
  expect(shown.status).toBe(200);
  expect((shown.body as { picture?: unknown }).picture).toEqual({ mimeType: "image/png", data: png.toString("base64") });
  expect(Object.keys((await call(route, { action: "read", path: "a.txt" })).body as object)).toEqual(["text"]);
});

it("wakes the dog's computer before a change and not before a read, and leaves files alone when it cannot start", async () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "ld-folder-route-")));
  dirs.push(work);
  const woke: string[] = [];
  let starts = true;
  const route = createDogFolderRoute({
    owns: () => true, folders: () => [work], run: (_path, op) => op(),
    ready: async (botId, threadId) => { woke.push(`${botId}/${threadId}`); if (!starts) throw new Error("no"); },
  });
  expect((await call(route, { action: "write", path: "a.txt", content: "hi" })).status).toBe(200);
  expect(readFileSync(join(work, "a.txt"), "utf8")).toBe("hi");
  expect((await call(route, { action: "read", path: "a.txt" })).status).toBe(200);
  expect(woke).toEqual(["dog/chat"]);
  starts = false;
  const refused = await call(route, { action: "delete", path: "a.txt" });
  expect(refused).toEqual({ status: 503, body: { error: FOLDER_NOT_SAVED } });
  expect(readFileSync(join(work, "a.txt"), "utf8")).toBe("hi");
});
