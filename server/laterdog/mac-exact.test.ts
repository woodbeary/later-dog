import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { SharedComputerOperation } from "../shared-computers.ts";
import {
  UNANSWERED_MAC_INPUT_TEXT,
  UNANSWERED_MAC_TYPED_TEXT,
  answerWasLost,
  carriedYes,
  createMacScreens,
  macCallDigest,
  macExactDetail,
  screenUse,
  type MacScreens,
} from "./mac-exact.ts";
import { onceOnMac } from "./mac-unanswered.ts";
import { openUnansweredCommands, type UnansweredCommands } from "./unanswered-commands.ts";

const MAC = "3f9c2a4e-8b1d-4c6e-9a7f-2d5e8c1b0a93";
const OK = { content: [{ type: "text", text: "done" }] };
const click: SharedComputerOperation = { action: "computer_call", tool_name: "click", arguments: { pid: 4, window_id: 9, x: 10, y: 20 } };
const look: SharedComputerOperation = { action: "computer_call", tool_name: "get_window_state", arguments: { pid: 4, window_id: 9 } };
const typed: SharedComputerOperation = { action: "command_input", command_id: "0b7c2f7e-58b6-4e0f-9a57-0d6f3a1c2b11", input: "yes\n" };

describe("sending to a lent Mac once", () => {
  let folder: string;
  let store: UnansweredCommands;
  let screens: MacScreens;
  let sent: SharedComputerOperation[];

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "laterdog-mac-exact-"));
    store = openUnansweredCommands(join(folder, "unanswered.json"));
    screens = createMacScreens();
    sent = [];
  });

  afterEach(async () => {
    await store.settled();
    rmSync(folder, { recursive: true, force: true });
  });

  const call = (operation: SharedComputerOperation, answer: () => Promise<unknown>, on = true, computer = MAC) =>
    onceOnMac(store.for("dog"), computer, operation, () => true, (handOver) => handOver(() => {
      sent.push(operation);
      return answer();
    }), on ? screens.for("dog") : null);

  const answered = async () => OK;
  const dropped = async (): Promise<unknown> => { throw new Error("Computer disconnected. An in-flight action may have completed; inspect before retrying."); };
  const stopped = async () => ({ content: [{ type: "text", text: "Computer control stopped. An action already admitted by the driver may have completed." }], isError: true });
  const held = (text: string) => ({ content: [{ type: "text", text }], isError: true });

  it.each([
    ["a click", click, UNANSWERED_MAC_INPUT_TEXT],
    ["typed text", { action: "computer_call", tool_name: "type_text", arguments: { text: "send it" } } as SharedComputerOperation, UNANSWERED_MAC_INPUT_TEXT],
    ["input to a running command", typed, UNANSWERED_MAC_TYPED_TEXT],
  ])("does not send %s again straight after a lost answer", async (_what, operation, refusal) => {
    await expect(call(operation, dropped)).rejects.toThrow("may have completed");
    expect(await call(operation, answered)).toEqual(held(refusal));
    expect(sent).toHaveLength(1);
    expect(await call(operation, answered)).toEqual(OK);
    expect(sent).toHaveLength(2);
  });

  it("treats a driver that stopped mid-action as a lost answer", async () => {
    expect(await call(click, stopped)).toMatchObject({ isError: true });
    expect(await call(click, answered)).toEqual(held(UNANSWERED_MAC_INPUT_TEXT));
    expect(sent).toHaveLength(1);
  });

  it("lets a plain refusal from the Mac be sent again at once", async () => {
    await call(click, async () => held("click: element_index has a value a lent screen does not accept"));
    expect(await call(click, answered)).toEqual(OK);
    expect(sent).toHaveLength(2);
  });

  it("releases a held click once the dog has looked at that Mac's screen", async () => {
    await expect(call(click, dropped)).rejects.toThrow();
    await call(look, answered);
    expect(await call(click, answered)).toEqual(OK);
    expect(sent).toHaveLength(3);
  });

  it("keeps the click held when the look failed or was of another Mac", async () => {
    await expect(call(click, dropped)).rejects.toThrow();
    await call(look, stopped);
    await call(look, answered, true, "9d1e4b2a-1111-4222-8333-444455556666");
    expect(await call(click, answered)).toEqual(held(UNANSWERED_MAC_INPUT_TEXT));
  });

  it("holds neither a different click, the same click on another Mac, nor one the Mac never took", async () => {
    await expect(call(click, dropped)).rejects.toThrow();
    expect(await call({ ...click, arguments: { ...click.arguments, x: 11 } }, answered)).toEqual(OK);
    expect(await call(click, answered, true, "9d1e4b2a-1111-4222-8333-444455556666")).toEqual(OK);
    const never = async (): Promise<unknown> => { throw Object.assign(new Error("never confirmed"), { didNotRun: true }); };
    await expect(call(typed, never)).rejects.toThrow("never confirmed");
    expect(await call(typed, answered)).toEqual(OK);
  });

  it("sends clicks and command input as before with the switch off", async () => {
    for (const operation of [click, typed]) {
      await expect(call(operation, dropped, false)).rejects.toThrow();
      expect(await call(operation, answered, false)).toEqual(OK);
    }
    expect(sent).toHaveLength(4);
  });
});

describe("what an Allow is bound to", () => {
  it("changes with the tool, any argument, the computer and the screen", () => {
    const base = macCallDigest("mac_computer_call", MAC, click, "1\nabc");
    expect(macCallDigest("mac_computer_call", MAC, { ...click, computer_id: MAC }, "1\nabc")).toBe(base);
    for (const other of [
      macCallDigest("mac_run_command", MAC, click, "1\nabc"),
      macCallDigest("mac_computer_call", "other", click, "1\nabc"),
      macCallDigest("mac_computer_call", MAC, click, "2\nabc"),
      macCallDigest("mac_computer_call", MAC, { ...click, tool_name: "double_click" }, "1\nabc"),
      macCallDigest("mac_computer_call", MAC, { ...click, arguments: { ...click.arguments, y: 21 } }, "1\nabc"),
    ]) expect(other).not.toBe(base);
  });

  it("reads a command as the dog wrote it, with the vault items it names", () => {
    const wrapped = (path: string, note: string) => ({ action: "run_command", command: `wrapper ${path}`, shown: { command: "gh auth status", notes: [note] } });
    const first = macCallDigest("mac_run_command", MAC, wrapped("/tmp/one", "# token from the vault"));
    expect(macCallDigest("mac_run_command", MAC, wrapped("/tmp/two", "# token from the vault"))).toBe(first);
    expect(macCallDigest("mac_run_command", MAC, wrapped("/tmp/one", "# another item from the vault"))).not.toBe(first);
  });

  it("ignores how long the dog is willing to wait", () => {
    const run = { action: "run_command", command: "ls" };
    expect(macCallDigest("mac_run_command", MAC, { ...run, wait_seconds: 3 })).toBe(macCallDigest("mac_run_command", MAC, run));
  });

  it("counts every screen action it does not know as input", () => {
    expect(screenUse({ action: "computer_call", tool_name: "something_new" })).toBe("input");
    expect(screenUse({ action: "computer_call", tool_name: "browser_dialog", arguments: { action: "accept" } })).toBe("input");
    expect(screenUse({ action: "computer_call", tool_name: "browser_dialog", arguments: { action: "inspect" } })).toBe("view");
    expect(screenUse({ action: "run_command" })).toBeNull();
  });

  it("puts the action itself on the card", () => {
    expect(macExactDetail(click)).toBe("click: x 10, y 20");
    expect(macExactDetail(typed)).toBe("typing into a command it already started\nyes");
    expect(macExactDetail({ action: "command_input", input: "hunter2", shown: { input: "the saved password" } })).toBe("typing into a command it already started\nthe saved password");
    expect(macExactDetail({ action: "run_command", command: "ls" })).toBeNull();
  });

  it("carries a yes from an earlier card only to the Mac it was asked about", () => {
    expect(carriedYes(true, true, MAC)).toEqual({ personSaidYes: true, named: { computer_id: MAC } });
    expect(carriedYes(true, true, undefined)).toEqual({ personSaidYes: false, named: {} });
    expect(carriedYes(true, false, MAC)).toEqual({ personSaidYes: false, named: {} });
    expect(carriedYes(false, true, MAC)).toEqual({ personSaidYes: true, named: {} });
  });

  it("counts only an unclear answer as lost", () => {
    expect(answerWasLost({ isError: true, content: [{ type: "text", text: "Computer-control transport closed" }] })).toBe(true);
    expect(answerWasLost({ isError: true, content: [{ type: "text", text: "element not found" }] })).toBe(false);
    expect(answerWasLost(OK)).toBe(false);
  });
});
