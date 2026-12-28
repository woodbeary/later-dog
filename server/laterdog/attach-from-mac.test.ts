import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MAC_ATTACH_READ_MS, MAC_ATTACH_WORDS, macPathHint, withMacFile, type MacCopy } from "./attach-from-mac.ts";
import { MAC_PART, type MacRead } from "./mac-file.ts";

const COMPUTER = "6f1c2a9e-0d34-4d8b-9a57-1f0e2b3c4d5e";

const answer = (report: object) => ({ content: [{ type: "text", text: JSON.stringify(report) }] });
const refusal = (words: string) => ({ content: [{ type: "text", text: words }], isError: true });

function mac(file: Buffer) {
  const reads: Array<{ operation: MacRead; alreadyAllowed: boolean }> = [];
  return {
    reads,
    read: async (operation: MacRead, alreadyAllowed: boolean) => {
      reads.push({ operation, alreadyAllowed });
      const offset = operation.offset ?? 0;
      const part = file.subarray(offset, offset + (operation.length ?? file.length));
      return answer({ content: part.toString("base64"), encoding: "base64", bytes: part.length, offset, size: file.length });
    },
  };
}

const attach = (path: string, read: (operation: MacRead, alreadyAllowed: boolean) => Promise<unknown>, now?: () => number) =>
  withMacFile({ path, computerId: COMPUTER }, { read, ...(now ? { now } : {}) }, async (copy) => ({ ...copy, bytes: await readFile(copy.path) }));

describe("a file from the person's Mac", () => {
  it("is read in parts from one Mac, asking once, and the copy is removed afterwards", async () => {
    const file = Buffer.alloc(600_000);
    for (let index = 0; index < file.length; index += 1) file[index] = index % 251;
    const source = mac(file);
    const copy = await attach("~/Downloads/scan.pdf", source.read);
    expect(source.reads.map((read) => read.operation.offset)).toEqual([0, MAC_PART, MAC_PART * 2]);
    expect(source.reads.map((read) => read.alreadyAllowed)).toEqual([false, true, true]);
    expect(source.reads.map((read) => read.operation.computer_id)).toEqual([COMPUTER, COMPUTER, COMPUTER]);
    expect(source.reads[0]!.operation).toMatchObject({ action: "read_file", path: "~/Downloads/scan.pdf", encoding: "base64", length: MAC_PART });
    expect(Buffer.compare(copy.bytes, file)).toBe(0);
    expect(copy.name).toBe("scan.pdf");
    expect(existsSync(copy.root)).toBe(false);
  });

  it("keeps its real name while the copy gets a name the attachment opener cannot misread", async () => {
    const copy = await attach("/Users/jo/Desktop/Shot #2 50%.png", mac(Buffer.from("png")).read);
    expect(basename(copy.path)).toBe("file.png");
    expect(copy.name).toBe("Shot #2 50%.png");
  });

  it("keeps a long extension", async () => {
    const copy = await attach("~/Downloads/AppStore.mobileprovision", mac(Buffer.from("x")).read);
    expect(basename(copy.path)).toBe("file.mobileprovision");
  });

  it("says the Mac disconnected rather than that something may have happened", async () => {
    await expect(attach("~/a.pdf", async () => { throw new Error("Computer disconnected. An in-flight action may have completed; inspect before retrying."); }))
      .rejects.toMatchObject({ status: 503, message: MAC_ATTACH_WORDS.disconnected });
  });

  it("may be empty", async () => {
    expect((await attach("~/Desktop/empty.txt", mac(Buffer.alloc(0)).read)).bytes).toHaveLength(0);
  });

  it("needs a path that names a file, and reads nothing without one", async () => {
    for (const path of ["", "  ", "~", "/Users/jo/..", `~/${"a".repeat(2_100)}`]) {
      const read = vi.fn();
      await expect(attach(path, read)).rejects.toMatchObject({ status: 400, message: MAC_ATTACH_WORDS.path });
      expect(read).not.toHaveBeenCalled();
    }
  });

  it.each([
    ["an image over 10 MB", "~/Desktop/big.png", 11 * 1024 * 1024, MAC_ATTACH_WORDS.imageTooBig(11 * 1024 * 1024)],
    ["a file over 25 MB", "~/Desktop/big.mov", 26 * 1024 * 1024, MAC_ATTACH_WORDS.tooBig],
    ["a picture over 25 MB", "~/Desktop/huge.png", 26 * 1024 * 1024, MAC_ATTACH_WORDS.tooBig],
  ])("refuses %s after one part", async (_case, path, size, words) => {
    const read = vi.fn(async () => answer({ content: Buffer.alloc(10).toString("base64"), encoding: "base64", bytes: 10, offset: 0, size }));
    await expect(attach(path, read)).rejects.toMatchObject({ status: 413, message: words });
    expect(read).toHaveBeenCalledOnce();
  });

  it.each([
    ["a missing file", "ENOENT: no such file or directory, open 'a.pdf'", 404, MAC_ATTACH_WORDS.missing("~/Desktop/a.pdf")],
    ["a file outside the home folder", "later.dog can only use files in this computer's home folder.", 403, MAC_ATTACH_WORDS.outside],
    ["a path the Mac will not walk", "Use a relative path inside the shared folder", 403, MAC_ATTACH_WORDS.outside],
    ["a file over the Mac's own limit", "Files over 25 MiB can't be shared", 413, MAC_ATTACH_WORDS.tooBig],
    ["a link", "Symbolic links cannot be followed in shared folders", 502, MAC_ATTACH_WORDS.refused("Symbolic links cannot be followed in shared folders")],
  ])("says why the Mac would not give %s", async (_case, said, status, words) => {
    await expect(attach("~/Desktop/a.pdf", async () => refusal(said))).rejects.toMatchObject({ status, message: words });
  });

  it("says the Mac is busy, or too slow, in words the dog can act on", async () => {
    await expect(attach("~/a.pdf", async () => ({ busy: true, ran: false }))).rejects.toMatchObject({ status: 503, message: MAC_ATTACH_WORDS.busy });
    await expect(attach("~/a.pdf", async () => { throw new Error("Computer action timed out. Its outcome is unknown; inspect before retrying."); }))
      .rejects.toMatchObject({ status: 504, message: MAC_ATTACH_WORDS.slow });
    let clock = 0;
    const slow = mac(Buffer.alloc(MAC_PART * 3));
    await expect(attach("~/a.pdf", slow.read, () => (clock += MAC_ATTACH_READ_MS))).rejects.toMatchObject({ status: 504, message: MAC_ATTACH_WORDS.slow });
    expect(slow.reads.length).toBeLessThan(3);
  });

  it("posts nothing from a file that changed or was cut short while it was read", async () => {
    const part = (size: number, content: Buffer, offset: number) => answer({ content: content.toString("base64"), encoding: "base64", bytes: content.length, offset, size });
    await expect(attach("~/a.log", async (operation) => part(operation.offset ? MAC_PART * 3 : MAC_PART * 2, Buffer.alloc(MAC_PART), operation.offset ?? 0)))
      .rejects.toMatchObject({ status: 409, message: MAC_ATTACH_WORDS.changed });
    await expect(attach("~/a.log", async (operation) => part(MAC_PART * 2, operation.offset ? Buffer.alloc(0) : Buffer.alloc(MAC_PART), operation.offset ?? 0)))
      .rejects.toMatchObject({ status: 409, message: MAC_ATTACH_WORDS.changed });
  });

  it("passes a refusal from later.dog itself through unchanged", async () => {
    const never = Object.assign(new Error("The person set this Mac to Never"), { status: 403 });
    await expect(attach("~/a.pdf", async () => { throw never; })).rejects.toBe(never);
  });

  it("does not reword what goes wrong after the file is read", async () => {
    const broke = new Error("ENOENT: the attachments folder is gone");
    let seen: MacCopy | undefined;
    await expect(withMacFile({ path: "~/a.pdf", computerId: COMPUTER }, { read: mac(Buffer.from("x")).read }, async (copy) => {
      seen = copy;
      throw broke;
    })).rejects.toBe(broke);
    expect(existsSync(seen!.root)).toBe(false);
  });

  it("is named in the not-found answer only for a path that reads like one on a Mac", () => {
    expect(macPathHint("/Users/jo/Desktop/a.png")).toContain('computer "mac"');
    expect(macPathHint("Desktop/a.png")).toContain('computer "mac"');
    expect(macPathHint("~/Desktop/a.png")).toContain('computer "mac"');
    expect(macPathHint("report.pdf")).toBe("");
    expect(macPathHint("/home/box/report.pdf")).toBe("");
  });
});
