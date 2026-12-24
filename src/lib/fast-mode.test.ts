import { describe, expect, it } from "vitest";
import type { InstanceInfo } from "@/state/store";
import { fastModeFits } from "./fast-mode";

const claude = (fastMode: boolean): InstanceInfo => ({
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
  snapshot: { state: "available", authenticated: true },
  models: { default: "claude-opus-5-5", options: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }, { id: "claude-opus-4-8", label: "Claude Opus 4.8" }] },
  capabilities: { fastMode },
}) as InstanceInfo;

describe("fastModeFits", () => {
  it("offers Fast on an Opus model that runs it when the engine can", () => {
    expect(fastModeFits(claude(true), "claude-opus-5-5")).toBe(true);
    expect(fastModeFits(claude(true), "claude-opus-5")).toBe(true);
  });

  it("never offers Fast on the Opus 4 line, even with the engine able to run fast", () => {
    expect(fastModeFits(claude(true), "claude-opus-4-8")).toBe(false);
    expect(fastModeFits(claude(true), "claude-opus-4-7")).toBe(false);
    expect(fastModeFits(claude(true), "claude-opus-4-6")).toBe(false);
  });

  it("never offers Fast on Opus 5.6 or on the bare alias that now means it", () => {
    expect(fastModeFits(claude(true), "claude-opus-5-6")).toBe(false);
    expect(fastModeFits(claude(true), "opus")).toBe(false);
  });

  it("keeps Fast off an engine without it, an unknown engine, and models outside Opus", () => {
    expect(fastModeFits(claude(false), "claude-opus-5-5")).toBe(false);
    expect(fastModeFits(undefined, "claude-opus-5-5")).toBe(false);
    expect(fastModeFits(claude(true), "claude-sonnet-5-5")).toBe(false);
  });
});
