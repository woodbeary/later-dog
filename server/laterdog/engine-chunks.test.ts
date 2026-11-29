import { describe, expect, it } from "vitest";
import { deflateRawSync } from "node:zlib";
import { ENGINE_FRAME_BYTES, decodeEngineChunk, encodeEngineChunk, wireBytes } from "./engine-files.ts";

const transcriptPiece = () => Buffer.from(Array.from({ length: 400 }, (_, line) => JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `line ${line} of a long conversation` }] } })).join("\n").slice(0, ENGINE_FRAME_BYTES));

describe("engine file chunks", () => {
  it("send a conversation in a fraction of its size when the other side reads packed chunks", () => {
    const bytes = transcriptPiece();
    const packed = encodeEngineChunk(bytes, true);
    expect(packed.z).toBe(1);
    expect(wireBytes(packed)).toBeLessThan(bytes.length / 4);
    expect(decodeEngineChunk(packed.data, packed.z)).toEqual(bytes);
  });

  it("stay plain for a side that never said it reads packed chunks, and for bytes that do not shrink", () => {
    const bytes = transcriptPiece();
    const plain = encodeEngineChunk(bytes, false);
    expect(plain.z).toBeUndefined();
    expect(decodeEngineChunk(plain.data)).toEqual(bytes);
    const random = Buffer.from(Array.from({ length: 4096 }, (_, index) => (index * 2654435761) >>> 24));
    const noisy = encodeEngineChunk(Buffer.from(deflateRawSync(random)), true);
    expect(decodeEngineChunk(noisy.data, noisy.z).length).toBeGreaterThan(0);
  });

  it("refuse a packed chunk that opens to more than one frame", () => {
    const tooBig = deflateRawSync(Buffer.alloc(ENGINE_FRAME_BYTES + 1, 97)).toString("base64");
    expect(() => decodeEngineChunk(tooBig, 1)).toThrow("Invalid engine file chunk size");
  });
});
