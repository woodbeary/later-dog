export const ENGINE_INPUT_PIECE_BYTES = 256 * 1024;
export const ENGINE_LINE_MAX_CHARS = 2 * 1024 * 1024;

export function inputPieces(input: Buffer): Buffer[] {
  const pieces: Buffer[] = [];
  for (let offset = 0; offset < input.length; offset += ENGINE_INPUT_PIECE_BYTES) pieces.push(input.subarray(offset, offset + ENGINE_INPUT_PIECE_BYTES));
  return pieces;
}

export type ByteFrame = { type: "stdin" | "proxy_stdout" | "proxy_stderr"; id?: string; data: string };

export function byteFrames(type: ByteFrame["type"], bytes: Buffer, id?: string): ByteFrame[] {
  return inputPieces(bytes).map((piece) => ({ type, ...(id === undefined ? {} : { id }), data: piece.toString("base64") }));
}

export function overlongLine(line: string): Error | null {
  return line.length > ENGINE_LINE_MAX_CHARS ? new Error(`an input line of ${line.length} characters is longer than the ${ENGINE_LINE_MAX_CHARS} the relay reads`) : null;
}
