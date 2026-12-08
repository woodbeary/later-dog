import { existsSync, readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { missingFile, missingFileText, withComputerFile, type ComputerFiles } from "./attach-from-computer.ts";

const computer = (files: Record<string, string>): ComputerFiles & { asked: string[] } => {
  const asked: string[] = [];
  return {
    asked,
    async read(path) {
      asked.push(path);
      const text = files[path];
      if (text === undefined) throw Object.assign(new Error("no such file"), { httpStatus: 404 });
      return Buffer.from(text);
    },
  };
};

describe("attaching a file from the dog's cloud computer", () => {
  it("hands over a local copy under the file's own name and removes it afterwards", async () => {
    const files = computer({ "/tmp/vd/out/A xAI HELOC Maria.mp3": "ID3-maria" });
    let seen: { path: string; root: string; text: string } | undefined;
    const result = await withComputerFile("/tmp/vd/out/A xAI HELOC Maria.mp3", files, async (local) => {
      seen = { ...local, text: readFileSync(local.path, "utf8") };
      return "attached";
    });
    expect(result).toBe("attached");
    expect(files.asked).toEqual(["/tmp/vd/out/A xAI HELOC Maria.mp3"]);
    expect(basename(seen!.path)).toBe("A xAI HELOC Maria.mp3");
    expect(dirname(seen!.path)).toBe(seen!.root);
    expect(seen!.text).toBe("ID3-maria");
    expect(existsSync(seen!.root)).toBe(false);
  });

  it("removes the local copy when saving it fails", async () => {
    let root = "";
    await expect(withComputerFile("/tmp/report.pdf", computer({ "/tmp/report.pdf": "%PDF" }), async (local) => {
      root = local.root;
      throw Object.assign(new Error("file exceeds 26214400 bytes"), { status: 413 });
    })).rejects.toMatchObject({ status: 413 });
    expect(root).not.toBe("");
    expect(existsSync(root)).toBe(false);
  });

  it("reports a file missing on the computer as not found, from either kind of computer", async () => {
    await expect(withComputerFile("/tmp/none.mp3", computer({}), async () => "attached")).rejects.toMatchObject({ status: 404 });
    const box: ComputerFiles = { read: async () => { throw Object.assign(new Error("The personal box answered 404."), { status: 404 }); } };
    await expect(withComputerFile("/tmp/none.mp3", box, async () => "attached")).rejects.toMatchObject({ status: 404 });
  });

  it("keeps the computer's own reason when the read fails for another reason", async () => {
    const large: ComputerFiles = { read: async () => { throw Object.assign(new Error("that file is larger than 67108864 bytes"), { httpStatus: 413 }); } };
    await expect(withComputerFile("/tmp/big.mov", large, async () => "attached")).rejects.toMatchObject({ status: 413, message: "that file is larger than 67108864 bytes" });
    const away: ComputerFiles = { read: async () => { throw Object.assign(new Error("later.dog's computers service could not be reached"), { httpStatus: 0 }); } };
    await expect(withComputerFile("/tmp/a.mp3", away, async () => "attached")).rejects.toMatchObject({ status: 502 });
  });

  it("never asks the computer for a relative path or a folder", async () => {
    const read = vi.fn<ComputerFiles["read"]>(async () => Buffer.from("x"));
    for (const path of ["report.pdf", "/", "/tmp/..", ""]) {
      await expect(withComputerFile(path, { read }, async () => "attached")).rejects.toMatchObject({ status: 404 });
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("tells the dog where a missing file can be, for the computer it has", () => {
    expect(missingFileText("/tmp/a.mp3", "cloud-computer")).toContain("in your folders or on your cloud computer");
    expect(missingFileText("/tmp/a.mp3", "cloud-computer")).not.toContain("/home/cua");
    expect(missingFileText("report.pdf", "local-vm")).toContain("/home/cua/workspace");
    expect(missingFileText("report.pdf", "folders")).toContain("working folder");
    expect(missingFileText("report.pdf", "folders")).not.toContain("/home/cua");
    expect(missingFile(Object.assign(new Error("gone"), { status: 404 }))).toBe(true);
    expect(missingFile(Object.assign(new Error("gone"), { httpStatus: 404 }))).toBe(true);
    expect(missingFile(Object.assign(new Error("too big"), { status: 413 }))).toBe(false);
    expect(missingFile(new Error("plain"))).toBe(false);
  });
});
