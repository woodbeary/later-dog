import { describe, expect, it } from "vitest";
import { boxHome, homeScript, machineEnv, machineExec, machineRead, machineWrite, readUsage, reapScript, withRoom } from "../src/box-machine";
import { boxRoute, placeIn, shardName } from "../src/box-routes";

type Call = { argv: string[]; options: { env?: Record<string, string>; user?: string; cwd?: string; stdin?: ReadableStream<Uint8Array> } };

function fakeExec(reply: { code: number; stdout?: string; stderr?: string }, calls: Call[] = []) {
  const stream = (text: string) => new Blob([text]).stream();
  return Object.assign((argv: string[], options: Call["options"]) => {
    calls.push({ argv, options });
    return Promise.resolve({ exitCode: Promise.resolve(reply.code), stdout: stream(reply.stdout ?? ""), stderr: stream(reply.stderr ?? ""), kill() {} });
  }, { calls }) as unknown as Container["exec"] & { calls: Call[] };
}

describe("a dog's machine on the personal box", () => {
  it("reads the machine paths for a dog", () => {
    expect(boxRoute("POST", "/v1/box/desktops/dog-1/exec")).toEqual({ op: "exec", dog: "dog-1" });
    expect(boxRoute("GET", "/v1/box/desktops/dog-1/process")).toEqual({ op: "process", dog: "dog-1" });
    expect(boxRoute("GET", "/v1/box/desktops/dog-1/files")).toEqual({ op: "readFile", dog: "dog-1" });
    expect(boxRoute("PUT", "/v1/box/desktops/dog-1/files")).toEqual({ op: "writeFile", dog: "dog-1" });
    expect(boxRoute("DELETE", "/v1/box/desktops/dog-1/files")).toEqual({ op: "method_not_allowed", allow: ["GET", "PUT"] });
    expect(boxRoute("POST", "/v1/box/desktops/dog-1/process")).toEqual({ op: "method_not_allowed", allow: ["GET"] });
  });

  it("runs every command as the dog user with that dog's own home on the box", async () => {
    const calls: Call[] = [];
    const answer = await machineExec(fakeExec({ code: 0, stdout: "hi\n" }, calls), "dog-1", { command: "echo hi", timeoutMs: 5_000 });
    expect(answer).toEqual({ status: 200, body: { exitCode: 0, stdout: "hi\n", stderr: "", timedOut: false } });
    expect(calls[0]!.argv.slice(0, 5)).toEqual(["timeout", "--kill-after=5", "5.000s", "bash", "-lc"]);
    expect(calls[0]!.argv[5]).toBe(withRoom("echo hi", 2));
    expect(withRoom("echo hi")).toMatch(/MemAvailable.*-lt 1048576 \] && \[ \$w -lt 120 \].*\necho hi$/s);
    expect(calls[0]!.options.user).toBe("1000:1000");
    expect(calls[0]!.options.cwd).toBe("/home/dog/box/dog-1/home");
    expect(calls[0]!.options.env).toMatchObject({ HOME: "/home/dog/box/dog-1/home", USER: "dog", LATERDOG_BOX_DOG: "dog-1" });
    expect(machineEnv("dog-2").HOME).toBe(boxHome("dog-2"));
    expect(homeScript("dog-1")).toBe("install -d -o 1000 -g 1000 -m 700 '/home/dog/box' '/home/dog/box/dog-1' '/home/dog/box/dog-1/home' && { [ -d /data ] || install -d -o 1000 -g 1000 -m 755 /data; }");
  });

  it("reads and writes files like a computer, refusing missing files and directories", async () => {
    expect((await machineRead(fakeExec({ code: 44 }), "dog-1", "/x")).status).toBe(404);
    const read = await machineRead(fakeExec({ code: 0, stdout: "abc" }), "dog-1", "/x");
    expect(new TextDecoder().decode(read.bytes)).toBe("abc");
    const calls: Call[] = [];
    expect((await machineWrite(fakeExec({ code: 0 }, calls), "dog-1", "/x/y", new Uint8Array([1, 2]))).status).toBe(200);
    expect(calls[0]!.argv.slice(-2)).toEqual(["laterdog-write", "/x/y"]);
    expect(calls[0]!.options.stdin).toBeDefined();
    expect((await machineWrite(fakeExec({ code: 48 }), "dog-1", "/x", new Uint8Array())).status).toBe(409);
  });

  it("keeps each dog on one box and opens another box once one is full", () => {
    let placement = { dogs: {} as Record<string, number> };
    const shards: number[] = [];
    for (const dog of ["a", "b", "c", "d", "e"]) {
      const placed = placeIn(placement, dog, 2);
      placement = placed.placement;
      shards.push(placed.shard);
    }
    expect(shards).toEqual([0, 0, 1, 1, 2]);
    expect(placeIn(placement, "c", 2).shard).toBe(1);
    expect(placeIn({ dogs: { a: 0, b: 1 } }, "z", 1).shard).toBe(2);
    const day = 24 * 60 * 60_000;
    const now = 100 * day;
    const quiet = { dogs: { gone: 0, live: 0 }, used: { gone: now - 15 * day, live: now - day } };
    expect(placeIn(quiet, "new", 2, now).shard).toBe(0);
    expect(placeIn({ dogs: { gone: 0, live: 0 }, used: { gone: now - day, live: now - day } }, "new", 2, now).shard).toBe(1);
    expect(placeIn(quiet, "live", 2, now)).toMatchObject({ shard: 0, changed: true });
    expect(placeIn({ dogs: { live: 0 }, used: { live: now - 60_000 } }, "live", 2, now).changed).toBe(false);
    expect(shardName("registry", 0)).toBe("box:registry");
    expect(shardName("registry", 3)).toBe("box:registry#3");
  });

  it("reads the box's load, processors, disk and process count", () => {
    expect(readUsage("1.52 0.80 0.40 3/310 999\n2\n/dev/vdb 16000000000 801767424 15017639936 6% /\n87\n")).toEqual({ load1: 1.52, cpus: 2, diskTotalBytes: 16000000000, diskUsedBytes: 801767424, processes: 87 });
    expect(readUsage("")).toEqual({});
  });

  it("reaps only the dog user's processes started before this box object, outside the desktops and itself", () => {
    const script = reapScript(1795964612.9);
    expect(script.startsWith("python3 - 1795964612 <<'LATERDOG_REAP'")).toBe(true);
    expect(script).toContain("uid==1000 and start<before and p not in mine and not under_agent(p)");
    expect(script).toContain("p!=1 and b'box-agent.mjs'");
    expect(script.trimEnd().endsWith("LATERDOG_REAP")).toBe(true);
  });
});
