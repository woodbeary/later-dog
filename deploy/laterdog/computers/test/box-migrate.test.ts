import { describe, expect, it } from "vitest";
import { countTar, detachedPack, inventoryRow, packScript, readPacked, retirementCheck, runPack, storedMatches, type MoveRecord } from "../src/box-migrate";
import { boxRequest, keptOpenJson } from "../src/box-routes";

const DAY = 24 * 60 * 60_000;

describe("moving a dog's browser profile to the box", () => {
  it("counts the days left on a computer's snapshot", () => {
    const now = Date.parse("2026-11-27T00:00:00Z");
    const row = inventoryRow({ id: "cmp_1", name: "Drawer", size: "standard", state: "sleeping", createdAt: "2026-10-01T00:00:00Z", lastActiveAt: "2026-11-01T00:00:00Z", snapshotAt: new Date(now - 26 * DAY).toISOString() }, null, now);
    expect(row).toMatchObject({ computer: "cmp_1", state: "sleeping", snapshotDaysLeft: 4, packaged: null });
    expect(inventoryRow({ id: "cmp_2", name: "x", size: "standard", state: "running", createdAt: "", lastActiveAt: "" }, null, now).snapshotDaysLeft).toBeNull();
  });

  it("packs the whole home in the box's layout, leaves caches and engine sign-ins out and counts sites by domain only", () => {
    const script = packScript("dog-1");
    expect(script).toContain("--transform 's,^,dog-1/home/,S'");
    expect(script).toContain("--transform 's,^dog-1/home/\\.config/chromium,dog-1/chromium,S'");
    expect(script).toContain("-path './.cache'");
    expect(script).toContain("-name 'node_modules'");
    expect(script).toContain("auth.json,.credentials.json,oauth_creds.json,acp_token.json");
    expect(script).toContain("select distinct host_key from cookies");
    expect(script).not.toMatch(/select[^\n]*value/);
    expect(script).toContain("--null -T /tmp/laterdog-box-move/list");
    expect(script).toContain("--hard-dereference");
  });

  it("reads what the computer reported and refuses anything partial", () => {
    const sha = "a".repeat(64);
    const report = `sha256 ${sha}\nbytes 1234\nfiles 3\ncontent 900\nlinks 1\nunreadable 0\nsignins 2\nleftout 5000\nsites 17\ncli .config/gh .npmrc\npart.000 part.001 `;
    expect(readPacked(report)).toEqual({ sha256: sha, bytes: 1234, files: 3, content: 900, links: 1, unreadable: 0, signins: 2, leftOut: 5000, sites: 17, cli: [".config/gh", ".npmrc"], parts: ["part.000", "part.001"], skipped: 0, skippedBytes: 0, freed: 0 });
    expect(readPacked(report.replace("sites 17", "sites 17\nskipped 4\nskippedbytes 9000\nfreed 77"))).toMatchObject({ skipped: 4, skippedBytes: 9000, freed: 77 });
    expect(readPacked("none\n")).toBe("none");
    expect(readPacked(report.replace(sha, "nope"))).toBeNull();
    expect(readPacked(report.replace("files 3\n", ""))).toBeNull();
    expect(readPacked(`sha256 ${sha}\nbytes 1\nfiles 0\ncontent 0\nlinks 0\n`)).toBeNull();
  });

  it("counts the files and bytes inside a stored package, long names included", async () => {
    const entries = [
      { name: "dog-1/home/Downloads/report.pdf", type: "0", body: new Uint8Array(1500).fill(7) },
      { name: `dog-1/home/${"deep/".repeat(30)}note.txt`, type: "0", body: new TextEncoder().encode("hello") },
      { name: "dog-1/home/link", type: "2", body: new Uint8Array(0) },
      { name: "dog-1/home/far-link", type: "2", body: new Uint8Array(0), linkTarget: `/opt/${"long/".repeat(30)}target` },
      { name: "dog-1/chromium/Default/Cookies", type: "0", body: new Uint8Array(0) },
    ];
    const counted = await countTar(gzip(tar(entries)), "dog-1");
    expect(counted).toEqual({ files: 3, content: 1505, links: 2, outside: 0 });
    expect(storedMatches({ files: 3, content: 1505, links: 2 } as never, counted)).toBe(true);
    expect(storedMatches({ files: 3, content: 1506, links: 2 } as never, counted)).toBe(false);
    expect((await countTar(gzip(tar([{ name: "other/x", type: "0", body: new Uint8Array(1) }])), "dog-1")).outside).toBe(1);
  });

  it("reports which computers could retire, with the copy's evidence, and never one that woke after its move or was never moved", () => {
    const now = Date.parse("2026-12-20T00:00:00Z");
    const view = (id: string, state: "sleeping" | "running", lastActiveAt: string) => ({ id, name: id, size: "standard" as const, state, createdAt: "2026-10-01T00:00:00Z", lastActiveAt });
    const record = (dog: string, computer: string, movedAt: string, extra: Partial<MoveRecord> = {}): MoveRecord => ({ dog, computer, movedAt, sha256: "x", bytes: 10, files: 4, content: 100, links: 0, unreadable: 0, signins: 1, leftOut: 50, sites: 2, cliLogins: [], stored: { files: 4, content: 100, links: 0, outside: 0 }, ...extra });
    const rows = retirementCheck([
      view("cmp_old", "sleeping", "2026-11-27T12:01:00Z"),
      view("cmp_woke", "sleeping", "2026-12-01T00:00:00Z"),
      view("cmp_recent", "sleeping", "2026-12-10T00:00:00Z"),
      view("cmp_awake", "running", "2026-11-27T10:00:00Z"),
      view("cmp_never", "sleeping", "2026-11-01T00:00:00Z"),
      view("cmp_short", "sleeping", "2026-11-27T10:00:00Z"),
      view("cmp_full", "sleeping", "2026-11-27T10:00:00Z"),
    ], [
      record("a", "cmp_old", "2026-11-27T12:00:00Z"),
      record("b", "cmp_woke", "2026-11-27T12:00:00Z"),
      record("c", "cmp_recent", "2026-12-15T00:00:00Z"),
      record("d", "cmp_awake", "2026-11-27T12:00:00Z"),
      record("e", "cmp_short", "2026-11-27T12:00:00Z", { stored: { files: 3, content: 90, links: 0, outside: 0 } }),
      record("f", "cmp_full", "2026-11-27T12:00:00Z", { skipped: 12, skippedBytes: 5 * 1048576 }),
    ], now);
    expect(rows.map((row) => [row.computer, row.retirable])).toEqual([["cmp_old", true], ["cmp_woke", false], ["cmp_recent", false], ["cmp_awake", false], ["cmp_never", false], ["cmp_short", false], ["cmp_full", false]]);
    expect(rows[6]).toMatchObject({ copiedComplete: false, reason: "12 of its files (5 MB) did not fit on its full disk to be packed, so they stay only on the computer." });
    expect(rows[0]).toMatchObject({ copiedComplete: true, untouchedSinceMove: true, copied: { files: 4, storedFiles: 4, bytes: 100, storedBytes: 100, signinsLeftWithKeeper: 1 } });
    expect(rows[1]).toMatchObject({ untouchedSinceMove: false, reason: expect.stringMatching(/woke after/) });
    expect(rows[4]?.reason).toMatch(/not been moved/);
    expect(rows[5]).toMatchObject({ copiedComplete: false, reason: expect.stringMatching(/does not match/) });
  });

  it("keeps a long move's answer open with spaces until the result is ready, so a caller's header wait never runs out", async () => {
    let finish!: (value: unknown) => void;
    const response = keptOpenJson(new Promise((resolve) => { finish = resolve; }), 5);
    expect(response.status).toBe(200);
    const reading = response.text();
    await new Promise((resolve) => setTimeout(resolve, 30));
    finish({ moved: { ok: true, files: 3 } });
    const text = await reading;
    expect(text.startsWith(" ")).toBe(true);
    expect(JSON.parse(text)).toEqual({ moved: { ok: true, files: 3 } });
  });

  it("only moves computers that belong to the caller", async () => {
    const never = new Proxy({}, { get() { throw new Error("reached"); } }) as never;
    const owner = { person: "registry", trial: false, operator: false, computers: async () => [], computer: () => never };
    const refused = await boxRequest({ op: "move", dog: "dog-1", computer: "cmp_other" }, new Request("https://x"), { boxes: { idFromName: () => "id", get: () => ({}) } as never, state: never }, owner);
    expect(refused.status).toBe(404);
  });
});


describe("packing a big computer", () => {
  it("packs in the background and waits for it, however long it takes", async () => {
    const commands: string[] = [];
    let polls = 0;
    const computer = {
      describe: async () => ({ ok: true as const, value: {} as never }),
      wake: async () => ({ ok: true as const, value: {} as never }),
      readFile: async () => ({ ok: true as const, value: new Uint8Array() }),
      exec: async (input: { command: string }) => {
        commands.push(input.command);
        if (input.command.includes("echo started")) return { ok: true as const, value: { exitCode: 0, stdout: "started\n", stderr: "", timedOut: false } };
        if (input.command.startsWith("cat /tmp/laterdog-box-pack/rc")) return { ok: true as const, value: { exitCode: 0, stdout: ++polls < 3 ? "" : "0\n", stderr: "", timedOut: false } };
        return { ok: true as const, value: { exitCode: 0, stdout: "sha256 x\nbytes 1\n<<laterdog-pack-err>>\nwarning", stderr: "", timedOut: false } };
      },
    };
    const waited: number[] = [];
    const packed = await runPack(computer, "dog-1", async (ms) => { waited.push(ms); });
    expect(packed).toEqual({ ok: true, exitCode: 0, stdout: "sha256 x\nbytes 1", stderr: "warning" });
    expect(polls).toBe(3);
    expect(waited).toEqual([15_000, 15_000, 15_000]);
    expect(commands[0]).toContain("nohup setsid bash -c 'bash /tmp/laterdog-box-pack/pack.sh");
    expect(detachedPack("dog-1")).toContain(packScript("dog-1"));
  });

  it("gives up after its limit instead of waiting forever", async () => {
    const computer = {
      describe: async () => ({ ok: true as const, value: {} as never }),
      wake: async () => ({ ok: true as const, value: {} as never }),
      readFile: async () => ({ ok: true as const, value: new Uint8Array() }),
      exec: async () => ({ ok: true as const, value: { exitCode: 0, stdout: "", stderr: "", timedOut: false } }),
    };
    const packed = await runPack(computer, "dog-1", async () => {}, 0);
    expect(packed).toMatchObject({ ok: false, code: "pack_timeout" });
  });
});

function tar(entries: Array<{ name: string; type: string; body: Uint8Array; linkTarget?: string }>): Uint8Array {
  const blocks: Uint8Array[] = [];
  const header = (name: string, type: string, size: number) => {
    const block = new Uint8Array(512);
    block.set(new TextEncoder().encode(name.slice(0, 99)), 0);
    block.set(new TextEncoder().encode(size.toString(8).padStart(11, "0")), 124);
    block[156] = type.charCodeAt(0);
    block.set(new TextEncoder().encode("ustar"), 257);
    return block;
  };
  const padded = (body: Uint8Array) => { const out = new Uint8Array(Math.ceil(body.length / 512) * 512); out.set(body); return out; };
  for (const entry of entries) {
    if (entry.linkTarget) {
      const target = new TextEncoder().encode(`${entry.linkTarget}\0`);
      blocks.push(header("././@LongLink", "K", target.length), padded(target));
    }
    if (entry.name.length > 99) {
      const long = new TextEncoder().encode(`${entry.name}\0`);
      blocks.push(header("././@LongLink", "L", long.length), padded(long));
    }
    blocks.push(header(entry.name, entry.type, entry.body.length), padded(entry.body));
  }
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((sum, block) => sum + block.length, 0));
  let at = 0;
  for (const block of blocks) { out.set(block, at); at += block.length; }
  return out;
}

function gzip(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
}
