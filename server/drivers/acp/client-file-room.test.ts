import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeClientFile } from "./core.ts";
import { homeWriteRefusal } from "../../laterdog/space-checks.ts";
import { useHomeWorkRoom } from "../../laterdog/volume-space.ts";

const scratch: string[] = [];
const folder = () => { const path = realpathSync(mkdtempSync(join(tmpdir(), "laterdog-acp-client-file-"))); scratch.push(path); return path; };
afterEach(() => { useHomeWorkRoom(null); for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }); });

const refusal = (adds: string, left: string) =>
  `later.dog refused this: it adds ${adds} and the home's disk is nearly full, with ${left} of work space left. Remove what you made and no longer need, or make the file smaller. Do not remove the person's work to make room.`;

describe("files an engine asks later.dog to write on the home", () => {
  it("refuses a write that adds more than the home's work space left, writes nothing and logs it", async () => {
    const path = folder();
    const refused: string[] = [];
    useHomeWorkRoom({ left: () => 1024, refused: line => refused.push(line) });
    await expect(writeClientFile(join(path, "made", "big.txt"), "x".repeat(4096))).rejects.toThrow(refusal("4 KB", "1 KB"));
    expect(readdirSync(path)).toEqual([]);
    expect(refused).toEqual([`a file an engine asked later.dog to write: ${refusal("4 KB", "1 KB")}`]);
  });

  it("counts only what a rewrite adds over the file already there, so shrinking and small edits still work when full", async () => {
    const path = folder();
    const file = join(path, "notes.txt");
    writeFileSync(file, "y".repeat(8192));
    useHomeWorkRoom({ left: () => 0, refused: () => {} });
    await writeClientFile(file, "z".repeat(8192));
    expect(readFileSync(file, "utf8")).toBe("z".repeat(8192));
    await writeClientFile(file, "short");
    expect(readFileSync(file, "utf8")).toBe("short");
    await expect(writeClientFile(file, "short and longer")).rejects.toThrow("the home's disk is nearly full");
    expect(readFileSync(file, "utf8")).toBe("short");
  });

  it("writes as before where there is no home reading, such as on a Mac", async () => {
    const path = folder();
    await writeClientFile(join(path, "deep", "file.txt"), "hello");
    expect(readFileSync(join(path, "deep", "file.txt"), "utf8")).toBe("hello");
    expect(homeWriteRefusal(10 ** 12)).toBeNull();
  });

  it("writes into a work folder mounted from a computer, whose disk is not the home's, even when the home is full", async () => {
    const mounted = folder();
    const local = folder();
    const refused: string[] = [];
    useHomeWorkRoom({ left: () => 0, refused: line => refused.push(line), elsewhere: path => path.startsWith(`${mounted}/`) });
    await writeClientFile(join(mounted, "src", "made.txt"), "x".repeat(4096));
    expect(readFileSync(join(mounted, "src", "made.txt"), "utf8")).toHaveLength(4096);
    await expect(writeClientFile(join(local, "made.txt"), "x".repeat(4096))).rejects.toThrow(refusal("4 KB", "0 KB"));
    expect(readdirSync(local)).toEqual([]);
    expect(refused).toHaveLength(1);
  });

  it("lets a write through that fits in the work space left", async () => {
    const path = folder();
    useHomeWorkRoom({ left: () => 4096, refused: () => {} });
    await writeClientFile(join(path, "fits.txt"), "x".repeat(4096));
    expect(readFileSync(join(path, "fits.txt"), "utf8")).toHaveLength(4096);
    expect(homeWriteRefusal(0)).toBeNull();
    expect(homeWriteRefusal(Number.NaN)).toBeNull();
  });
});
