import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "./live-deploy.mjs";
import { CHECKED_ENV, LIVE_WORKERS, PERSON_QUIET_MS, deployVerdict, personMessages, rolloutOf } from "./live-deploy-verdict.mjs";

const HOST = "he6e3bd4d404f3dfb6be1a40b-home.later.dog";
const AT = Date.parse("2026-12-04T22:59:54Z");
const WEST = ["WNAM"];
const readyHome = { name: "laterdog-home-cloudhomehostlarge", policy: "default", configRegions: WEST, liveRegions: WEST, prepared: 4 };
const quiet = { now: AT, rollout: "gradual", people: [], homes: [{ machineId: "he6e3bd4d404f3dfb6be1a40b", running: true, busy: false }], apps: [readyHome] };

function tracked(patterns) {
  return execFileSync("git", ["ls-files", "--", ...patterns], { encoding: "utf8" }).split("\n").filter(Boolean);
}

describe("a deploy that restarts homes or computers", () => {
  it("is refused while the person has written in the last 20 minutes, as on December 4 at 22:59:54", () => {
    const verdict = deployVerdict({ ...quiet, people: [{ host: HOST, at: Date.parse("2026-12-04T22:59:28Z") }] });
    expect(verdict.allowed).toBe(false);
    expect(verdict.refusals).toEqual([`${HOST}: the person sent or started a message 0 min ago; wait until 20 min have passed`]);
    expect(deployVerdict({ ...quiet, people: [{ host: HOST, at: AT - PERSON_QUIET_MS }] }).allowed).toBe(true);
  });

  it("is refused while a turn runs, and when a home cannot say whether one runs", () => {
    expect(deployVerdict({ ...quiet, homes: [{ machineId: "h1", running: true, busy: true }] }).refusals).toEqual(["h1: a turn is running"]);
    expect(deployVerdict({ ...quiet, homes: [{ machineId: "h1", running: true, busy: null, why: "no method" }] }).refusals)
      .toEqual(["h1: cannot tell whether a turn is running (no method)"]);
  });

  it("is refused when no prepared instance waits in the target region, including a deploy that moves the region", () => {
    expect(deployVerdict({ ...quiet, apps: [{ ...readyHome, prepared: 0 }] }).refusals)
      .toEqual(["laterdog-home-cloudhomehostlarge: no prepared instance is waiting in WNAM, so a restarted home would wait for a new one"]);
    expect(deployVerdict({ ...quiet, apps: [{ ...readyHome, liveRegions: [] }] }).refusals)
      .toEqual(["laterdog-home-cloudhomehostlarge: its prepared instances are in any region but this deploy moves it to WNAM, where none are prepared yet"]);
  });

  it("goes ahead when everyone is quiet, nothing runs and instances wait, and says that computers beside their Durable Objects are not restarted", () => {
    const verdict = deployVerdict({ ...quiet, apps: [readyHome, { name: "laterdog-computers-dogcomputer", policy: "durable_object", configRegions: [], liveRegions: [], prepared: 0 }] });
    expect(verdict.allowed).toBe(true);
    expect(verdict.lines).toContain("laterdog-computers-dogcomputer: runs beside its Durable Object, which starts new images itself; this deploy restarts none of its computers");
  });

  it("lets a new image through while the person writes and a turn runs when every container app runs beside its Durable Object, since no rollout restarts those", () => {
    const computers = ["dogcomputer", "poolhost", "personalbox"].map((name) => ({ name: `laterdog-computers-${name}`, policy: "durable_object", configRegions: [], liveRegions: [], prepared: 0 }));
    const verdict = deployVerdict({ ...quiet, people: [{ host: HOST, at: AT }], homes: [{ machineId: "h1", running: true, busy: true }], apps: computers });
    expect(verdict).toMatchObject({ allowed: true, refusals: [] });
    expect(verdict.lines).toContain("no container app here takes part in a rollout, so this deploy restarts no home or computer");
    expect(deployVerdict({ ...quiet, people: [{ host: HOST, at: AT }], apps: [...computers, readyHome] }).allowed).toBe(false);
  });

  it("lets a dry run and a Worker-only deploy through without asking anything", () => {
    const busy = { ...quiet, homes: [{ machineId: "h1", running: true, busy: true }] };
    expect(deployVerdict({ ...busy, rollout: "none" }).allowed).toBe(true);
    expect(deployVerdict({ ...busy, rollout: "dry-run" }).allowed).toBe(true);
    expect(rolloutOf(["--containers-rollout=none"])).toBe("none");
    expect(rolloutOf(["--containers-rollout", "immediate"])).toBe("immediate");
    expect(rolloutOf(["--dry-run", "--containers-rollout=none"])).toBe("dry-run");
    expect(rolloutOf([])).toBe("gradual");
  });

  it("counts only the person's own messages and typing, newest per home", () => {
    const at = (minute) => Date.parse(`2026-12-04T22:${minute}:00Z`);
    expect(personMessages([
      { at: at(50), method: "POST", url: `https://${HOST}/api/bots/REDACTED/messages`, organization: "AT&T Enterprises, LLC" },
      { at: at(59), method: "POST", url: `https://${HOST}/api/bots/REDACTED/warm`, organization: "AT&T Enterprises, LLC" },
      { at: at(58), method: "POST", url: `https://${HOST}/api/bots/REDACTED/messages`, organization: "Cloudflare, Inc." },
      { at: at(58), method: "GET", url: `https://other-home.later.dog/api/bots/REDACTED/messages`, organization: "Comcast" },
      { at: at(58), method: "POST", url: `https://other-home.later.dog/api/shared-computers/REDACTED/poll`, organization: "Comcast" },
    ])).toEqual([{ host: HOST, at: at(59) }]);
  });
});

describe("checking a computers deploy", () => {
  it("asks Cloudflare nothing, since every container there runs beside its Durable Object, and says it could deploy", async () => {
    const bin = mkdtempSync(join(tmpdir(), "live-deploy-cf-"));
    const path = process.env.PATH;
    const write = process.stdout.write;
    const said = [];
    try {
      writeFileSync(join(bin, "cf"), "#!/bin/sh\necho cf was asked >&2\nexit 1\n", { mode: 0o755 });
      process.env.PATH = `${bin}:${path}`;
      process.stdout.write = (chunk) => said.push(String(chunk)) > 0;
      expect(await main(["computers", "--check-only"])).toBe(0);
    } finally {
      process.stdout.write = write;
      process.env.PATH = path;
      rmSync(bin, { recursive: true, force: true });
    }
    expect(said.join("")).toContain("laterdog-computers-poolhost: runs beside its Durable Object, which starts new images itself; this deploy restarts none of its computers");
    expect(said.join("")).toContain("laterdog-computers could deploy now");
  });
});

describe("every way to deploy a person's home or computers goes through the check", () => {
  afterEach(() => {
    delete process.env[CHECKED_ENV];
  });

  it("makes a plain wrangler deploy of the production home refuse at its build step; wrangler.jsonc stays plain so wrangler types keeps the object types", async () => {
    const scripts = Object.values(LIVE_WORKERS).map((worker) => worker.script);
    const configs = tracked(["*wrangler*.json", "*wrangler*.jsonc"]).filter((file) => !file.includes("node_modules"));
    const live = configs.filter((file) => scripts.includes(JSON.parse(readFileSync(file, "utf8")).name) && !file.endsWith("/wrangler.jsonc"));
    expect(live).toEqual(["deploy/laterdog/home/wrangler.bootstrap.json", "deploy/laterdog/home/wrangler.production.json"]);
    for (const file of live) {
      const config = JSON.parse(readFileSync(file, "utf8"));
      expect(config.build?.command, file).toBe(`node ../../../scripts/live-deploy.mjs --build-hook ${config.name}`);
    }
    expect(await main(["--build-hook", "laterdog-home"])).toBe(1);
    process.env[CHECKED_ENV] = "laterdog-home";
    expect(await main(["--build-hook", "laterdog-home"])).toBe(0);
    expect(await main(["--build-hook", "laterdog-computers"])).toBe(1);
  });

  it("sends the packages' own deploy scripts through the check", () => {
    for (const worker of Object.values(LIVE_WORKERS)) {
      const files = [`${worker.dir}/package.json`, ...tracked([`${worker.dir}/scripts/*.sh`])];
      for (const file of files) {
        const direct = readFileSync(file, "utf8").split("\n").filter((line) => /wrangler(?:\.js)?"?\s+deploy/.test(line));
        expect(direct, file).toEqual([]);
      }
    }
  });
});
