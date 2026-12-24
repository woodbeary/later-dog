import { describe, expect, it } from "vitest";
import { COMMAND_SHELL_LEVEL, ENTER_DOG, FIRST_DOG_UID, LAST_DOG_UID, boxHome, codexGuardScript, dogExec, dogNetwork, homeScript, machineEnv, machineExec, machineRead, machineWrite, readUsage, reapScript, streamRoot, userFor, withRoom, type BoxDog } from "../src/box-machine";
import { flushDogWorkFoldersScript } from "../src/box-place-clean";
import { boxRoute, placeIn, shardName } from "../src/box-routes";
import { readContainerFile } from "./container-file";

type Call = { argv: string[]; options: { env?: Record<string, string>; user?: string; cwd?: string; stdin?: ReadableStream<Uint8Array> } };

function fakeExec(reply: { code: number; stdout?: string; stderr?: string }, calls: Call[] = []) {
  const stream = (text: string) => new Blob([text]).stream();
  return Object.assign((argv: string[], options: Call["options"]) => {
    calls.push({ argv, options });
    return Promise.resolve({ exitCode: Promise.resolve(reply.code), stdout: stream(reply.stdout ?? ""), stderr: stream(reply.stderr ?? ""), kill() {} });
  }, { calls }) as unknown as Container["exec"] & { calls: Call[] };
}

const DOG1: BoxDog = { name: "dog-1", uid: 30001 };
const DOG2: BoxDog = { name: "dog-2", uid: 30002 };

describe("a dog's machine on the personal box", () => {
  it("reads the machine paths for a dog", () => {
    expect(boxRoute("POST", "/v1/box/desktops/dog-1/exec")).toEqual({ op: "exec", dog: "dog-1" });
    expect(boxRoute("GET", "/v1/box/desktops/dog-1/process")).toEqual({ op: "process", dog: "dog-1" });
    expect(boxRoute("GET", "/v1/box/desktops/dog-1/files")).toEqual({ op: "readFile", dog: "dog-1" });
    expect(boxRoute("PUT", "/v1/box/desktops/dog-1/files")).toEqual({ op: "writeFile", dog: "dog-1" });
    expect(boxRoute("DELETE", "/v1/box/desktops/dog-1/files")).toEqual({ op: "method_not_allowed", allow: ["GET", "PUT"] });
    expect(boxRoute("POST", "/v1/box/desktops/dog-1/process")).toEqual({ op: "method_not_allowed", allow: ["GET"] });
  });

  it("runs every command as that dog's own user, inside its own view of the box, never as the shared dog user", async () => {
    const calls: Call[] = [];
    const answer = await machineExec(fakeExec({ code: 0, stdout: "hi\n" }, calls), DOG1, { command: "echo hi", timeoutMs: 5_000 });
    expect(answer).toEqual({ status: 200, body: { exitCode: 0, stdout: "hi\n", stderr: "", timedOut: false } });
    expect(calls[0]!.argv.slice(0, 8)).toEqual([ENTER_DOG, "dog-1", "30001", "timeout", "--kill-after=5", "5.000s", "bash", "-lc"]);
    expect(calls[0]!.argv[8]).toBe(withRoom("echo hi", 2));
    expect(withRoom("echo hi")).toMatch(/MemAvailable.*-lt 1048576 \] && \[ \$w -lt 120 \].*\necho hi$/s);
    expect(calls[0]!.options.user).toBeUndefined();
    expect(calls[0]!.options.cwd).toBe("/");
    expect(calls[0]!.options.env).toMatchObject({ HOME: "/home/dog/box/dog-1/home", USER: "dog", LATERDOG_BOX_DOG: "dog-1", LATERDOG_CWD: "/home/dog/box/dog-1/home" });
    await machineExec(fakeExec({ code: 0 }, calls), DOG2, { command: "pwd", timeoutMs: 5_000, cwd: "/data/project-x" });
    expect(calls[1]!.argv.slice(0, 3)).toEqual([ENTER_DOG, "dog-2", "30002"]);
    expect(calls[1]!.options.env).toMatchObject({ LATERDOG_CWD: "/data/project-x" });
    expect(machineEnv(DOG2).HOME).toBe(boxHome("dog-2"));
  });

  it("gives every dog its own user, the same one each time, and never hands one out twice", () => {
    let users = { next: FIRST_DOG_UID, dogs: {} as Record<string, number> };
    const seen: number[] = [];
    for (const dog of ["a", "b", "a", "c", "b"]) {
      const placed = userFor(users, dog);
      users = placed.users;
      seen.push(placed.uid);
    }
    expect(seen).toEqual([30001, 30002, 30001, 30003, 30002]);
    expect(userFor(users, "a").changed).toBe(false);
    expect(() => userFor({ next: 40000, dogs: {} }, "z")).toThrow(/no dog users left/);
  });

  it("prepares each dog's place as its own user, closed to the others, with a private copy-on-write view of the shared engines", () => {
    const script = homeScript(DOG1);
    expect(script).toContain("install -d -o 0 -g 0 -m 700 '/run/laterdog-box-locks'");
    expect(script).toContain("exec 9>'/run/laterdog-box-locks/dog-1.lock'\nflock -x 9");
    expect(script).toContain("useradd -u 30001 -g 30001 -M -d '/home/dog/box/dog-1/home' -s /bin/bash ldbox30001");
    expect(script).toContain("install -d -o 0 -g 0 -m 711 '/home/dog/box' /var/lib/laterdog '/var/lib/laterdog/dogs' '/var/lib/laterdog/dogs/dog-1'");
    expect(script).toContain("install -d -o 30001 -g 30001 -m 700 '/home/dog/box/dog-1'");
    expect(script).toContain("chown -R -h 30001:30001 '/home/dog/box/dog-1'");
    expect(script).toContain("install -d -o 30001 -g 30001 -m 700 '/home/dog/box/dog-1/home' '/var/lib/laterdog/dogs/dog-1/data' '/var/lib/laterdog/dogs/dog-1/tmp'");
    expect(script).toContain("echo 'dog:x:30001:30001:dog:/home/dog/box/dog-1/home:/bin/bash'");
    expect(script).toContain("mount -t overlay overlay -o 'lowerdir=/home/dog/.laterdog-engine,upperdir=/var/lib/laterdog/dogs/dog-1/engine-upper,workdir=/var/lib/laterdog/dogs/dog-1/engine-work' '/var/lib/laterdog/dogs/dog-1/engine'");
    expect(script).not.toMatch(/\b1000\b/);
  });

  it("starts engines and helpers as the dog's own user too", () => {
    expect(dogExec(DOG2, ["node", "/home/dog/.laterdog-engine/relay/0123456789abcdef/engine-relay.js"], { HOME: boxHome("dog-2") }, boxHome("dog-2"))).toEqual([
      [ENTER_DOG, "dog-2", "30002", "node", "/home/dog/.laterdog-engine/relay/0123456789abcdef/engine-relay.js"],
      { env: { HOME: boxHome("dog-2"), SHLVL: COMMAND_SHELL_LEVEL, LATERDOG_CWD: boxHome("dog-2") }, cwd: "/" },
    ]);
  });

  it("reads and writes files like a computer, refusing missing files and directories", async () => {
    expect((await machineRead(fakeExec({ code: 44 }), DOG1, "/x")).status).toBe(404);
    const read = await machineRead(fakeExec({ code: 0, stdout: "abc" }), DOG1, "/x");
    expect(new TextDecoder().decode(read.bytes)).toBe("abc");
    const calls: Call[] = [];
    expect((await machineWrite(fakeExec({ code: 0 }, calls), DOG1, "/x/y", new Uint8Array([1, 2]))).status).toBe(200);
    expect(calls[0]!.argv.slice(-2)).toEqual(["laterdog-write", "/x/y"]);
    expect(calls[0]!.argv.slice(0, 3)).toEqual([ENTER_DOG, "dog-1", "30001"]);
    expect(calls[0]!.options.stdin).toBeDefined();
    expect((await machineWrite(fakeExec({ code: 48 }), DOG1, "/x", new Uint8Array())).status).toBe(409);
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

  it("ends only the process groups of connections an earlier box object left open and still running, and names its object safely", () => {
    const script = reapScript("4b0c7a52-1f0e-4a8e-9c1d-2f3e4a5b6c7d");
    expect(script.startsWith("python3 - 4b0c7a52-1f0e-4a8e-9c1d-2f3e4a5b6c7d <<'LATERDOG_REAP'")).toBe(true);
    expect(script).toContain("key=b'LATERDOG_BOX_STREAM='");
    expect(script).toContain("still_open=set(stream for pid,stream in earlier if pid==stream[1])");
    expect(script).toContain(`stream in still_open and (owner(pid)==1000 or owner(pid)>=${FIRST_DOG_UID}) and (pid==stream[1] or group_of(pid)==stream[1])`);
    expect(script).not.toContain("start<before");
    expect(script.trimEnd().endsWith("LATERDOG_REAP")).toBe(true);
    expect(() => reapScript("x; kill -9 -1")).toThrow();
  });

  it("starts each connection's command marked with its box object and its own process, the group a disconnect ends", () => {
    expect(streamRoot("object-1", ["timeout", "7200s", "bash", "-lc", "make"])).toEqual(["bash", "-c", 'export LATERDOG_BOX_STREAM="$0:$$"; exec "$@"', "object-1", "timeout", "7200s", "bash", "-lc", "make"]);
  });

  it("gives every dog its own network, reachable only through its own link to the box, and never shares one", () => {
    expect(dogNetwork(30001)).toEqual({ namespace: "ldbox30001", hostLink: "ldh30001", dogLink: "ldd30001", hostAddress: "10.201.0.5", dogAddress: "10.201.0.6" });
    const seen = new Set<string>();
    for (let uid = FIRST_DOG_UID; uid <= LAST_DOG_UID; uid += 1) {
      const net = dogNetwork(uid);
      expect(seen.has(net.hostAddress) || seen.has(net.dogAddress)).toBe(false);
      seen.add(net.hostAddress).add(net.dogAddress);
      expect(net.dogAddress.startsWith("10.201.")).toBe(true);
      expect(net.hostLink.length).toBeLessThanOrEqual(15);
    }
    expect(() => dogNetwork(1000)).toThrow();
    const script = homeScript(DOG2);
    expect(script).toContain("[ -e /run/netns/ldbox30002 ] || ip netns add ldbox30002");
    expect(script).toContain("ip link add ldh30002 type veth peer name ldd30002 netns ldbox30002");
    expect(script).toContain("ip -n ldbox30002 route replace default via 10.201.0.9");
  });

  it("enters each dog's own network before anything of the dog runs, and refuses a dog whose network is missing", () => {
    const enter = readContainerFile("../container/enter-dog");
    expect(enter).toContain("net=/run/netns/ldbox$uid");
    expect(enter).toMatch(/! \[ -e "\$net" \]/);
    expect(enter).toContain('exec nsenter --net="$net" unshare --mount');
    expect(enter.indexOf("nsenter --net")).toBeLessThan(enter.indexOf("setpriv"));
    const agent = readContainerFile("../container/box-agent.mjs");
    expect(agent).toContain('iifname "ldh*" oifname "ldh*" drop');
    expect(agent).toContain('iifname "ldh*" drop');
    expect(agent).toContain("masquerade");
  });

  it("gives each dog's browser its own settings folder, holding the shared settings and writable by that dog alone", () => {
    const script = homeScript(DOG1);
    expect(script).toContain("install -d -o 30001 -g 30001 -m 755 '/var/lib/laterdog/dogs/dog-1/browser-policies'");
    expect(script).toContain("[ ! -f /etc/chromium/policies/managed/laterdog.json ] || install -o 0 -g 0 -m 644 /etc/chromium/policies/managed/laterdog.json '/var/lib/laterdog/dogs/dog-1/browser-policies/laterdog.json'");
    expect(homeScript(DOG2)).toContain("install -d -o 30002 -g 30002 -m 755 '/var/lib/laterdog/dogs/dog-2/browser-policies'");
    const enter = readContainerFile("../container/enter-dog");
    const bound = 'if [ -d "$1/browser-policies" ]; then mount --bind "$1/browser-policies" /etc/chromium/policies/managed; fi';
    expect(enter).toContain(bound);
    expect(enter.indexOf("unshare --mount --propagation private")).toBeLessThan(enter.indexOf(bound));
    expect(enter.indexOf(bound)).toBeLessThan(enter.indexOf("setpriv"));
    const collectMounts = '/var/lib/laterdog/dogs/*/engine) mounts+=("$m") ;;';
    const umountLoop = 'for m in "${mounts[@]}"; do';
    expect(enter).toContain(collectMounts);
    expect(enter).toContain(umountLoop);
    expect(enter.indexOf('mount --bind "$1/engine" /home/dog/.laterdog-engine')).toBeLessThan(enter.indexOf(collectMounts));
    expect(enter.indexOf(collectMounts)).toBeLessThan(enter.indexOf(umountLoop));
    expect(enter.indexOf(umountLoop)).toBeLessThan(enter.indexOf("setpriv"));
  });

  it("flushes registered WorkFolders inside the dog's own namespace only when the dog is idle and mounted", () => {
    const script = flushDogWorkFoldersScript("dog-1", 30001);
    expect(script).toContain("mountpoint -q '/var/lib/laterdog/dogs/dog-1/engine'");
    expect(script).toContain("[ -e '/run/netns/ldbox30001' ]");
    expect(script).toContain("! pgrep -U 30001");
    expect(script).toContain("compgen -G \"$d/*/grant.json\"");
    expect(script).toContain("HOME='/home/dog/box/dog-1/home'");
    expect(script).toContain(`'${ENTER_DOG}' 'dog-1' '30001' bash -c`);
    expect(script).toContain("flush-all");
    expect(flushDogWorkFoldersScript("bad dog", 30001)).toBe("exit 0");
    expect(flushDogWorkFoldersScript("dog-1", 1000)).toBe("exit 0");
  });

  it("installs a dog's packages into its own home through sudo or apt, never as root", () => {
    const sudo = readContainerFile("../container/dog-sudo");
    expect(sudo).toContain('apt | apt-get) tool=${1##*/}; shift; exec /usr/local/lib/laterdog/dog-apt "$tool" "$@"');
    const apt = readContainerFile("../container/dog-apt");
    expect(apt).toContain("prefix=$HOME/.local/apt");
    expect(apt).toContain('dpkg-deb -x "$deb" "$root"');
    expect(apt).not.toMatch(/\bdpkg -i\b|\bsudo\b.*apt-get install|chown root|setuid/);
    expect(readContainerFile("../container/dog-env.sh")).toContain("$HOME/.local/apt/bin");
  });

  it("keeps each dog's Codex guard and hook settings owned by root and read-only to the dog, and installs only those two files", () => {
    const script = homeScript(DOG1);
    expect(script).toContain("install -d -o 0 -g 0 -m 755 '/var/lib/laterdog/dogs/dog-1/codex' '/var/lib/laterdog/dogs/dog-1/codex/laterdog-hooks'");
    expect(script).toContain("chown -R -h 0:0 '/var/lib/laterdog/dogs/dog-1/codex'");
    expect(script).not.toMatch(/-o 30001 -g 30001 -m \d+ '\/var\/lib\/laterdog\/dogs\/dog-1\/codex'/);
    const guard = codexGuardScript(DOG1, [{ path: "/etc/codex/requirements.toml", base64: "aGk=" }, { path: "laterdog-hooks/guard.cjs", base64: "eA==" }])!;
    expect(guard).toContain("install -o 0 -g 0 -m 644 \"$tmp\" '/var/lib/laterdog/dogs/dog-1/codex/requirements.toml'");
    expect(guard).toContain("'/var/lib/laterdog/dogs/dog-1/codex/laterdog-hooks/guard.cjs'");
    for (const bad of [[{ path: "/etc/codex/../passwd", base64: "eA==" }], [{ path: "config.toml", base64: "eA==" }], [{ path: "requirements.toml", base64: "'; rm -rf /; '" }], [], "x"]) expect(codexGuardScript(DOG1, bad)).toBeNull();
    expect(boxRoute("PUT", "/v1/box/desktops/dog-1/codex-guard")).toEqual({ op: "codexGuard", dog: "dog-1" });
  });
});

