import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FROZEN_HOME_IMAGES } from "../../../../scripts/home-builds.mjs";

const here = new URL("../", import.meta.url);
const OWNER = "7eaec07f-4e74-4682-81c2-d3bf10549606";
const CLOUD_HOME_FILES = ["wrangler.jsonc", "wrangler.production.json", "wrangler.test.json"];

interface ContainerEntry {
  class_name: string;
  image?: string;
  scheduling_policy?: string;
  images?: Record<string, Record<string, unknown>>;
}

function config(name: string) {
  return JSON.parse(readFileSync(new URL(name, here), "utf8"));
}

describe.each(["wrangler.jsonc", "wrangler.production.json", "wrangler.bootstrap.json"])("%s", (name) => {
  const worker = config(name);
  const container = (className: string) => worker.containers.find((entry: { class_name: string }) => entry.class_name === className);

  it("gives standard homes standard-1 and large homes standard-4", () => {
    expect(container("CloudHomeHost")).toMatchObject({ instance_type: "standard-1", max_instances: 400 });
    expect(container("CloudHomeHostLarge")).toMatchObject({ instance_type: "standard-4", max_instances: 10 });
    expect(container("CloudHomeHostLarge").image_build_context).toBe(container("CloudHomeHost").image_build_context);
    expect(worker.containers.filter((entry: ContainerEntry) => entry.scheduling_policy !== "durable_object")).toHaveLength(2);
  });

  it("binds every home class as a SQLite Durable Object", () => {
    const cloud = CLOUD_HOME_FILES.includes(name);
    expect(worker.durable_objects.bindings).toEqual([
      { name: "HOMES", class_name: "CloudHomeHost" },
      { name: "HOMES_LARGE", class_name: "CloudHomeHostLarge" },
      ...(cloud ? [{ name: "CLOUD_HOMES", class_name: "CloudHome" }] : []),
    ]);
    expect(worker.exports).toEqual({
      CloudHomeHost: { type: "durable-object", storage: "sqlite" },
      CloudHomeHostLarge: { type: "durable-object", storage: "sqlite" },
      ...(cloud ? { CloudHome: { type: "durable-object", storage: "sqlite" } } : {}),
    });
    expect(worker.migrations).toBeUndefined();
  });

  it("gives the large computer to the owner's home in production and to nobody elsewhere", () => {
    expect(worker.vars.LARGE_HOME_ACCOUNTS).toBe(name === "wrangler.production.json" ? OWNER : "");
  });

  it("reaches the connected-apps broker through its home entrypoint, except in the first-deploy file", () => {
    const composio = (worker.services ?? []).find((entry: { binding: string }) => entry.binding === "COMPOSIO");
    if (name === "wrangler.bootstrap.json") {
      expect(composio).toBeUndefined();
      expect(worker.vars.COMPOSIO_BROKER_URL).toBe("");
      return;
    }
    expect(composio).toEqual({ binding: "COMPOSIO", service: "laterdog-composio", entrypoint: "HomesApi" });
    expect(worker.vars.COMPOSIO_BROKER_URL).toBe("https://laterdog-composio.lopez731.workers.dev");
  });

  it("keeps the log of every request, so a request that never reached the home can be found afterwards", () => {
    expect(worker.observability).toEqual({ enabled: true, head_sampling_rate: 1 });
  });
});

describe.each(["wrangler.jsonc", "wrangler.production.json", "wrangler.bootstrap.json", "wrangler.test.json"])("%s wake guard", (name) => {
  it("boots for any well-formed owner credential until the deploy says owners", () => {
    expect(config(name).vars.HOME_WAKE_GUARD).toBe("learning");
  });
});

describe.each(["wrangler.jsonc", "wrangler.bootstrap.json"])("%s images", (name) => {
  it("builds both home classes from the same source", () => {
    const [standard, large] = config(name).containers;
    expect(large.image).toBe(standard.image);
  });
});

describe("home image promotion", () => {
  const production = config("wrangler.production.json");
  const staging = config("wrangler.test.json");

  it.each(["CloudHomeHost", "CloudHomeHostLarge"])("promotes the tested immutable %s image", (className) => {
    const imageFor = (worker: typeof production) => worker.containers.find((entry: { class_name: string }) => entry.class_name === className).image;
    expect(imageFor(production)).toMatch(/@sha256:[a-f0-9]{64}$/);
    expect(imageFor(production)).toBe(imageFor(staging));
  });

  it("enables Codex archival only for the owner and the staging writer", () => {
    expect(production.vars.CODEX_ARCHIVE_ACCOUNTS).toBe(OWNER);
    expect(staging.vars.CODEX_ARCHIVE_ACCOUNTS).toBe("test-cold-codex-writer");
    expect(staging.vars.LARGE_HOME_ACCOUNTS).toBe(staging.vars.CODEX_ARCHIVE_ACCOUNTS);
    expect(config("wrangler.jsonc").vars.CODEX_ARCHIVE_ACCOUNTS).toBe("");
    expect(config("wrangler.bootstrap.json").vars.CODEX_ARCHIVE_ACCOUNTS).toBe("");
  });
});

describe.each(["wrangler.jsonc", "wrangler.bootstrap.json"])("%s dev code", (name) => {
  it("never runs server code pushed for testing", () => {
    expect(config(name).vars.DEV_CODE).toBe("");
  });
});

describe("wrangler.production.json dev code", () => {
  it("runs server code pushed from later.dog Dev on the owner's home only", () => {
    expect(config("wrangler.production.json").vars.DEV_CODE).toBe(OWNER);
  });
});

describe("wrangler.test.json dev code", () => {
  it("runs server code pushed for testing", () => {
    expect(config("wrangler.test.json").vars.DEV_CODE).toBe("1");
  });
});

describe.each(CLOUD_HOME_FILES)("%s CloudHome", (name) => {
  const worker = config(name);
  const entry = worker.containers.find((candidate: ContainerEntry) => candidate.class_name === "CloudHome");

  it("runs beside its Durable Object, which picks the image and the size each time it starts a home", () => {
    expect(entry.scheduling_policy).toBe("durable_object");
    expect(Object.keys(entry.images)).toEqual(["home"]);
    for (const centrally of ["image", "instance_type", "max_instances", "constraints", "rollout_kind"]) expect(entry).not.toHaveProperty(centrally);
  });

  it("keeps the person's own away time", () => {
    expect(worker.vars.HOME_PERSON_AWAY_MS).toBe("");
  });
});

describe("accounts on CloudHome", () => {
  it("moves the owner's home in production before anyone else's", () => {
    expect(config("wrangler.production.json").vars.CLOUD_HOME_ACCOUNTS).toBe(OWNER);
  });

  it.each(["wrangler.jsonc", "wrangler.test.json"])("moves no account in %s until a deploy names one", (name) => {
    expect(config(name).vars.CLOUD_HOME_ACCOUNTS).toBe("");
  });

  it.each(["wrangler.jsonc", "wrangler.test.json", "wrangler.production.json"])("moves no home to a new object in %s until a deploy names it", (name) => {
    expect(config(name).vars.HOME_GENERATIONS).toBe("");
  });
});

describe("CloudHome images", () => {
  const entry = (name: string) => config(name).containers.find((candidate: ContainerEntry) => candidate.class_name === "CloudHome");

  it("builds production's image on Cloudflare from the repository, through the generated Dockerfile", () => {
    expect(entry("wrangler.production.json").images.home).toEqual({ dockerfile: "./.builds/Dockerfile", build_context: "../../.." });
  });

  it("starts test homes on a digest-pinned image, so a test deploy builds nothing", () => {
    expect(entry("wrangler.test.json").images.home.image).toMatch(/^registry\.cloudflare\.com\/[a-f0-9]{32}\/[a-z0-9-]+@sha256:[a-f0-9]{64}$/);
  });

  it.each(["wrangler.production.json", "wrangler.test.json"])("keeps the old computers in %s on the images a Builds deploy checks, so it rolls none of them", (name) => {
    const old = config(name).containers.filter((candidate: ContainerEntry) => candidate.scheduling_policy !== "durable_object");
    expect(Object.fromEntries(old.map((candidate: ContainerEntry) => [candidate.class_name, candidate.image]))).toEqual(FROZEN_HOME_IMAGES);
  });
});
