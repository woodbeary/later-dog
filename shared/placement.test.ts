import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CONTAINER_REGIONS, DURABLE_OBJECT_REGION, coloFromTrace, objectIdFor, onTheCoast, placedObject, placedObjectById, placedObjectFrom, placementLine, reportPlacement, traceColo, workerColo } from "./placement.ts";

const WORKER_SOURCES = ["deploy/laterdog/home/src", "deploy/laterdog/computers/src", "deploy/laterdog/cloudflare/src", "cloudflare/control-plane/src", "cloudflare/composio-broker/src"];
const RAW_STUB = /\b(idFromName|idFromString|newUniqueId|getByName|getContainer|getRandom)\s*[<(]|\.jurisdiction\s*\(/;

function tracked(pattern: string[]): string[] {
  return execFileSync("git", ["ls-files", "--", ...pattern], { encoding: "utf8" }).split("\n").filter(Boolean);
}

type ContainerConfig = { class_name: string; scheduling_policy?: string; constraints?: { regions?: string[] } };
type DurableObjectBinding = { name: string; class_name: string; script_name?: string };
type WorkerConfig = {
  name: string;
  containers?: ContainerConfig[];
  durable_objects?: { bindings?: DurableObjectBinding[] };
  r2_buckets?: Array<{ bucket_name: string }>;
  d1_databases?: Array<{ database_name: string }>;
};

const BUCKETS_CREATED_IN_WEST = ["laterdog-box-state", "laterdog-homes", "laterdog-homes-test", "laterdog-state-west"];
const DATABASES_CREATED_IN_WEST = ["laterdog-composio", "laterdog-control-plane"];

function workerConfigs(): Array<{ file: string; worker: WorkerConfig }> {
  return tracked(["*wrangler*.json", "*wrangler*.jsonc"])
    .filter((file) => !file.includes("node_modules"))
    .map((file) => ({ file, worker: JSON.parse(readFileSync(file, "utf8")) as WorkerConfig }));
}

function fakeNamespace() {
  const calls: Array<{ id: string; options?: { locationHint?: string } }> = [];
  return {
    calls,
    idFromName: (name: string) => `named:${name}`,
    idFromString: (id: string) => `string:${id}`,
    get: (id: string, options?: { locationHint?: string }) => {
      calls.push({ id, ...(options ? { options } : {}) });
      return { id };
    },
  };
}

describe("every Durable Object later.dog creates is placed in US West", () => {
  it("hands the West hint to a stub reached by name and to one reached by id", () => {
    const namespace = fakeNamespace();
    expect(placedObject(namespace, "home-1")).toEqual({ id: "named:home-1" });
    expect(placedObjectById(namespace, "abc")).toEqual({ id: "string:abc" });
    expect(namespace.calls).toEqual([
      { id: "named:home-1", options: { locationHint: "wnam" } },
      { id: "string:abc", options: { locationHint: "wnam" } },
    ]);
    expect(DURABLE_OBJECT_REGION).toBe("wnam");
    expect(objectIdFor({ idFromName: (name) => ({ toString: () => `id-of-${name}` }) }, "home-1")).toBe("id-of-home-1");
  });

  it("creates every stub in the Workers through the shared placement, so none can skip the hint", () => {
    const files = tracked(WORKER_SOURCES).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.endsWith(".d.ts"));
    expect(files.length).toBeGreaterThan(20);
    const raw = files.flatMap((file) =>
      readFileSync(file, "utf8").split("\n").flatMap((line, index) => (RAW_STUB.test(line) ? [`${file}:${index + 1} ${line.trim()}`] : [])),
    );
    expect(raw, "Reach Durable Objects with placedObject or placedObjectById from shared/placement.ts").toEqual([]);
  });

  it("keeps every container that Cloudflare schedules inside the West region, and every other one runs beside its object", () => {
    const configs = workerConfigs();
    expect(configs.length).toBeGreaterThan(5);
    const unplaced = configs.flatMap(({ file, worker }) => {
      return (worker.containers ?? []).flatMap((container) => {
        if (container.scheduling_policy === "durable_object") return [];
        return JSON.stringify(container.constraints?.regions) === JSON.stringify(CONTAINER_REGIONS) ? [] : [`${file} ${container.class_name}`];
      });
    });
    expect(unplaced, `Give each container "constraints": { "regions": ${JSON.stringify(CONTAINER_REGIONS)} }`).toEqual([]);
  });

  it("binds only buckets and databases that were created in WNAM", () => {
    const configs = workerConfigs();
    const buckets = new Set(configs.flatMap(({ worker }) => (worker.r2_buckets ?? []).map((bucket) => bucket.bucket_name)));
    const databases = new Set(configs.flatMap(({ worker }) => (worker.d1_databases ?? []).map((database) => database.database_name)));
    expect(buckets.size).toBeGreaterThan(2);
    expect(databases.size).toBeGreaterThan(1);
    expect([...buckets].filter((name) => !BUCKETS_CREATED_IN_WEST.includes(name)), "Create the bucket with --location-hint wnam, then list it here").toEqual([]);
    expect([...databases].filter((name) => !DATABASES_CREATED_IN_WEST.includes(name)), "Create the database with --location wnam, then list it here").toEqual([]);
  });
});

describe("an object created by a caller already on the coast is created without the hint", () => {
  it("leaves the hint off when the request that creates the object entered on the coast", () => {
    const namespace = fakeNamespace();
    placedObjectFrom(namespace, "home-la", "LAX");
    placedObjectFrom(namespace, "home-sj", "sjc");
    placedObjectFrom(namespace, "home-sea", "SEA");
    expect(namespace.calls).toEqual([{ id: "named:home-la" }, { id: "named:home-sj" }, { id: "named:home-sea" }]);
  });

  it("keeps the West hint for every other caller, and for one whose place is unknown", () => {
    const namespace = fakeNamespace();
    for (const colo of ["DFW", "DEN", "SIN", "AMS", "", null, undefined]) placedObjectFrom(namespace, "home", colo);
    expect(namespace.calls).toHaveLength(7);
    expect(namespace.calls.every((call) => call.options?.locationHint === "wnam")).toBe(true);
    expect(onTheCoast("DFW")).toBe(false);
    expect(onTheCoast("PDX")).toBe(true);
  });

  it("reads where the code runs from Cloudflare's trace, and outside the Workers runtime says nothing", async () => {
    expect(await traceColo((async () => new Response("colo=LAX\n")) as unknown as typeof fetch)).toBe("LAX");
    expect(await traceColo((async () => new Response("", { status: 500 })) as unknown as typeof fetch)).toBeNull();
    expect(await workerColo((async () => new Response("colo=LAX\n")) as unknown as typeof fetch)).toBeNull();
  });
});

describe("a Durable Object reports where it runs", () => {
  it("reads the colo from Cloudflare's trace", () => {
    expect(coloFromTrace("fl=1\nh=www.cloudflare.com\ncolo=LAX\nloc=US\n")).toBe("LAX");
    expect(coloFromTrace("colo=\n")).toBeNull();
  });

  it("writes one line with the object, its colo and the hint, and says unknown when the trace is unreachable", async () => {
    const answered = (async () => new Response("colo=SJC\n")) as unknown as typeof fetch;
    const failed = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    expect(await placementLine("home", "abc", answered)).toBe("laterdog placement: home abc colo=SJC hint=wnam");
    expect(await placementLine("computer", "def", failed)).toBe("laterdog placement: computer def colo=unknown hint=wnam");
  });

  it("stays quiet outside the Workers runtime, so tests never reach the network", () => {
    const waited: Promise<unknown>[] = [];
    reportPlacement({ waitUntil: (promise) => void waited.push(promise), id: { toString: () => "abc" } }, "home");
    reportPlacement({}, "home");
    expect(waited).toEqual([]);
  });
});
