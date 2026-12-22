import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { neverConnected, openUnansweredCommands, refusedBeforeSending, UNANSWERED_COMMAND_TEXT, type CommandTicket, type DogCommands } from "./unanswered-commands.ts";

const file = () => join(mkdtempSync(join(tmpdir(), "unanswered-")), "unanswered-commands.json");
const held = { refusal: UNANSWERED_COMMAND_TEXT };

function sending(dog: DogCommands, command: string): CommandTicket {
  const opened = dog.open(command);
  if ("refusal" in opened) throw new Error("held back");
  return opened.ticket;
}

async function ran(dog: DogCommands, command: string, result: { exitCode: number | null; stderr?: string; refused?: boolean } | null, delivered = true) {
  const ticket = sending(dog, command);
  await ticket.send();
  if (result) ticket.saw(result);
  await ticket.close(delivered);
}

describe("a command whose answer never came", () => {
  it("is held back once, then goes through", async () => {
    const dog = openUnansweredCommands(file()).for("dog-1");
    await ran(dog, "./deploy.sh", null, false);
    expect(dog.open("  ./deploy.sh\n")).toEqual(held);
    expect(dog.open("./deploy.sh")).toHaveProperty("ticket");
  });

  it("is what an answer without an exit code leaves behind", async () => {
    const dog = openUnansweredCommands(file()).for("dog-1");
    await ran(dog, "./deploy.sh", { exitCode: null, stderr: "The computer was sent the command and did not answer" });
    expect(dog.open("./deploy.sh")).toEqual(held);
  });

  it("is not left by a command that answered, was refused, never left or reached no running computer", async () => {
    const dog = openUnansweredCommands(file()).for("dog-1");
    await ran(dog, "false", { exitCode: 1 });
    await ran(dog, "slow", { exitCode: 124 });
    await ran(dog, "full", { exitCode: null, refused: true });
    await ran(dog, "asleep", { exitCode: null, stderr: "The computer is not running (it is asleep; wake it first)." });
    const unsent = sending(dog, "unsent");
    await unsent.close(false);
    for (const command of ["false", "slow", "full", "asleep", "unsent"]) expect(dog.open(command)).toHaveProperty("ticket");
  });

  it("includes one that ran but whose answer the dog never got", async () => {
    const dog = openUnansweredCommands(file()).for("dog-1");
    await ran(dog, "./deploy.sh", { exitCode: 0 }, false);
    expect(dog.open("./deploy.sh")).toEqual(held);
  });

  it("is told only once when the dog tries again while the lost call is still finishing", async () => {
    const dog = openUnansweredCommands(file()).for("dog-1");
    let here = true;
    const opened = dog.open("./deploy.sh", () => here);
    if ("refusal" in opened) throw new Error("held back");
    await opened.ticket.send();
    expect(dog.open("./deploy.sh")).toHaveProperty("ticket");
    here = false;
    expect(dog.open("./deploy.sh")).toEqual(held);
    expect(dog.open("./deploy.sh")).toHaveProperty("ticket");
    await opened.ticket.close(false);
    expect(dog.open("./deploy.sh")).toHaveProperty("ticket");
  });

  it("is told for each copy that loses its answer, not once for all of them", async () => {
    const dog = openUnansweredCommands(file()).for("dog-1");
    const here = { first: true, second: true };
    const copy = async (wanted: () => boolean) => {
      const opened = dog.open("pnpm test", wanted);
      if ("refusal" in opened) throw new Error("held back");
      await opened.ticket.send();
      return opened.ticket;
    };
    await copy(() => here.first);
    await copy(() => here.second);
    here.first = false;
    expect(dog.open("pnpm test")).toEqual(held);
    expect(dog.open("pnpm test")).toHaveProperty("ticket");
    here.second = false;
    expect(dog.open("pnpm test")).toEqual(held);
  });

  it("is not remembered past a restart once told, or when the command never ran", async () => {
    const path = file();
    const commands = openUnansweredCommands(path);
    const dog = commands.for("dog-1");
    const refused = sending(dog, "refused while the folder saves");
    await refused.send();
    refused.saw({ exitCode: null, refused: true });
    const opened = dog.open("told while still running", () => false);
    if ("refusal" in opened) throw new Error("held back");
    await opened.ticket.send();
    expect(dog.open("told while still running")).toEqual(held);
    await commands.settled();
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ commands: {} });
  });

  it("is not assumed for a copy that certainly never ran, even when its caller has gone", async () => {
    const dog = openUnansweredCommands(file()).for("dog-1");
    const opened = dog.open("./deploy.sh", () => false);
    if ("refusal" in opened) throw new Error("held back");
    await opened.ticket.send();
    opened.ticket.saw({ exitCode: null, refused: true });
    expect(dog.open("./deploy.sh")).toHaveProperty("ticket");
  });

  it("is not left by a failure to connect or a refusal made before sending", () => {
    expect(neverConnected(new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo"), { code: "ENOTFOUND" }) }))).toBe(true);
    expect(neverConnected(new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) }))).toBe(false);
    const unreachable = (syscall: string) => Object.assign(new Error("no route"), { code: "ENETUNREACH", syscall });
    expect(neverConnected(new TypeError("fetch failed", { cause: unreachable("connect") }))).toBe(true);
    expect(neverConnected(new TypeError("fetch failed", { cause: unreachable("write") }))).toBe(false);
    expect(neverConnected(new TypeError("fetch failed", { cause: new AggregateError([unreachable("connect"), unreachable("connect")]) }))).toBe(true);
    expect(neverConnected(new TypeError("fetch failed", { cause: new AggregateError([unreachable("connect"), unreachable("write")]) }))).toBe(false);
    expect(refusedBeforeSending(Object.assign(new Error("being deleted"), { status: 409 }))).toBe(true);
    expect(refusedBeforeSending(Object.assign(new Error("timed out"), { status: 408 }))).toBe(false);
    expect(refusedBeforeSending(new Error("no answer"))).toBe(false);
  });

  it("is kept when another copy of the same command answers", async () => {
    const dog = openUnansweredCommands(file()).for("dog-1");
    const first = sending(dog, "./deploy.sh");
    const second = sending(dog, "./deploy.sh");
    await first.send();
    await second.send();
    await first.close(false);
    second.saw({ exitCode: 0 });
    await second.close(true);
    expect(dog.open("./deploy.sh")).toEqual(held);
  });

  it("is written down before the command leaves, without its text, and held back after a restart", async () => {
    const path = file();
    const commands = openUnansweredCommands(path);
    const ticket = sending(commands.for("dog-1"), "curl -X POST https://example.invalid/charge");
    await ticket.send();
    const saved = readFileSync(path, "utf8");
    expect(saved).not.toContain("charge");
    expect(Object.keys(JSON.parse(saved).commands)).toHaveLength(1);
    expect(openUnansweredCommands(path).for("dog-1").open("curl -X POST https://example.invalid/charge")).toEqual(held);
  });

  it("leaves nothing on disk once every command has answered", async () => {
    const path = file();
    const commands = openUnansweredCommands(path);
    await ran(commands.for("dog-1"), "ls", { exitCode: 0 });
    await commands.settled();
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ commands: {} });
  });

  it("belongs to the dog that sent it and is forgotten after a day", async () => {
    let clock = 1_000;
    const commands = openUnansweredCommands(file(), { now: () => clock });
    await ran(commands.for("dog-1"), "./deploy.sh", null, false);
    expect(commands.for("dog-2").open("./deploy.sh")).toHaveProperty("ticket");
    clock += 24 * 60 * 60_000 + 1;
    expect(commands.for("dog-1").open("./deploy.sh")).toHaveProperty("ticket");
  });

  it("still lets the command go when the record cannot be written", async () => {
    const commands = openUnansweredCommands(join(file(), "no", "such", "folder.json"));
    await ran(commands.for("dog-1"), "./deploy.sh", null, false);
    expect(commands.for("dog-1").open("./deploy.sh")).toEqual(held);
  });
});
