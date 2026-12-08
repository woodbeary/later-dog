import { describe, expect, it } from "vitest";
import { leadingSleepSeconds, refuseSleepPoll } from "./sleep-poll.ts";

describe("a check that begins by sleeping", () => {
  it.each([
    ["sleep 58; tail -5 /tmp/build.log", 58],
    ["sleep 58 && tail -5 /tmp/build.log", 58],
    ["  sleep 90\ntail log", 90],
    ["sleep 2m; ls", 120],
    ["(sleep 45; cat out.txt)", 45],
    ["sleep 30", 30],
    ["sleep 1.5h || true", 5400],
  ])("reads %j as a %i second wait", (command, seconds) => {
    expect(leadingSleepSeconds(command)).toBe(seconds);
  });

  it.each([
    "tail -5 /tmp/build.log",
    "sleepy 90; ls",
    "echo sleep 90",
    "nohup sh -c 'sleep 600; ./job' &",
    "sleep $DELAY; ls",
  ])("does not read %j as one", (command) => {
    expect(leadingSleepSeconds(command)).toBe(0);
  });

  it("answers a sleep longer than 20 seconds with the way to wait on a run, and lets shorter ones run", () => {
    const text = refuseSleepPoll("sleep 58; tail -5 /tmp/build.log");
    expect(text).toMatch(/^Not run: this command starts by sleeping 58 seconds/);
    expect(text).toContain("run_on_computer with that run_id and wait_minutes");
    expect(refuseSleepPoll("sleep 20; tail -5 /tmp/build.log")).toBeNull();
    expect(refuseSleepPoll("sleep 2; tail -5 /tmp/build.log")).toBeNull();
    expect(refuseSleepPoll(undefined)).toBeNull();
  });
});
