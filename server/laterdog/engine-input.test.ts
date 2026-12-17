import { describe, expect, it } from "vitest";
import { TURN_IMAGE_MAX_BYTES } from "../turn-images.ts";
import { FOLDER_PICTURE_BYTES } from "./dog-folder.ts";
import { byteFrames, ENGINE_INPUT_PIECE_BYTES, ENGINE_LINE_MAX_CHARS, inputPieces, overlongLine } from "./engine-input.ts";
import { POOL_INPUT_KEPT_BYTES } from "./pool-opener.ts";

const asLine = (piece: Buffer) => JSON.stringify({ type: "stdin", id: Number.MAX_SAFE_INTEGER, data: piece.toString("base64") });
const inlined = (bytes: number) => Math.ceil(bytes / 3) * 4;

describe("input sent to an engine on another machine", () => {
  it("goes in pieces that join back to the same bytes", () => {
    const input = Buffer.alloc(3 * ENGINE_INPUT_PIECE_BYTES + 17, 7);
    input.writeUInt32BE(0xfeedf00d, ENGINE_INPUT_PIECE_BYTES - 2);
    const pieces = inputPieces(input);
    expect(pieces.map((piece) => piece.length)).toEqual([ENGINE_INPUT_PIECE_BYTES, ENGINE_INPUT_PIECE_BYTES, ENGINE_INPUT_PIECE_BYTES, 17]);
    expect(Buffer.concat(pieces).equals(input)).toBe(true);
    expect(inputPieces(Buffer.alloc(0))).toEqual([]);
  });

  it("never makes a line the relay refuses, however long the message", () => {
    const longest = Math.max(...inputPieces(Buffer.alloc(40 * 1024 * 1024, 255)).map((piece) => asLine(piece).length));
    expect(longest).toBeLessThan(ENGINE_LINE_MAX_CHARS / 4);
    expect(overlongLine(asLine(Buffer.alloc(ENGINE_INPUT_PIECE_BYTES)))).toBeNull();
  });

  it.each(["stdin", "proxy_stdout", "proxy_stderr"] as const)("sends %s bytes of any length as lines the relay reads, in order", (type) => {
    const bytes = Buffer.from(JSON.stringify({ result: { content: [{ type: "image", data: "p".repeat(inlined(FOLDER_PICTURE_BYTES)) }] } }));
    const frames = byteFrames(type, bytes, type === "stdin" ? undefined : "7");
    expect(frames.length).toBeGreaterThan(1);
    expect(frames.every((frame) => overlongLine(JSON.stringify({ ...frame, seq: Number.MAX_SAFE_INTEGER })) === null)).toBe(true);
    expect(frames.every((frame) => frame.type === type && frame.id === (type === "stdin" ? undefined : "7"))).toBe(true);
    expect(Buffer.concat(frames.map((frame) => Buffer.from(frame.data, "base64"))).equals(bytes)).toBe(true);
  });

  it("says why when a line is too long, with both lengths", () => {
    const refused = overlongLine("x".repeat(ENGINE_LINE_MAX_CHARS + 1));
    expect(refused?.message).toBe(`an input line of ${ENGINE_LINE_MAX_CHARS + 1} characters is longer than the ${ENGINE_LINE_MAX_CHARS} the relay reads`);
  });

  it("lets the shared engine machine's link hold the largest message a person can send until it is confirmed", () => {
    const largestMessage = inlined(inlined(TURN_IMAGE_MAX_BYTES));
    expect(POOL_INPUT_KEPT_BYTES).toBeGreaterThan(largestMessage + 8 * 1024 * 1024);
  });
});
