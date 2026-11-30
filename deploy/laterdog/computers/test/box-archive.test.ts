import { beforeAll, describe, expect, it } from "vitest";
import { ARCHIVE_DIR, archivePart, archiveRoom, archiveScript, detachedArchive, awake, moveProfile, moveRecordKey, retirementCheck, runArchive, storedPackages, type MovableComputer, type MoveRecord } from "../src/box-migrate";
import { bootLimit, PATIENT_BOOT_MS } from "../src/boot-limit";
import { profileKey } from "../src/box-routes";

beforeAll(() => {
  const webCrypto = (globalThis as unknown as { crypto: { DigestStream?: unknown } }).crypto;
  if (webCrypto.DigestStream) return;
  webCrypto.DigestStream = class extends WritableStream<Uint8Array> {
    digest: Promise<ArrayBuffer>;
    constructor() {
      const chunks: Uint8Array[] = [];
      let done!: (value: ArrayBuffer) => void;
      const digest = new Promise<ArrayBuffer>((resolve) => { done = resolve; });
      super({ write(chunk) { chunks.push(new Uint8Array(chunk)); }, async close() { done(await crypto.subtle.digest("SHA-256", joined(chunks))); } });
      this.digest = digest;
    }
  };
});

const ok = <T>(value: T) => ({ ok: true as const, value });
const ran = (stdout: string, exitCode = 0) => ok({ exitCode, stdout, stderr: "", timedOut: false });

describe("copying an already moved computer whole", () => {
  it("reads the home as root, never leaves a file out for space, and hands parts over as it packs", () => {
    const script = archiveScript("dog-1");
    expect(script).toContain("sudo -n true 2>/dev/null && as=(sudo -n)");
    expect(script).toContain(`"\${as[@]}" tar -cz`);
    expect(script).toContain(`'auth.json,.credentials.json,oauth_creds.json,acp_token.json' 0 > ${ARCHIVE_DIR}/counts`);
    expect(script).toContain(`split -b ${15 * 1024 * 1024} -d -a 4 --filter='bash ${ARCHIVE_DIR}/hold' - part.`);
    expect(script).toContain("-ge 3 ]; do sleep 1");
    expect(script).toContain("--transform 's,^,dog-1/home/,S'");
    expect(script).not.toContain("rm -rf \"$c\"");
  });

  it("on a full disk keeps its work files in memory, clears only caches it never copies, and stops an earlier run first", () => {
    const room = archiveRoom();
    expect(room).toContain('kill -- -"$(cat /tmp/laterdog-box-archive-run/pid)"');
    expect(room).toContain(`-lt ${512 * 1024 * 1024} ]; then for c in "$HOME/.cache" "$HOME/.npm/_cacache"; do rm -rf "$c"; done`);
    expect(room).toContain("ln -sfn /dev/shm/laterdog-box-archive /tmp/laterdog-box-archive");
    expect(detachedArchive("dog-1").indexOf(room)).toBe(0);
    expect(detachedArchive("dog-1")).toContain("echo $$ > /tmp/laterdog-box-archive-run/pid");
    expect(archiveScript("dog-1")).toContain(`mkdir -p ${ARCHIVE_DIR} && rm -rf ${ARCHIVE_DIR}/*`);
  });

  it("uploads each part in order as it appears, removes it from the computer, and stops when the packing ends", async () => {
    const appearing = [["part.0000"], ["part.0000", "part.0001"], [], ["part.0002"]];
    let look = 0;
    const removed: string[] = [];
    const uploaded: Array<[number, string]> = [];
    const computer: MovableComputer = {
      describe: async () => ok({} as never),
      wake: async () => ok({} as never),
      readFile: async (path) => ok(new TextEncoder().encode(path.split("/").pop()!)),
      exec: async ({ command }) => {
        if (command.includes("echo started")) return ran("started\n");
        if (command.startsWith("rc=$(cat")) {
          const now = appearing[look] ?? [];
          const rc = look >= appearing.length - 1 ? "0" : "";
          look += 1;
          return ran(`${now.filter((name) => !removed.includes(name)).join("\n")}\nrc ${rc}\n`);
        }
        if (command.startsWith("rm -f")) { removed.push(command.split("/").pop()!); return ran(""); }
        return ran("sha256 x\nparts\n<<laterdog-pack-err>>\n");
      },
    };
    const result = await runArchive(computer, "dog-1", async (index, bytes) => { uploaded.push([index, new TextDecoder().decode(bytes)]); }, async () => {});
    expect(result).toMatchObject({ ok: true, exitCode: 0, uploaded: 3 });
    expect(uploaded).toEqual([[0, "part.0000"], [1, "part.0001"], [2, "part.0002"]]);
    expect(removed).toEqual(["part.0000", "part.0001", "part.0002"]);
  });

  it("gives up after its limit instead of waiting forever", async () => {
    const computer: MovableComputer = {
      describe: async () => ok({} as never), wake: async () => ok({} as never), readFile: async () => ok(new Uint8Array()),
      exec: async ({ command }) => ran(command.includes("echo started") ? "started\n" : "rc \n"),
    };
    expect(await runArchive(computer, "dog-1", async () => {}, async () => {}, 0)).toMatchObject({ ok: false, code: "pack_timeout" });
  });

  it("wakes a computer that failed to start, with a patient start, only when copying it again", async () => {
    const wakes: unknown[] = [];
    let state = "error";
    const computer: MovableComputer = {
      describe: async () => ok({ state } as never),
      wake: async (input) => { wakes.push(input); state = "running"; return ok({} as never); },
      readFile: async () => ok(new Uint8Array()), exec: async () => ran(""),
    };
    expect(await awake(computer, 30, false, async () => {})).toBe(false);
    expect(wakes).toEqual([]);
    expect(await awake(computer, 60_000, true, async () => {})).toBe(true);
    expect(wakes).toEqual([{ patientBoot: true }]);
    expect(bootLimit({ bootWaitMs: PATIENT_BOOT_MS })).toBe(30 * 60_000);
    expect(bootLimit({})).toBe(5 * 60_000);
  });

  it("puts a second copy in its own archive and leaves the dog's live box package alone", async () => {
    const package_ = gzipBytes(tar([
      { name: "dog-1/home/notes.txt", body: new Uint8Array(700).fill(3) },
      { name: "dog-1/home/big.bin", body: new Uint8Array(20_000).fill(9) },
    ]));
    const bytes = await package_;
    const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const half = Math.ceil(bytes.length / 2);
    const pieces = [bytes.slice(0, half), bytes.slice(half)];
    const bucket = memoryBucket();
    const live = new TextEncoder().encode("the box's newer state");
    await bucket.put(profileKey("person", "dog-1"), live, { customMetadata: { sha256: "b".repeat(64) } });
    await bucket.put(moveRecordKey("person", "cmp_1"), "{}");
    let look = 0;
    const gone = new Set<string>();
    const computer: MovableComputer = {
      describe: async () => ok({ state: "running" } as never),
      wake: async () => ok({} as never),
      readFile: async (path) => ok(pieces[Number(path.slice(-4))]!),
      exec: async ({ command }) => {
        if (command.includes("echo started")) return ran("started\n");
        if (command.startsWith("rc=$(cat")) {
          look += 1;
          const names = look === 1 ? [archivePart(0), archivePart(1)] : [];
          return ran(`${names.filter((name) => !gone.has(name)).join("\n")}\nrc ${look === 1 ? "" : "0"}\n`);
        }
        if (command.startsWith("rm -f")) { gone.add(command.split("/").pop()!); return ran(""); }
        if (command.startsWith("cat /tmp/laterdog-box-archive-run/out")) return ran(`sha256 ${sha}\nbytes ${bytes.length}\nfiles 2\ncontent 20700\nlinks 0\nunreadable 0\nsignins 0\nskipped 0\nskippedbytes 0\nleftout 0\nsites 0\ncli \npart.0000 part.0001 \n<<laterdog-pack-err>>\n`);
        return ran("");
      },
    };
    const moved = await moveProfile({ computer, computerId: "cmp_1", dog: "dog-1", person: "person", bucket: bucket as never, wait: async () => {} });
    expect(moved).toMatchObject({ ok: true, files: 2, content: 20700, key: "box/person/archives/cmp_1.tgz", stored: { files: 2, content: 20700, outside: 0 } });
    expect(new TextDecoder().decode(bucket.objects.get(profileKey("person", "dog-1"))!.body)).toBe("the box's newer state");
    expect(bucket.objects.get("box/person/archives/cmp_1.tgz")!.body).toEqual(bytes);
    const record = JSON.parse(new TextDecoder().decode(bucket.objects.get("box/person/moves/cmp_1.archive.json")!.body)) as MoveRecord;
    const packages = await storedPackages(bucket as never, "person", [record]);
    expect(packages.get("cmp_1")).toEqual({ key: "box/person/archives/cmp_1.tgz", bytes: bytes.length, sha256: null, matches: true });
    const rows = retirementCheck([{ id: "cmp_1", name: "cmp_1", size: "standard", state: "sleeping", createdAt: "", lastActiveAt: new Date(Date.parse(record.movedAt) - 1000).toISOString() }], [record], Date.now(), packages);
    expect(rows[0]).toMatchObject({ copiedComplete: true, untouchedSinceMove: true, package: { matches: true } });
  });
});

function memoryBucket() {
  const objects = new Map<string, { body: Uint8Array; customMetadata?: Record<string, string> }>();
  const toBytes = async (value: unknown): Promise<Uint8Array> => typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value as Uint8Array);
  return {
    objects,
    async head(key: string) { const found = objects.get(key); return found ? { size: found.body.length, customMetadata: found.customMetadata } : null; },
    async get(key: string) { const found = objects.get(key); return found ? { size: found.body.length, customMetadata: found.customMetadata, body: new Blob([found.body]).stream() } : null; },
    async put(key: string, value: unknown, options?: { customMetadata?: Record<string, string> }) { objects.set(key, { body: await toBytes(value), customMetadata: options?.customMetadata }); },
    async delete(key: string) { objects.delete(key); },
    async createMultipartUpload(key: string, options?: { customMetadata?: Record<string, string> }) {
      const parts = new Map<number, Uint8Array>();
      return {
        async uploadPart(number: number, value: Uint8Array) { parts.set(number, new Uint8Array(value)); return { partNumber: number, etag: String(number) }; },
        async complete(done: Array<{ partNumber: number }>) { objects.set(key, { body: joined(done.map((part) => parts.get(part.partNumber)!)), customMetadata: options?.customMetadata }); },
        async abort() {},
      };
    },
  };
}

function tar(entries: Array<{ name: string; body: Uint8Array }>): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const entry of entries) {
    const header = new Uint8Array(512);
    header.set(new TextEncoder().encode(entry.name), 0);
    header.set(new TextEncoder().encode(entry.body.length.toString(8).padStart(11, "0")), 124);
    header[156] = "0".charCodeAt(0);
    header.set(new TextEncoder().encode("ustar"), 257);
    const padded = new Uint8Array(Math.ceil(entry.body.length / 512) * 512);
    padded.set(entry.body);
    blocks.push(header, padded);
  }
  blocks.push(new Uint8Array(1024));
  return joined(blocks);
}

function joined(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
  return out;
}

async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
}
