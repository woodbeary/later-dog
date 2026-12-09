import { mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { attachmentNames, placeAttachments } from "./engine-attachments.ts";
import { chatAttachmentPath } from "./chat-attachments.ts";
import { createDogFolderRoute, DOG_FOLDER_PATH } from "../routes/dog-folder.ts";
import type { InternalRouteContext } from "../routes/internal.ts";

const DIR = "/data/.laterdog/attachments";
const FILE = "d5110de9-db1c-4f10-b258-7fcb4521cd21.md";
const PICTURE = "0b6e3f8e-2a8c-4c55-9a4e-5f7d8c9e1a2b.png";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it("finds attachments in an engine message as it is written, and moves only the carried ones", () => {
  const text = `read this\n\n<attached-file path="${DIR}/${FILE}" name="a.md" />\n<attached-image path="${DIR}/${PICTURE}" name="b.png" />`;
  const line = JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });
  expect(attachmentNames(line, DIR)).toEqual([FILE, PICTURE]);
  expect(attachmentNames(JSON.stringify({ method: "turn/start", params: { input: [{ type: "localImage", path: `${DIR}/${PICTURE}` }] } }), DIR)).toEqual([PICTURE]);
  expect(attachmentNames(`${DIR}/notes.md ${DIR}/../${FILE}x`, DIR)).toEqual([]);
  const placed = JSON.parse(placeAttachments(line, DIR, "/pool/slot-20/tmp/m/data/.laterdog/attachments", [FILE])).message.content[0].text;
  expect(placed).toBe(`read this\n\n<attached-file path="/pool/slot-20/tmp/m/data/.laterdog/attachments/${FILE}" name="a.md" />\n<attached-image path="${DIR}/${PICTURE}" name="b.png" />`);
  expect(placeAttachments(line, DIR, DIR, [FILE])).toBe(line);
});

it("lets a dog read an attachment of its own chat at the home path or its computer's copy, and nothing else in the attachments folder", () => {
  const messages = [
    { role: "user", text: `read this\n\n<attached-file path="${DIR}/${FILE}" name="a.md" />` },
    { role: "bot", text: "here", attachments: [{ path: `${DIR}/${PICTURE}` }] },
    { role: "bot", text: `<attached-file path="${DIR}/8e6c1b6a-0f6d-4f43-8f5e-0c2b0f6f3b11.txt" name="x" />` },
  ];
  expect(chatAttachmentPath(`${DIR}/${FILE}`, DIR, messages)).toBe(`${DIR}/${FILE}`);
  expect(chatAttachmentPath(`/pool/slot-20/tmp/m${DIR}/${FILE}`, DIR, messages)).toBe(`${DIR}/${FILE}`);
  expect(chatAttachmentPath(`${DIR}/${PICTURE}`, DIR, messages)).toBe(`${DIR}/${PICTURE}`);
  expect(chatAttachmentPath(`${DIR}/8e6c1b6a-0f6d-4f43-8f5e-0c2b0f6f3b11.txt`, DIR, messages)).toBeNull();
  expect(chatAttachmentPath(`/elsewhere/${FILE}`, DIR, messages)).toBeNull();
  expect(chatAttachmentPath(FILE, DIR, messages)).toBeNull();
  expect(chatAttachmentPath(undefined, DIR, messages)).toBeNull();
});

it("answers the folder tool's read of a chat attachment from the attachments folder and keeps other paths in the dog's folders", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ld-chat-attachment-")));
  dirs.push(base);
  const attachments = join(base, "attachments");
  const work = join(base, "work");
  mkdirSync(attachments);
  mkdirSync(work);
  writeFileSync(join(attachments, FILE), "# handoff\n");
  writeFileSync(join(attachments, PICTURE), "not shared");
  const messages = [{ role: "user", text: `<attached-file path="${join(attachments, FILE)}" name="a.md" />` }];
  const route = createDogFolderRoute({
    owns: () => true, folders: () => [work], run: (_path, op) => op(),
    attachment: (_bot, _thread, path) => chatAttachmentPath(path, attachments, messages),
  });
  const call = (body: unknown) => {
    let answer: { status: number; body: any } | null = null;
    const context = { res: {}, path: DOG_FOLDER_PATH, method: "POST", sender: { id: "dog" }, threadId: "chat",
      json: (_res: unknown, status: number, value: unknown) => { answer = { status, body: value }; }, readBody: async () => body } as unknown as InternalRouteContext;
    return route(context).then(() => answer!);
  };
  const read = await call({ action: "read", path: `/pool/slot-20/tmp/m${join(attachments, FILE)}` });
  expect(read.status).toBe(200);
  expect(read.body.text).toContain("# handoff");
  expect((await call({ action: "read", path: join(attachments, PICTURE) })).status).toBe(403);
  expect((await call({ action: "write", path: join(attachments, FILE), content: "changed" })).status).toBe(403);
});

it("carries attachments stored with no extension or a long one, and nothing whose name only starts like one", () => {
  const bare = "3f2c1a9e-7b6d-4e5f-8a1b-2c3d4e5f6a7b";
  const long = "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d.excalidraw";
  const text = `<attached-file path="${DIR}/${bare}" name="Makefile" />\n\n<attached-file path="${DIR}/${long}" name="board.excalidraw" />`;
  const line = JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });
  expect(attachmentNames(line, DIR)).toEqual([bare, long]);
  expect(attachmentNames(`${DIR}/${bare}x ${DIR}/${bare}-copy ${DIR}/${bare}.TXT ${DIR}/${bare}.${"a".repeat(17)}`, DIR)).toEqual([]);
  const placed = JSON.parse(placeAttachments(line, DIR, "/pool/slot-2/data/.laterdog/attachments", [bare, long])).message.content[0].text;
  expect(placed).toBe(`<attached-file path="/pool/slot-2/data/.laterdog/attachments/${bare}" name="Makefile" />\n\n<attached-file path="/pool/slot-2/data/.laterdog/attachments/${long}" name="board.excalidraw" />`);
  const messages = [{ role: "user", text }];
  expect(chatAttachmentPath(`${DIR}/${bare}`, DIR, messages)).toBe(`${DIR}/${bare}`);
  expect(chatAttachmentPath(`${DIR}/${long}`, DIR, messages)).toBe(`${DIR}/${long}`);
});
