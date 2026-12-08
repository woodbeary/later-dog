import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BUILDS_BRANCH, FROZEN_HOME_IMAGES, GENERATED_DOCKERFILE, buildsRefusal, configRefusals, dockerStages, homeDockerfile, liveRefusals, main } from "./home-builds.mjs";

const rootDockerfile = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
const homeDockerfileText = readFileSync(new URL("../deploy/laterdog/home/Dockerfile", import.meta.url), "utf8");
const production = JSON.parse(readFileSync(new URL("../deploy/laterdog/home/wrangler.production.json", import.meta.url), "utf8"));
const BUILD = "0123456789abcdef0123456789abcdef01234567";
const BUILDS = { WORKERS_CI: "1", WORKERS_CI_BRANCH: BUILDS_BRANCH, WORKERS_CI_COMMIT_SHA: BUILD };
const DECEMBER_4_LARGE = "registry.cloudflare.com/da1336ec3e3f7d9a4971022ae074c5d7/laterdog-home-reliability@sha256:01f827c56f4815b80b0d3ed64a27cee2978dd69ce724e9652723ca41e44987bb";

function withContainer(className, change) {
  return { ...production, containers: production.containers.map((entry) => (entry.class_name === className ? change(entry) : entry)) };
}

function liveFor(config) {
  return config.containers
    .filter((entry) => entry.scheduling_policy !== "durable_object")
    .map((entry) => ({ name: `laterdog-home-${entry.class_name.toLowerCase()}`, image: `sha256:${entry.image.split("@sha256:")[1]}` }));
}

describe("the home image Workers Builds makes", () => {
  const generated = homeDockerfile(rootDockerfile, homeDockerfileText, BUILD);
  const { preamble, stages } = dockerStages(generated);

  it("builds the whole home in one Dockerfile: the app stages, then the home's tools and runtime on top of cloud-home", () => {
    expect(preamble).toEqual([]);
    expect(stages.map((stage) => stage.name)).toEqual(["edge", "build", "runtime", "cloud-home", "work-folder-builder", "restore-builder", null]);
    expect(stages.at(-1).lines[0]).toBe("FROM cloud-home");
    expect(generated).not.toContain("BASE_IMAGE");
    expect(generated).not.toMatch(/ AS server\b/);
  });

  it("keeps every line of the stages it uses, and stamps the commit it was built from", () => {
    const appLines = dockerStages(rootDockerfile).stages.filter((stage) => stage.name !== "server").flatMap((stage) => stage.lines).filter((line) => line.trim());
    const homeLines = homeDockerfileText.split("\n").filter((line) => line.trim() && !line.startsWith("ARG BASE_IMAGE=") && line !== "FROM ${BASE_IMAGE}" && !line.startsWith("ARG LATERDOG_BUILD="));
    const lines = generated.split("\n");
    for (const line of [...appLines, ...homeLines]) expect(lines).toContain(line);
    expect(lines).toContain(`ARG LATERDOG_BUILD="${BUILD}"`);
  });

  it("refuses Dockerfiles it cannot join safely, and a build name that is not one plain word", () => {
    expect(() => homeDockerfile(rootDockerfile.replace(" AS cloud-home", " AS home-base"), homeDockerfileText)).toThrow("no cloud-home stage");
    expect(() => homeDockerfile(rootDockerfile, `${homeDockerfileText}\nFROM busybox\n`)).toThrow("must end with one stage");
    expect(() => homeDockerfile(rootDockerfile, homeDockerfileText.replace("AS work-folder-builder", "AS build"))).toThrow("Both Dockerfiles name a stage build");
    expect(() => homeDockerfile(rootDockerfile, homeDockerfileText, "main; rm -rf /")).toThrow("not a plain word");
  });

  it("writes where wrangler.production.json reads it, and git ignores the file", () => {
    expect(production.containers.find((entry) => entry.class_name === "CloudHome").images.home.dockerfile).toBe(GENERATED_DOCKERFILE);
    const ignored = execFileSync("git", ["check-ignore", "deploy/laterdog/home/.builds/Dockerfile"], { encoding: "utf8" }).trim();
    expect(ignored).toBe("deploy/laterdog/home/.builds/Dockerfile");
  });
});

describe("a Workers Builds deploy of the home Worker", () => {
  it("runs only inside Workers Builds, and only for main", async () => {
    expect(buildsRefusal(BUILDS)).toBeNull();
    expect(buildsRefusal({})).toMatch(/only inside Workers Builds/);
    expect(buildsRefusal({ ...BUILDS, WORKERS_CI_BRANCH: "claude/home-images-from-github" })).toMatch(/only main deploys/);
    expect(await main({})).toBe(1);
  });

  it("goes ahead with today's production config, where the old computers keep the images they run", () => {
    expect(configRefusals(production)).toEqual([]);
    expect(liveRefusals(production, liveFor(production))).toEqual([]);
  });

  it("refuses a config that would put a new image on an old computer, since that restarts every home on it at once", () => {
    const changed = withContainer("CloudHomeHostLarge", (entry) => ({ ...entry, image: DECEMBER_4_LARGE }));
    expect(configRefusals(changed)).toEqual([
      `CloudHomeHostLarge names ${DECEMBER_4_LARGE}, not ${FROZEN_HOME_IMAGES.CloudHomeHostLarge}; a new image there restarts every home on it at once, so move those homes by hand with the live deploy check`,
    ]);
  });

  it("refuses when the live old computers run something else than the config names, as the large one did on December 7", () => {
    const live = liveFor(production).map((application) => application.name === "laterdog-home-cloudhomehostlarge" ? { ...application, image: "sha256:01f827c56f4815b80b0d3ed64a27cee2978dd69ce724e9652723ca41e44987bb" } : application);
    expect(liveRefusals(production, live)).toEqual([
      `laterdog-home-cloudhomehostlarge runs sha256:01f827c56f4815b80b0d3ed64a27cee2978dd69ce724e9652723ca41e44987bb, but this deploy names ${FROZEN_HOME_IMAGES.CloudHomeHostLarge}; it would restart every home on it`,
    ]);
    expect(liveRefusals(production, [])).toEqual([]);
  });

  it("refuses a config that drops an old computer, adds one it does not know, or runs CloudHome on the central policy", () => {
    const dropped = { ...production, containers: production.containers.filter((entry) => entry.class_name !== "CloudHomeHost") };
    expect(configRefusals(dropped)).toEqual(["CloudHomeHost is missing, and a deploy without it would remove the computers of every home still on it"]);
    const extra = { ...production, containers: [...production.containers, { class_name: "Stray", image: "./Dockerfile" }] };
    expect(configRefusals(extra)).toEqual(["Stray is a container this deploy does not know"]);
    const central = withContainer("CloudHome", ({ scheduling_policy: _policy, ...entry }) => entry);
    expect(configRefusals(central)).toEqual(["CloudHome must run beside its Durable Object, so that a deploy restarts none of its homes"]);
  });
});
