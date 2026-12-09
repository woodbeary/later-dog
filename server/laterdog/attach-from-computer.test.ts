import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { FILE_MAX_BYTES } from "../attachments.ts";
import { missingFile, missingFileText, splitForAttaching, withComputerFile, type ComputerFiles } from "./attach-from-computer.ts";
import { PART_BYTES, type BoxExec } from "./computer-runs.ts";

const unused = async (): Promise<BoxExec> => { throw new Error("only a file bigger than one read is split"); };

const bash = (script: string) => new Promise<BoxExec>((resolve) => {
  execFile("bash", ["-c", script], (error, stdout, stderr) => {
    resolve({ exitCode: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr });
  });
});

const here = mkdtempSync(join(tmpdir(), "attach-parts-test-"));
afterAll(() => rmSync(here, { recursive: true, force: true }));

const oneReadComputer = (oneRead: number, sizes: { part: number; max?: number }) => {
  const reads: string[] = [];
  const execs: string[] = [];
  return {
    reads,
    execs,
    async read(path: string) {
      reads.push(path);
      if (!existsSync(path)) throw Object.assign(new Error(`No file at ${path}.`), { status: 404 });
      const bytes = readFileSync(path);
      if (bytes.length > oneRead) throw Object.assign(new Error(`The file is larger than ${oneRead} bytes.`), { status: 413 });
      return bytes;
    },
    async exec(command: string) {
      execs.push(command);
      return bash(command
        .replace(`split -b ${PART_BYTES} `, `split -b ${sizes.part} `)
        .replace(`-le ${FILE_MAX_BYTES} `, `-le ${sizes.max ?? FILE_MAX_BYTES} `));
    },
  };
};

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
    exec: unused,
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
    const box: ComputerFiles = { read: async () => { throw Object.assign(new Error("The personal box answered 404."), { status: 404 }); }, exec: unused };
    await expect(withComputerFile("/tmp/none.mp3", box, async () => "attached")).rejects.toMatchObject({ status: 404 });
  });

  it("brings a file bigger than one read over in parts, in order, and removes the parts", async () => {
    const source = join(here, "Interview take 3.mov");
    const text = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN";
    writeFileSync(source, text);
    const computer = oneReadComputer(16, { part: 7 });
    const got = await withComputerFile(source, computer, async (local) => ({ name: basename(local.path), text: readFileSync(local.path, "utf8") }));
    expect(got).toEqual({ name: "Interview take 3.mov", text });
    expect(computer.reads[0]).toBe(source);
    const parts = computer.reads.slice(1);
    expect(parts.map((part) => basename(part))).toEqual(["part.aaaa", "part.aaab", "part.aaac", "part.aaad", "part.aaae", "part.aaaf", "part.aaag", "part.aaah"]);
    expect(existsSync(dirname(parts[0]!))).toBe(false);
    expect(computer.execs.at(-1)).toBe(`rm -rf -- '${dirname(parts[0]!)}'`);
  });

  it("refuses a file bigger than a shared file can be before splitting it", async () => {
    const source = join(here, "huge.mov");
    writeFileSync(source, "x".repeat(40));
    const computer = oneReadComputer(16, { part: 7, max: 30 });
    await expect(withComputerFile(source, computer, async () => "attached")).rejects.toMatchObject({ status: 413, message: `file exceeds ${FILE_MAX_BYTES} bytes` });
    expect(computer.reads).toEqual([source]);
    expect(computer.execs).toHaveLength(1);
  });

  it("reports a file gone before it is split as not found", async () => {
    const gone = join(here, "gone.mov");
    const computer = { ...oneReadComputer(16, { part: 7 }), read: async () => { throw Object.assign(new Error("The file is larger than 16 bytes."), { status: 413 }); } };
    await expect(withComputerFile(gone, computer, async () => "attached")).rejects.toMatchObject({ status: 404, message: `No file was found at ${gone}.` });
  });

  it("splits with the shared-file limit and part size, keeping an odd path one word", () => {
    const script = splitForAttaching("/tmp/it's a \"clip\" $(rm -rf ~).mov");
    expect(script).toContain(`[ "$size" -le ${FILE_MAX_BYTES} ] || exit 45`);
    expect(script).toContain(`split -b ${PART_BYTES} -a 4 "$f" "$d/part."`);
    expect(script.split("\n")[0]).toBe(`f='/tmp/it'\\''s a "clip" $(rm -rf ~).mov'`);
  });

  it("keeps the computer's own reason when the read fails for another reason", async () => {
    const away: ComputerFiles = { read: async () => { throw Object.assign(new Error("later.dog's computers service could not be reached"), { httpStatus: 0 }); }, exec: unused };
    await expect(withComputerFile("/tmp/a.mp3", away, async () => "attached")).rejects.toMatchObject({ status: 502 });
  });

  it("never asks the computer for a relative path or a folder", async () => {
    const read = vi.fn<ComputerFiles["read"]>(async () => Buffer.from("x"));
    const exec = vi.fn<ComputerFiles["exec"]>(unused);
    for (const path of ["report.pdf", "/", "/tmp/..", ""]) {
      await expect(withComputerFile(path, { read, exec }, async () => "attached")).rejects.toMatchObject({ status: 404 });
    }
    expect(read).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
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
