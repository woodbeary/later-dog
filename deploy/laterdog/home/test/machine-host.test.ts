import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", async () => await import("./fake-containers.ts"));

const { FAKE_IMAGE, FakeId, fakeContext, resetWorld } = await import("./fake-containers.ts");
const { HomeOutbound, MACHINE_CHECK_MS, MACHINE_LINGER_MS, MachineHost, SCHEDULED_PATIENCE_MS } = await import("../src/machine-host.ts");
type MachineStop = import("../src/machine-host.ts").MachineStop;
type MachineStart = import("../src/machine-host.ts").MachineStart;

class Box extends MachineHost {
  override defaultPort = 8080;
  readonly stops: MachineStop[] = [];
  readonly ran: string[] = [];
  starts: () => MachineStart = () => ({ image: FAKE_IMAGE, instance: "standard-1", labels: { size: "standard" } });

  protected machineStart(): MachineStart {
    return this.starts();
  }

  override onStop(ended: MachineStop): void {
    this.stops.push(ended);
  }

  async tick(): Promise<void> {
    this.ran.push("tick");
  }

  async neverDone(): Promise<void> {
    this.ran.push("neverDone");
    await new Promise<never>(() => {});
  }
}

Box.outboundHandlers = {
  echo: async (request, _env, context) => Response.json({ url: request.url, context }),
};

function box(ctx = fakeContext(new FakeId("BOXES", "b1"))) {
  return { ctx, box: new Box(ctx as never, {} as never) };
}

async function turns(count = 5): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => resetWorld());
afterEach(() => { vi.useRealTimers(); });

describe("the engine a home owns", () => {
  it("starts one computer for everyone who asks at once, on the image and size the home names, with its hosts routed", async () => {
    const { ctx, box: home } = box();
    await home.setOutboundByHost("mail.internal", "echo", { token: "t" });
    expect(ctx.machine.intercepts.size).toBe(0);
    const [, , answer] = await Promise.all([home.startAndWaitForPorts(), home.startAndWaitForPorts(), home.containerFetch(new Request("https://b1.example/y"))]);
    expect(await answer.text()).toBe("home BOXES /y");
    expect(ctx.machine.starts).toBe(1);
    expect(ctx.machine.started).toMatchObject({ image: FAKE_IMAGE, instance: "standard-1", labels: { size: "standard" }, enableInternet: true });
    expect(ctx.machine.intercepts.get("mail.internal")?.props).toEqual({ className: "Box", containerId: ctx.id.toString(), method: "echo", params: { token: "t" } });
    expect(ctx.machine.lingerMs).toBe(MACHINE_LINGER_MS);
    expect(await home.getState()).toEqual({ status: "healthy" });
  });

  it("refuses a route it has no handler for", async () => {
    const { box: home } = box();
    await expect(home.setOutboundByHost("mail.internal", "post")).rejects.toThrow("No outbound handler post for Box");
  });

  it("answers in the words the home's retry already understands when the computer cannot start or drops the connection", async () => {
    const { ctx, box: home } = box();
    home.starts = () => {
      throw new Error("no image");
    };
    const failed = await home.containerFetch(new Request("https://b1.example/"));
    expect(failed.status).toBe(500);
    expect(await failed.text()).toBe("Failed to start container: no image");

    home.starts = () => ({ image: FAKE_IMAGE, instance: "standard-1", labels: {} });
    await home.startAndWaitForPorts();
    ctx.container.getTcpPort = () => ({ fetch: async () => { throw new Error("Network connection lost."); } });
    const dropped = await home.containerFetch(new Request("https://b1.example/"));
    expect(dropped.status).toBe(500);
    expect(await dropped.text()).toBe("Container suddenly disconnected, try again");
  });

  it("runs what the home scheduled from its own alarm, and tells the home once when its computer has stopped", async () => {
    const { ctx, box: home } = box();
    await home.startAndWaitForPorts();
    await home.schedule(0, "tick");
    expect(home.scheduled("tick")).toHaveLength(1);
    expect(await ctx.storage.getAlarm()).not.toBeNull();
    const before = Date.now();
    await home.alarm();
    expect(home.ran).toEqual(["tick"]);
    expect(home.scheduled("tick")).toEqual([]);
    const next = (await ctx.storage.getAlarm())!;
    expect(next).toBeGreaterThanOrEqual(before + MACHINE_CHECK_MS);
    expect(next).toBeLessThanOrEqual(Date.now() + MACHINE_CHECK_MS);

    await home.stop();
    expect(ctx.machine.signals).toBe(1);
    ctx.machine.exit?.();
    await turns();
    expect(home.stops).toEqual([{ exitCode: 0, reason: "exit" }]);
    expect(await home.getState()).toEqual({ status: "stopped" });
    await home.alarm();
    expect(home.stops).toHaveLength(1);
    expect(await ctx.storage.getAlarm()).toBeNull();
  });

  it("goes on to what is due next when one scheduled check never finishes, and says which one it left", async () => {
    const { box: home } = box();
    await home.startAndWaitForPorts();
    await home.schedule(0, "neverDone");
    await home.schedule(0, "tick");
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const alarm = home.alarm();
    await vi.advanceTimersByTimeAsync(SCHEDULED_PATIENCE_MS - 1);
    expect(home.ran).toEqual(["neverDone"]);
    await vi.advanceTimersByTimeAsync(1);
    await alarm;
    expect(home.ran).toEqual(["neverDone", "tick"]);
    expect(said.mock.calls.map(([line]) => String(line))).toEqual([`laterdog home: neverDone has run for over ${SCHEDULED_PATIENCE_MS / 1000} s; what is due after it goes ahead`]);
    said.mockRestore();
  });

  it("asks the computer to stop once nothing has used it for its sleep time", async () => {
    const { ctx, box: home } = box();
    await home.startAndWaitForPorts();
    home.sleepAfter = 0;
    home.renewActivityTimeout();
    await home.alarm();
    expect(ctx.machine.signals).toBe(1);
  });

  it("picks its running computer back up when the object restarts: keeps it alive, routes its hosts and watches it", async () => {
    const first = box();
    await first.box.setOutboundByHost("mail.internal", "echo", { token: "t" });
    await first.box.startAndWaitForPorts();
    first.ctx.machine.intercepts.clear();
    first.ctx.machine.lingerMs = null;
    const again = new Box(first.ctx as never, {} as never);
    await Promise.all(first.ctx.pending.splice(0));
    expect(first.ctx.machine.lingerMs).toBe(MACHINE_LINGER_MS);
    expect([...first.ctx.machine.intercepts.keys()]).toEqual(["mail.internal"]);
    expect(await again.getState()).toEqual({ status: "healthy" });
    await again.stop();
    first.ctx.machine.exit?.();
    await turns();
    expect(again.stops).toEqual([{ exitCode: 0, reason: "exit" }]);
  });
});

describe("the Worker entrypoint a home's computer reaches its outbound hosts through", () => {
  it("hands each request to the handler its class registered, with the home's own parameters", async () => {
    const props = { className: "Box", containerId: "c1", method: "echo", params: { token: "t" } };
    const answer = await new HomeOutbound({ props } as never, {} as never).fetch(new Request("http://mail.internal/send"));
    expect(await answer.json()).toEqual({ url: "http://mail.internal/send", context: { containerId: "c1", className: "Box", params: { token: "t" } } });
  });

  it("refuses a host no handler was registered for", async () => {
    const props = { className: "Box", containerId: "c1", method: "post" };
    const answer = await new HomeOutbound({ props } as never, {} as never).fetch(new Request("http://elsewhere/"));
    expect(answer.status).toBe(520);
    expect(await answer.text()).toBe("Origin is disallowed");
  });
});
