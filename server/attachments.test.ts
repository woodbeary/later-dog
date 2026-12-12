import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { link, unlink } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, link: vi.fn(fs.link), unlink: vi.fn(fs.unlink) };
});
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, unlinkSync: vi.fn(fs.unlinkSync), writeFileSync: vi.fn(fs.writeFileSync) };
});
const realUnlink = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).unlink;
const realLink = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).link;
const realUnlinkSync = (await vi.importActual<typeof import("node:fs")>("node:fs")).unlinkSync;
const realWriteFileSync = (await vi.importActual<typeof import("node:fs")>("node:fs")).writeFileSync;
afterEach(() => {
  vi.mocked(unlink).mockReset().mockImplementation(realUnlink);
  vi.mocked(link).mockReset().mockImplementation(realLink);
  vi.mocked(unlinkSync).mockReset().mockImplementation(realUnlinkSync);
  vi.mocked(writeFileSync).mockReset().mockImplementation(realWriteFileSync);
});

const DATA_ROOT = mkdtempSync(join(tmpdir(), "laterdog-attachments-"));
process.env.LATERDOG_HOME = join(DATA_ROOT, "data");

const {
  ATTACHMENTS_DIR,
  ATTACHMENTS_MAX_BYTES,
  ATTACHMENT_PARTIAL_MAX_AGE_MS,
  FILE_MAX_BYTES,
  IMAGE_MAX_BYTES,
  __resetAttachmentAccountingForTests,
  cleanupStaleAttachmentPartials,
  deleteAttachment,
  extensionForMime,
  parseAudioRange,
  readAttachment,
  saveAudio,
  saveFile,
  saveImage,
  saveImageUpload,
  sharedFileName,
  validateAttachmentUploadId,
} = await import("./attachments.ts");
const { IMAGE_BYTES, spaceFrom, useHomeSpace } = await import("./laterdog/disk-budget.ts");
const { createSpaceEvents, useSpaceEvents } = await import("./laterdog/space-events.ts");

function resetDir() {
  rmSync(ATTACHMENTS_DIR, { recursive: true, force: true });
  __resetAttachmentAccountingForTests();
}

const UPLOAD_A = "11111111-1111-4111-8111-111111111111";
const UPLOAD_B = "22222222-2222-4222-8222-222222222222";

describe("extensionForMime", () => {
  it("maps the accepted image mimes to extensions", () => {
    expect(extensionForMime("image/png")).toBe(".png");
    expect(extensionForMime("image/jpeg")).toBe(".jpg");
    expect(extensionForMime("image/gif")).toBe(".gif");
    expect(extensionForMime("image/webp")).toBe(".webp");
  });

  it("tolerates parameters and casing", () => {
    expect(extensionForMime("Image/PNG; charset=binary")).toBe(".png");
    expect(extensionForMime("  image/webp  ")).toBe(".webp");
  });

  it("refuses everything else — including svg, which executes script", () => {
    expect(extensionForMime("image/svg+xml")).toBeNull();
    expect(extensionForMime("text/plain")).toBeNull();
    expect(extensionForMime(undefined)).toBeNull();
  });
});

describe("saveImage", () => {
  beforeEach(() => {
    resetDir();
  });
  afterEach(() => {
    resetDir();
  });

  it("persists bytes under the attachments dir with a generated name", () => {
    const saved = saveImage(Buffer.from("png-bytes"), "image/png");
    expect(saved.path.startsWith(ATTACHMENTS_DIR)).toBe(true);
    expect(saved.path.endsWith(".png")).toBe(true);
    expect(saved.bytes).toBe(9);
    expect(saved.mime).toBe("image/png");
    if (process.platform !== "win32") {
      expect(statSync(ATTACHMENTS_DIR).mode & 0o777).toBe(0o700);
      expect(statSync(saved.path).mode & 0o777).toBe(0o600);
    }
  });

  it("round-trips through readAttachment with the right mime", () => {
    const saved = saveImage(Buffer.from("gif!"), "image/gif");
    const name = saved.path.split(/[\\/]/).pop()!;
    const back = readAttachment(name);
    expect(back?.bytes.toString()).toBe("gif!");
    expect(back?.mime).toBe("image/gif");
  });

  it("rejects unsupported mimes, empty bodies, and oversize bodies", () => {
    expect(() => saveImage(Buffer.from("x"), "image/svg+xml")).toThrow(/unsupported image type/);
    expect(() => saveImage(Buffer.alloc(0), "image/png")).toThrow(/empty/);
    expect(() => saveImage(Buffer.alloc(IMAGE_MAX_BYTES + 1), "image/png")).toThrow(/exceeds/);
  });

  it("makes UUID-keyed image retries idempotent without changing legacy callers", () => {
    const first = saveImage(Buffer.from("same"), "image/png", UPLOAD_A);
    const retry = saveImage(Buffer.from("same"), "image/png", UPLOAD_A.toUpperCase());
    expect(retry).toEqual(first);
    expect(readdirSync(ATTACHMENTS_DIR).filter((name) => !name.startsWith("."))).toEqual([`${UPLOAD_A}.png`]);

    expect(() => saveImage(Buffer.from("different"), "image/png", UPLOAD_A)).toThrow(/different image bytes/);
    expect(() => saveImage(Buffer.from("same"), "image/jpeg", UPLOAD_A)).toThrow(/another content type/);

    const legacyOne = saveImage(Buffer.from("same"), "image/png");
    const legacyTwo = saveImage(Buffer.from("same"), "image/png");
    expect(legacyOne.path).not.toBe(legacyTwo.path);
  });

  it("validates upload IDs before they can become filenames", () => {
    expect(validateAttachmentUploadId(UPLOAD_A.toUpperCase())).toBe(UPLOAD_A);
    for (const value of ["", "short", "../../escape", `${UPLOAD_A}.png`, "00000000-0000-0000-0000-000000000000"]) {
      expect(() => validateAttachmentUploadId(value)).toThrow(/UUID/);
    }
  });
});

describe("saveAudio", () => {
  beforeEach(() => {
    resetDir();
  });
  afterEach(() => {
    resetDir();
  });

  it("persists an mp3 under the attachments dir with a generated name", () => {
    const saved = saveAudio(Buffer.from("mp3-bytes"), "audio/mpeg");
    expect(saved.path.startsWith(ATTACHMENTS_DIR)).toBe(true);
    expect(saved.path.endsWith(".mp3")).toBe(true);
    expect(saved.bytes).toBe(9);
    expect(saved.mime).toBe("audio/mpeg");
    if (process.platform !== "win32") expect(statSync(saved.path).mode & 0o777).toBe(0o600);
    expect(readFileSync(saved.path).toString()).toBe("mp3-bytes");
    expect(readdirSync(ATTACHMENTS_DIR)).toEqual([saved.path.split(/[\\/]/).pop()!]);
  });

  it("serves a saved note back through readAttachment as audio/mpeg", () => {
    const saved = saveAudio(Buffer.from("mp3-note!"), "audio/mpeg");
    const name = saved.path.split(/[\\/]/).pop()!;
    const back = readAttachment(name);
    expect(back?.bytes.toString()).toBe("mp3-note!");
    expect(back?.mime).toBe("audio/mpeg");
  });

  it("normalizes mime parameters and casing", () => {
    const saved = saveAudio(Buffer.from("x"), "Audio/MPEG; charset=binary");
    expect(saved.mime).toBe("audio/mpeg");
    expect(saved.path.endsWith(".mp3")).toBe(true);
  });

  it("rejects other audio mimes, empty bodies, and oversize bodies", () => {
    expect(() => saveAudio(Buffer.from("x"), "audio/wav")).toThrow(/unsupported audio type/);
    expect(() => saveAudio(Buffer.alloc(0), "audio/mpeg")).toThrow(/empty/);
    expect(() => saveAudio(Buffer.alloc(FILE_MAX_BYTES + 1), "audio/mpeg")).toThrow(/exceeds/);
  });

  it("rejects at the aggregate ceiling without leaving partials and releases its reservation", () => {
    const referenced = saveImage(Buffer.from("x"), "image/png");
    truncateSync(referenced.path, ATTACHMENTS_MAX_BYTES);
    __resetAttachmentAccountingForTests();

    try {
      saveAudio(Buffer.from("y"), "audio/mpeg");
      throw new Error("expected quota rejection");
    } catch (error) {
      expect(error).toMatchObject({ status: 507 });
      expect(error).toHaveProperty("message", expect.stringMatching(/storage is full/));
    }
    expect(readdirSync(ATTACHMENTS_DIR).every((name) => !name.endsWith(".partial"))).toBe(true);

    truncateSync(referenced.path, 4);
    __resetAttachmentAccountingForTests();
    const note = saveAudio(Buffer.from("note"), "audio/mpeg");
    expect(statSync(note.path).size).toBe(4);
  });

  it("cleans up its partial and reservation when the write fails", () => {
    vi.mocked(writeFileSync).mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    expect(() => saveAudio(Buffer.from("note"), "audio/mpeg")).toThrow(/disk full/);
    expect(readdirSync(ATTACHMENTS_DIR).every((name) => !name.endsWith(".partial"))).toBe(true);
    expect(() => saveAudio(Buffer.from("note"), "audio/mpeg")).not.toThrow();
  });
});

describe("aggregate attachment storage", () => {
  beforeEach(() => {
    resetDir();
  });
  afterEach(() => {
    resetDir();
  });

  it("rejects new data at the aggregate ceiling without pruning committed attachments", () => {
    const referenced = saveImage(Buffer.from("x"), "image/png");
    truncateSync(referenced.path, ATTACHMENTS_MAX_BYTES);
    __resetAttachmentAccountingForTests();

    try {
      saveImage(Buffer.from("y"), "image/png");
      throw new Error("expected quota rejection");
    } catch (error) {
      expect(error).toMatchObject({ status: 507 });
      expect(error).toHaveProperty("message", expect.stringMatching(/storage is full/));
    }
    expect(existsSync(referenced.path)).toBe(true);
    expect(statSync(referenced.path).size).toBe(ATTACHMENTS_MAX_BYTES);
    expect(readdirSync(ATTACHMENTS_DIR)).toEqual([referenced.path.split(/[\\/]/).pop()!]);
  });

  it("on the Cloud home refuses a file its work space cannot hold, says so plainly and notes the refusal, and never on a Mac", async () => {
    const GB = 1024 ** 3;
    const homeAt = (share: number) => spaceFrom({ at: 0, disk: { totalBytes: 19.2 * GB, freeBytes: share * 19.2 * GB }, systemBytes: IMAGE_BYTES, ownBytes: 0, saveSliceBytes: 0, saveCopyBytes: 0, pendingRestoreBytes: 0 });
    let space = homeAt(0.03);
    useHomeSpace({ read: () => space, last: () => space });
    const role = process.env.LATERDOG_CLOUD_ROLE;
    delete process.env.LATERDOG_CLOUD_ROLE;
    expect(() => saveImage(Buffer.from("on a Mac"), "image/png")).not.toThrow();
    process.env.LATERDOG_CLOUD_ROLE = "home";
    const noted: string[] = [];
    useSpaceEvents(createSpaceEvents({ file: "/home-health.log", read: () => null, append: (_file, line) => { noted.push(line); return false; } }));
    try {
      try {
        saveImage(Buffer.from("png-bytes"), "image/png");
        throw new Error("expected a full home to refuse");
      } catch (error) {
        expect(error).toMatchObject({ status: 507 });
        expect((error as Error).message).toMatch(/^the home's disk is nearly full: this file needs 1 KB and the home's work space has 0 KB left\. Free space in Storage, then send it again\.$/);
      }
      await expect(saveFile((async function* () { yield Buffer.from("four"); })(), "notes.txt", { expectedBytes: 4 })).rejects.toMatchObject({ status: 507 });
      expect(noted).toHaveLength(2);
      expect(noted[0]).toMatch(/^cloud home: space refused: an upload of 1 KB: the home's disk is nearly full/);
      expect(readdirSync(ATTACHMENTS_DIR).every((name) => !name.endsWith(".partial"))).toBe(true);
      space = homeAt(0.4);
      expect(() => saveImage(Buffer.from("png-bytes"), "image/png")).not.toThrow();
    } finally {
      useHomeSpace(null);
      useSpaceEvents(null);
      if (role === undefined) delete process.env.LATERDOG_CLOUD_ROLE;
      else process.env.LATERDOG_CLOUD_ROLE = role;
    }
  });

  it("counts concurrent reservations so uploads cannot race past the ceiling", async () => {
    const existing = saveImage(Buffer.from("x"), "image/png");
    truncateSync(existing.path, ATTACHMENTS_MAX_BYTES - 5);
    __resetAttachmentAccountingForTests();

    const first = saveFile((async function* () {
      yield Buffer.from("four");
    })(), "first.txt", { expectedBytes: 4 });

    expect(() => saveImage(Buffer.from("xx"), "image/png")).toThrow(/storage is full/);
    await expect(first).resolves.toMatchObject({ bytes: 4 });
  });

  it("lets an unknown-length stream use the exact space left below a reservation increment", async () => {
    const existing = saveImage(Buffer.from("x"), "image/png");
    truncateSync(existing.path, ATTACHMENTS_MAX_BYTES - 2);
    __resetAttachmentAccountingForTests();

    const saved = await saveFile((async function* () {
      yield Buffer.from("a");
    })(), "last-byte.txt");
    expect(saved.bytes).toBe(1);
    expect(() => saveImage(Buffer.from("b"), "image/png")).not.toThrow();
  });

  it("releases reservations and removes partials after failed uploads", async () => {
    const existing = saveImage(Buffer.from("x"), "image/png");
    truncateSync(existing.path, ATTACHMENTS_MAX_BYTES - 3);
    __resetAttachmentAccountingForTests();

    await expect(saveFile((async function* () {})(), "empty.txt", { expectedBytes: 3 }))
      .rejects.toThrow(/empty file/);
    expect(() => saveImage(Buffer.from("123"), "image/png")).not.toThrow();
    expect(readdirSync(ATTACHMENTS_DIR).every((name) => !name.endsWith(".partial"))).toBe(true);
  });

  it("cleans only stale upload partials, never committed or active-looking files", () => {
    saveImage(Buffer.from("kept"), "image/png", UPLOAD_A);
    const stale = `${ATTACHMENTS_DIR}/.laterdog-upload-${UPLOAD_A}-${UPLOAD_B}.partial`;
    const fresh = `${ATTACHMENTS_DIR}/.laterdog-upload-${UPLOAD_B}-${UPLOAD_A}.partial`;
    const unrelated = `${ATTACHMENTS_DIR}/notes.partial`;
    writeFileSync(stale, "stale");
    writeFileSync(fresh, "fresh");
    writeFileSync(unrelated, "not ours");
    const now = Date.now();
    const old = new Date(now - ATTACHMENT_PARTIAL_MAX_AGE_MS - 1_000);
    utimesSync(stale, old, old);

    expect(cleanupStaleAttachmentPartials(now)).toBe(1);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
    expect(existsSync(`${ATTACHMENTS_DIR}/${UPLOAD_A}.png`)).toBe(true);
  });

  it("counts fresh crash leftovers against quota, then reclaims them once a cleanup sweep runs", () => {
    const existing = saveImage(Buffer.from("x"), "image/png");
    truncateSync(existing.path, ATTACHMENTS_MAX_BYTES - 2);
    __resetAttachmentAccountingForTests();
    const orphan = `${ATTACHMENTS_DIR}/.laterdog-upload-${UPLOAD_A}-${UPLOAD_B}.partial`;
    writeFileSync(orphan, "xx");

    expect(() => saveImage(Buffer.from("y"), "image/png")).toThrow(/storage is full/);
    const old = new Date(Date.now() - ATTACHMENT_PARTIAL_MAX_AGE_MS - 1_000);
    utimesSync(orphan, old, old);
    expect(cleanupStaleAttachmentPartials()).toBe(1);
    expect(() => saveImage(Buffer.from("y"), "image/png")).not.toThrow();
    expect(existsSync(orphan)).toBe(false);
  });

  it("reclaims an inactive partial immediately when its upload ID retries", async () => {
    const existing = saveImage(Buffer.from("x"), "image/png");
    truncateSync(existing.path, ATTACHMENTS_MAX_BYTES - 3);
    __resetAttachmentAccountingForTests();
    const orphan = `${ATTACHMENTS_DIR}/.laterdog-upload-${UPLOAD_A}-${UPLOAD_B}.partial`;
    writeFileSync(orphan, "old");

    const saved = await saveFile((async function* () {
      yield Buffer.from("new");
    })(), "retry.txt", { uploadId: UPLOAD_A, expectedBytes: 3 });
    expect(saved.path.endsWith(`${UPLOAD_A}.txt`)).toBe(true);
    expect(existsSync(orphan)).toBe(false);
  });

  it("frees quota after deleteAttachment, without a rescan, for a file the cache already knows about", () => {
    const first = saveImage(Buffer.from("x"), "image/png");
    truncateSync(first.path, ATTACHMENTS_MAX_BYTES - 2);
    __resetAttachmentAccountingForTests();
    expect(() => saveImage(Buffer.from("yyy"), "image/png")).toThrow(/storage is full/);

    deleteAttachment(first.path);
    expect(existsSync(first.path)).toBe(false);
    const second = saveImage(Buffer.from("yyy"), "image/png");
    expect(second.bytes).toBe(3);
    expect(readdirSync(ATTACHMENTS_DIR)).toEqual([second.path.split(/[\\/]/).pop()!]);
  });

  it.each([1, 2])("counts a committed upload after %i partial-cleanup failures and an idempotent retry", async (failures) => {
    const existing = saveImage(Buffer.from("x"), "image/png");
    truncateSync(existing.path, ATTACHMENTS_MAX_BYTES - 3);
    __resetAttachmentAccountingForTests();
    const cleanupError = Object.assign(new Error("partial file is locked"), { code: "EPERM" });
    for (let attempt = 0; attempt < failures; attempt++) {
      vi.mocked(unlink).mockRejectedValueOnce(cleanupError);
    }
    const chunks = async function* () { yield Buffer.from("xx"); };

    await expect(saveFile(chunks(), "retry.txt", { uploadId: UPLOAD_A }))
      .rejects.toThrow("partial file is locked");
    expect(readFileSync(join(ATTACHMENTS_DIR, `${UPLOAD_A}.txt`), "utf8")).toBe("xx");
    expect(readdirSync(ATTACHMENTS_DIR).filter((name) => name.endsWith(".partial"))).toHaveLength(failures - 1);

    await expect(saveFile(chunks(), "retry.txt", { uploadId: UPLOAD_A }))
      .resolves.toMatchObject({ bytes: 2 });
    expect(readdirSync(ATTACHMENTS_DIR).some((name) => name.endsWith(".partial"))).toBe(false);
    expect(() => saveImage(Buffer.from("y"), "image/png")).not.toThrow();
    expect(() => saveImage(Buffer.from("z"), "image/png")).toThrow(/storage is full/);
  });

  it.each([1, 2])("counts an image after %i partial-cleanup failures and an idempotent retry", async (failures) => {
    const existing = saveImage(Buffer.from("x"), "image/png");
    truncateSync(existing.path, ATTACHMENTS_MAX_BYTES - 3);
    __resetAttachmentAccountingForTests();
    for (let attempt = 0; attempt < failures; attempt++) {
      vi.mocked(unlinkSync).mockImplementationOnce(() => {
        throw Object.assign(new Error("partial file is locked"), { code: "EPERM" });
      });
    }

    expect(() => saveImage(Buffer.from("xx"), "image/png", UPLOAD_A)).toThrow("partial file is locked");
    expect(readFileSync(join(ATTACHMENTS_DIR, `${UPLOAD_A}.png`), "utf8")).toBe("xx");
    expect(readdirSync(ATTACHMENTS_DIR).filter((name) => name.endsWith(".partial"))).toHaveLength(failures - 1);
    await expect(saveImageUpload(Buffer.from("xx"), "image/png", UPLOAD_A)).resolves.toMatchObject({ bytes: 2 });
    expect(readdirSync(ATTACHMENTS_DIR).some((name) => name.endsWith(".partial"))).toBe(false);
    expect(() => saveImage(Buffer.from("y"), "image/png")).not.toThrow();
    expect(() => saveImage(Buffer.from("z"), "image/png")).toThrow(/storage is full/);
  });

  it("does not count an in-flight commit twice when cleanup failure causes a rescan", async () => {
    const existing = saveImage(Buffer.from("x"), "image/png");
    truncateSync(existing.path, ATTACHMENTS_MAX_BYTES - 5);
    __resetAttachmentAccountingForTests();
    let markLinked!: () => void;
    let finishCommit!: () => void;
    const linked = new Promise<void>((resolve) => { markLinked = resolve; });
    const finishing = new Promise<void>((resolve) => { finishCommit = resolve; });
    vi.mocked(link).mockImplementationOnce(async (...args) => {
      await realLink(...args);
      markLinked();
      await finishing;
    });
    const pending = saveFile((async function* () { yield Buffer.from("xx"); })(), "pending.txt", {
      uploadId: UPLOAD_A, expectedBytes: 2,
    });
    try {
      await linked;
      for (let attempt = 0; attempt < 2; attempt++) {
        vi.mocked(unlinkSync).mockImplementationOnce(() => {
          throw Object.assign(new Error("partial file is locked"), { code: "EPERM" });
        });
      }
      expect(() => saveImage(Buffer.from("x"), "image/png", UPLOAD_B)).toThrow("partial file is locked");
      expect(() => saveImage(Buffer.from("y"), "image/png")).toThrow(/storage is full/);
    } finally {
      finishCommit();
      await pending;
    }
    await saveImageUpload(Buffer.from("x"), "image/png", UPLOAD_B);
    expect(() => saveImage(Buffer.from("yy"), "image/png")).not.toThrow();
    expect(() => saveImage(Buffer.from("z"), "image/png")).toThrow(/storage is full/);
  });

  it("initializes correctly on a fresh process against a directory that already has files", () => {
    mkdirSync(ATTACHMENTS_DIR, { recursive: true });
    const preexisting = join(ATTACHMENTS_DIR, "11111111-1111-4111-8111-111111111111.png");
    writeFileSync(preexisting, "x");
    truncateSync(preexisting, ATTACHMENTS_MAX_BYTES - 2);

    expect(() => saveImage(Buffer.from("yyy"), "image/png")).toThrow(/storage is full/);
    expect(() => saveImage(Buffer.from("y"), "image/png")).not.toThrow();
  });
});

describe("readAttachment name lock", () => {
  beforeEach(() => {
    resetDir();
  });
  afterEach(() => {
    resetDir();
  });

  it("refuses traversal, dotfiles, and names the saver never writes", () => {
    expect(readAttachment("..%2F..%2Fconfig.json")).toBeNull();
    expect(readAttachment(".env")).toBeNull();
    expect(readAttachment("a/b.png")).toBeNull();
    expect(readAttachment("no-extension")).toBeNull();
    expect(readAttachment("uuid.jpeg")).toBeNull();
    expect(readAttachment("note.wav")).toBeNull();
  });
});

describe("parseAudioRange", () => {
  const SIZE = 1000;

  it("parses bounded, open-ended, and suffix ranges", () => {
    expect(parseAudioRange("bytes=0-499", SIZE)).toEqual({ kind: "range", start: 0, end: 499 });
    expect(parseAudioRange("bytes=500-999", SIZE)).toEqual({ kind: "range", start: 500, end: 999 });
    expect(parseAudioRange("bytes=400-", SIZE)).toEqual({ kind: "range", start: 400, end: 999 });
    expect(parseAudioRange("bytes=-100", SIZE)).toEqual({ kind: "range", start: 900, end: 999 });
    expect(parseAudioRange("bytes=-9999", SIZE)).toEqual({ kind: "range", start: 0, end: 999 });
  });

  it("clamps an end past EOF to the last byte", () => {
    expect(parseAudioRange("bytes=990-5000", SIZE)).toEqual({ kind: "range", start: 990, end: 999 });
  });

  it("answers unsatisfiable for a start at or past EOF and a zero suffix", () => {
    expect(parseAudioRange("bytes=1000-", SIZE)).toEqual({ kind: "unsatisfiable" });
    expect(parseAudioRange("bytes=1000-1200", SIZE)).toEqual({ kind: "unsatisfiable" });
    expect(parseAudioRange("bytes=-0", SIZE)).toEqual({ kind: "unsatisfiable" });
    expect(parseAudioRange("bytes=0-", 0)).toEqual({ kind: "unsatisfiable" });
  });

  it("ignores absent, malformed, multi-range, and non-bytes headers", () => {
    expect(parseAudioRange(undefined, SIZE)).toEqual({ kind: "none" });
    expect(parseAudioRange("", SIZE)).toEqual({ kind: "none" });
    expect(parseAudioRange("bytes=-", SIZE)).toEqual({ kind: "none" });
    expect(parseAudioRange("bytes=0-99,200-299", SIZE)).toEqual({ kind: "none" });
    expect(parseAudioRange("bytes=a-b", SIZE)).toEqual({ kind: "none" });
    expect(parseAudioRange("bytes=99-0", SIZE)).toEqual({ kind: "none" });
    expect(parseAudioRange("bytes=0 - 99", SIZE)).toEqual({ kind: "none" });
    expect(parseAudioRange("chunks=0-99", SIZE)).toEqual({ kind: "none" });
    expect(parseAudioRange("  bytes=0-99  ", SIZE)).toEqual({ kind: "range", start: 0, end: 99 });
  });

  it("distinguishes an empty suffix from a zero suffix", () => {
    expect(parseAudioRange("bytes=-", SIZE)).toEqual({ kind: "none" });
    expect(parseAudioRange("bytes=-0", SIZE)).toEqual({ kind: "unsatisfiable" });
  });
});

describe("shared files", () => {
  beforeEach(() => {
    resetDir();
  });
  afterEach(() => {
    resetDir();
  });

  it("names a shared file by its own name and keeps a plain extension, lowercased", () => {
    expect(sharedFileName("  Quarterly: report.exe  ")).toEqual({ name: "Quarterly_ report.exe", extension: "exe" });
    expect(sharedFileName("Clip.MOV")).toEqual({ name: "Clip.mov", extension: "mov" });
    expect(sharedFileName("site.tar.gz")).toEqual({ name: "site.tar.gz", extension: "gz" });
    expect(sharedFileName("Makefile")).toEqual({ name: "Makefile", extension: null });
    expect(sharedFileName(".env")).toEqual({ name: "env", extension: null });
    expect(sharedFileName("notes.final draft")).toEqual({ name: "notes.final draft", extension: null });
    expect(sharedFileName("dump.abcdefghijklmnopq")).toEqual({ name: "dump.abcdefghijklmnopq", extension: null });
    expect(sharedFileName("summary.txt", "/work/out/report.py")).toEqual({ name: "summary.py", extension: "py" });
    expect(sharedFileName("summary", "/work/out/Makefile")).toEqual({ name: "summary", extension: null });
    expect(() => sharedFileName("../../secret.txt")).toThrow(/filename, not a path/);
    expect(() => sharedFileName("..\\..\\secret.txt")).toThrow(/filename, not a path/);
    expect(() => sharedFileName("..%2F..%2Fsecret.txt")).toThrow(/filename, not a path/);
    expect(() => sharedFileName("  ")).toThrow(/name is required/);
    expect(() => sharedFileName("...")).toThrow(/visible characters/);
  });

  it.each([
    ["model.stl", ".stl", "application/octet-stream"],
    ["notes.sqlite", ".sqlite", "application/octet-stream"],
    ["Trip.MOV", ".mov", "video/quicktime"],
    ["build.py", ".py", "application/octet-stream"],
    ["book.epub", ".epub", "application/octet-stream"],
    ["Deck.key", ".key", "application/vnd.apple.keynote"],
  ])("stores %s under its own name, typed by that name", async (name, suffix, mime) => {
    const saved = await saveFile((async function* () { yield Buffer.from("file bytes"); })(), name, { uploadId: UPLOAD_A });
    expect(saved).toMatchObject({ name: `${name.slice(0, -suffix.length)}${suffix}`, mime, bytes: 10 });
    expect(saved.path).toBe(join(ATTACHMENTS_DIR, `${UPLOAD_A}${suffix}`));
    expect(readFileSync(saved.path, "utf8")).toBe("file bytes");
  });

  it.each(["page.html", "logo.svg", "app.js"])("stores %s as a plain download, never as a page", async (name) => {
    const saved = await saveFile((async function* () { yield Buffer.from("<script>alert(1)</script>"); })(), name);
    expect(saved.name).toBe(name);
    expect(saved.mime).toBe("application/octet-stream");
  });

  it("stores a name with no extension bare and finds it again by upload ID", async () => {
    const chunks = async function* () { yield Buffer.from("all: build"); };
    const first = await saveFile(chunks(), "Makefile", { uploadId: UPLOAD_A });
    expect(first).toMatchObject({ name: "Makefile", mime: "application/octet-stream", bytes: 10 });
    expect(first.path).toBe(join(ATTACHMENTS_DIR, UPLOAD_A));
    await expect(saveFile(chunks(), "Makefile", { uploadId: UPLOAD_A })).resolves.toMatchObject({ path: first.path });
    await expect(saveFile((async function* () { yield Buffer.from("other"); })(), "Makefile", { uploadId: UPLOAD_A }))
      .rejects.toMatchObject({ status: 409, message: "uploadId was already used for different file bytes" });
    await expect(saveFile(chunks(), "Makefile.txt", { uploadId: UPLOAD_A }))
      .rejects.toMatchObject({ status: 409, message: "uploadId was already used for another content type" });
    expect(readdirSync(ATTACHMENTS_DIR)).toEqual([UPLOAD_A]);
  });

  it("retries an upload of an unknown type by its ID, and refuses other bytes or another type", async () => {
    const chunks = async function* () { yield Buffer.from("solid model"); };
    const first = await saveFile(chunks(), "model.stl", { uploadId: UPLOAD_A, expectedBytes: 11 });
    const again = await saveFile(chunks(), "model.stl", { uploadId: UPLOAD_A, expectedBytes: 11 });
    expect(again.path).toBe(first.path);
    await expect(saveFile((async function* () { yield Buffer.from("other model"); })(), "model.stl", { uploadId: UPLOAD_A }))
      .rejects.toMatchObject({ status: 409, message: "uploadId was already used for different file bytes" });
    await expect(saveFile(chunks(), "model.obj", { uploadId: UPLOAD_A }))
      .rejects.toMatchObject({ status: 409, message: "uploadId was already used for another content type" });
    await expect(saveFile(chunks(), "model", { uploadId: UPLOAD_A }))
      .rejects.toMatchObject({ status: 409, message: "uploadId was already used for another content type" });
    expect(() => saveImage(Buffer.from("png"), "image/png", UPLOAD_A)).toThrow("uploadId was already used for another content type");
    expect(readdirSync(ATTACHMENTS_DIR)).toEqual([`${UPLOAD_A}.stl`]);
    expect(readFileSync(first.path, "utf8")).toBe("solid model");
  });

  it("does not take another file for this upload when its name only starts with the upload ID", async () => {
    mkdirSync(ATTACHMENTS_DIR, { recursive: true });
    writeFileSync(join(ATTACHMENTS_DIR, `${UPLOAD_B}-copy.stl`), "not an upload");
    const saved = await saveFile((async function* () { yield Buffer.from("second"); })(), "notes", { uploadId: UPLOAD_B });
    expect(saved.path).toBe(join(ATTACHMENTS_DIR, UPLOAD_B));
  });

  it("still refuses a path for a name and an empty file, whatever the type", async () => {
    await expect(saveFile((async function* () { yield Buffer.from("x"); })(), "../../secret.py"))
      .rejects.toMatchObject({ status: 400, message: "name must be a filename, not a path" });
    await expect(saveFile((async function* () { yield Buffer.from("x"); })(), "..%2Fsecret.stl"))
      .rejects.toMatchObject({ status: 400, message: "name must be a filename, not a path" });
    await expect(saveFile((async function* () {})(), "data.sqlite", { uploadId: UPLOAD_A }))
      .rejects.toMatchObject({ status: 400, message: "empty file" });
    expect(readdirSync(ATTACHMENTS_DIR)).toEqual([]);
  });

  it("streams a file under a generated name with private permissions", async () => {
    async function* chunks() {
      yield Buffer.from("first ");
      yield Buffer.from("second");
    }
    const saved = await saveFile(chunks(), "Meeting notes.md");
    expect(saved.name).toBe("Meeting notes.md");
    expect(saved.mime).toBe("text/markdown");
    expect(saved.bytes).toBe(12);
    expect(saved.path.startsWith(ATTACHMENTS_DIR)).toBe(true);
    expect(saved.path).toMatch(/[0-9a-f-]+\.md$/);
    expect(readFileSync(saved.path, "utf8")).toBe("first second");
    if (process.platform !== "win32") {
      expect(statSync(ATTACHMENTS_DIR).mode & 0o777).toBe(0o700);
      expect(statSync(saved.path).mode & 0o777).toBe(0o600);
    }
  });

  it.each([
    ["Research.zip", ".zip", "application/zip"],
    ["Research.7z", ".7z", "application/x-7z-compressed"],
    ["Research.rar", ".rar", "application/vnd.rar"],
    ["Research.tar", ".tar", "application/x-tar"],
    ["Research.tar.gz", ".gz", "application/gzip"],
    ["Research.tgz", ".tgz", "application/gzip"],
  ])("stores the archive %s under its own name", async (name, extension, mime) => {
    const saved = await saveFile((async function* () { yield Buffer.from("PK archive bytes"); })(), name);
    expect(saved.name).toBe(name);
    expect(saved.mime).toBe(mime);
    expect(saved.path.endsWith(extension)).toBe(true);
    expect(readFileSync(saved.path, "utf8")).toBe("PK archive bytes");
  });

  it("takes a file larger than the old 25 MB cap, up to the file limit", async () => {
    const size = 55 * 1024 * 1024;
    expect(size).toBeLessThan(FILE_MAX_BYTES);
    async function* chunks() {
      for (let sent = 0; sent < size; sent += 5 * 1024 * 1024) yield Buffer.alloc(5 * 1024 * 1024, 1);
    }
    const saved = await saveFile(chunks(), "Research.zip", { expectedBytes: size });
    expect(saved.bytes).toBe(size);
    expect(statSync(saved.path).size).toBe(size);
  });

  it.each([
    [".opus", "audio/opus"], [".ogg", "audio/ogg"],
    [".mp3", "audio/mpeg"], [".m4a", "audio/mp4"],
    [".wav", "audio/wav"], [".aac", "audio/aac"],
    [".flac", "audio/flac"], [".oga", "audio/ogg"],
  ])("stores %s audio privately and retries without duplicating it", async (extension, mime) => {
    const bytes = Buffer.from([0, 255, 1, 128, 79, 103, 103, 83]);
    const chunks = async function* () { yield bytes.subarray(0, 3); yield bytes.subarray(3); };
    const first = await saveFile(chunks(), `Voice note${extension}`, { uploadId: UPLOAD_A });
    const again = await saveFile(chunks(), `Voice note${extension}`, { uploadId: UPLOAD_A });
    expect(again.path).toBe(first.path);
    expect(first.path).toBe(join(ATTACHMENTS_DIR, `${UPLOAD_A}${extension}`));
    expect(first.name).toBe(`Voice note${extension}`);
    expect(first.mime).toBe(mime);
    expect(readFileSync(first.path)).toEqual(bytes);
    if (process.platform !== "win32") expect(statSync(first.path).mode & 0o777).toBe(0o600);
    expect(readdirSync(ATTACHMENTS_DIR)).toEqual([`${UPLOAD_A}${extension}`]);
  });

  it("rejects empty and oversized streams without leaving partial files", async () => {
    await expect(saveFile((async function* () {})(), "empty.txt")).rejects.toThrow(/empty file/);
    expect(readdirSync(ATTACHMENTS_DIR)).toEqual([]);

    async function* tooLarge() {
      yield Buffer.from("partial");
      yield Buffer.alloc(FILE_MAX_BYTES);
    }
    await expect(saveFile(tooLarge(), "large.pdf")).rejects.toMatchObject({ status: 413 });
    expect(readdirSync(ATTACHMENTS_DIR)).toEqual([]);
  });

  it("deduplicates concurrent and later file retries by upload ID", async () => {
    const makeChunks = async function* () {
      yield Buffer.from("same ");
      await Promise.resolve();
      yield Buffer.from("document");
    };
    const [first, concurrentRetry] = await Promise.all([
      saveFile(makeChunks(), "Report.pdf", { uploadId: UPLOAD_A, expectedBytes: 13 }),
      saveFile(makeChunks(), "Report.pdf", { uploadId: UPLOAD_A, expectedBytes: 13 }),
    ]);
    expect(concurrentRetry.path).toBe(first.path);
    expect(readFileSync(first.path, "utf8")).toBe("same document");
    expect(readdirSync(ATTACHMENTS_DIR)).toEqual([`${UPLOAD_A}.pdf`]);

    await expect(saveFile((async function* () {
      yield Buffer.from("other bytes");
    })(), "Report.pdf", { uploadId: UPLOAD_A }))
      .rejects.toMatchObject({ status: 409 });
    expect(readFileSync(first.path, "utf8")).toBe("same document");
  });

  it("serializes the upload ID namespace across image and document routes", async () => {
    let started!: () => void;
    let finish!: () => void;
    const didStart = new Promise<void>((resolve) => { started = resolve; });
    const mayFinish = new Promise<void>((resolve) => { finish = resolve; });
    const document = saveFile((async function* () {
      yield Buffer.from("first");
      started();
      await mayFinish;
      yield Buffer.from("second");
    })(), "race.pdf", { uploadId: UPLOAD_A, expectedBytes: 11 });

    await didStart;
    const image = saveImageUpload(Buffer.from("image"), "image/png", UPLOAD_A);
    finish();
    await expect(document).resolves.toMatchObject({ bytes: 11 });
    await expect(image).rejects.toMatchObject({ status: 409 });
    expect(readdirSync(ATTACHMENTS_DIR)).toEqual([`${UPLOAD_A}.pdf`]);
  });
});
