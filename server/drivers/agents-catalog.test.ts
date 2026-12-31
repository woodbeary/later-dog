import { describe, expect, it } from "vitest";

describe("fixing a stuck dog instead of duplicating it", () => {
  it("tells dogs to change another dog's engine or account rather than make a new dog", async () => {
    const { availableTools } = await import("./agents-catalog.ts");
    const tools = availableTools({} as never);
    const describe = (name: string) => tools.find((tool) => tool.name === name)?.description ?? "";
    expect(describe("create_bot")).toContain("Never make a dog to stand in for an existing one whose engine or account is broken");
    expect(describe("propose_model")).toContain("or of another of the owner's dogs with bot_id");
    expect(describe("dog_accounts")).toContain("move it here instead of making a new dog");
    expect(JSON.stringify(tools.find((tool) => tool.name === "propose_model")?.inputSchema)).toContain("bot_id");
  });
});

describe("waiting for a cloud computer run", () => {
  it("says one call waits until the run ends, that later.dog keeps a recorded run's computer awake, and never that it sleeps under one", async () => {
    const { availableTools } = await import("./agents-catalog.ts");
    const run = availableTools({ cloudHome: true } as never).find((tool) => tool.name === "run_on_computer")?.description ?? "";
    expect(run).toContain("Packages stay installed there between runs. One call waits until the command ends, up to wait_minutes (default 4, at most 60). A run still going then keeps going and gives you its run_id. later.dog checks it every 30 seconds, which keeps your computer awake while it runs, past its usual 8 hours awake (a trial still sleeps at 8 hours or when its minutes run out; another provider stops a run at 2 hours), and may wake you when it ends.");
    expect(run).toContain("Do your other work first, then call again with only run_id when you need the result. That call itself waits up to its wait_minutes (default 4), so never sleep or loop before it.");
    expect(run).not.toMatch(/go to sleep|goes to sleep|within 4 minutes|4 more minutes|about 4 minutes/);
  });

  it("names servers, tunnels and preview links as runs, started in the foreground with a short wait", async () => {
    const { availableTools } = await import("./agents-catalog.ts");
    const run = availableTools({ cloudHome: true } as never).find((tool) => tool.name === "run_on_computer")?.description ?? "";
    expect(run).toContain("anything that must keep running, such as a server, tunnel or preview link");
    expect(run).toContain('Use outputs "remote" for checks, servers or scratch work');
    expect(run).toContain("Run a server in the foreground, not through a command that starts it and returns, with wait_minutes 1.");
  });
});


it("leaves passwords and codes to Secure Forms when a screen handoff is needed", async () => {
  const { availableTools } = await import("./agents-catalog.ts");
  const takeover = availableTools({} as never).find((tool) => tool.name === "request_takeover")!;
  expect(takeover.description).toContain("a sign-in no Secure Form can fill");
  expect(takeover.description).toContain("a password or a verification code goes there, never here");
  expect(JSON.stringify(takeover.inputSchema)).toContain("Solve the CAPTCHA on iCloud");
});


it("keeps every device-code handoff rule in the shorter description", async () => {
  const { availableTools } = await import("./agents-catalog.ts");
  const description = availableTools({} as never).find((tool) => tool.name === "request_device_approval")!.description;
  for (const rule of ["For every CLI device-code sign-in", "start it in the background", "pid or check", "Never paste the link or code in chat", "card shows the code and closes on sign-in", "End your turn after calling", "wakes you then or when they ask for a new code", "expired code never wakes you", "never refresh it yourself"]) expect(description).toContain(rule);
});

describe("stopping only named work", () => {
  it("offers an optional nonempty list of exact names and does not treat wait as cancellation", async () => {
    const { availableTools } = await import("./agents-catalog.ts");
    const stop = availableTools({} as never).find((tool) => tool.name === "stop_all")!;
    expect(stop.description).toContain("case-insensitive exact");
    expect(stop.description).toContain('"hold on" or "wait"');
    expect(stop.inputSchema).toMatchObject({ type: "object", additionalProperties: false, properties: {
      only: { type: "array", minItems: 1, maxItems: 100, items: { type: "string", minLength: 1, maxLength: 400 } },
    } });
    expect(stop.inputSchema.required ?? []).not.toContain("only");
  });
});
