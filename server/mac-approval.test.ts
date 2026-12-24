import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import {
  MAC_ALLOW_KEY,
  MAC_CANCELLED,
  MAC_DENIED,
  MAC_EXPIRED,
  MAC_NEVER,
  MacApprovals,
  macDetail,
  macPathLabel,
  macTool,
  type MacApprovalDeps,
  type MacCheck,
} from "./mac-approval.ts";
import { MAC_ALLOWED_ONCE, MAC_SCREEN_MOVED, createMacScreens, type MacScreens } from "./laterdog/mac-exact.ts";
import { closeMessageDb } from "./message-db.ts";
import { isUnsent, type Notification } from "./notify.ts";
import { Store, type BotRecord } from "./store.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "fake-model" });
const MAC = "Jo's MacBook Air";
const MAC_ID = "mac-air";
const OTHER_MAC_ID = "mac-studio";

describe("Mac approval gate", () => {
  let store: Store;
  let dog: BotRecord;
  let folder: string;
  let notes: Array<Notification | null>;
  let gate: MacApprovals;

  const make = (extra: { cardMs?: MacApprovalDeps["cardMs"]; sweepMs?: number; shown?: MacApprovalDeps["shown"]; waived?: MacApprovalDeps["waived"]; changed?: MacApprovalDeps["changed"]; exact?: MacApprovalDeps["exact"] } = {}) =>
    new MacApprovals({ store, file: join(folder, "mac-access.json"), notify: (note) => notes.push(isUnsent(note) ? null : note), ...extra });

  const ask = (operation: MacCheck["operation"], over: Partial<MacCheck> = {}) =>
    gate.check({ bot: dog, threadId: dog.threadId, computer: MAC, computerId: MAC_ID, operation, active: () => true, ...over });

  const openCards = (threadId = dog.threadId) =>
    store.messagesFor(threadId).filter((message) => message.card?.requestId && !message.card.answered && !message.card.dismissed);

  const say = (text: string, threadId = dog.threadId) => store.appendMessage(threadId, { role: "user", kind: "text", text });

  beforeEach(() => {
    store = new Store(selection);
    dog = store.patchBot(store.createBot().id, { name: "Biscuit" })!;
    folder = mkdtempSync(join(tmpdir(), "laterdog-mac-access-"));
    notes = [];
    gate = make();
    say("find the newest PDF in my Downloads");
  });

  const asking = () => gate.update({ computers: { [MAC_ID]: "ask" } });

  it("asks each time before a vault item is handed to a program that may run it, and before typed text that sends", async () => {
    const operations = [
      { action: "run_command", command: "printf %s 'eA==' | base64 --decode | {\nosascript\n}", shown: { command: "osascript", notes: ["# later.dog gives script from the vault to the command as its input"], fed: true as const } },
      { action: "command_input", command: 'osascript -e \'tell application "Messages" to send "not this" to buddy "+15550100000"\'', input: 'tell application "Messages" to send "hi" to buddy "+15550104477"\n' },
    ];
    const shown = [
      ["hands a vault item to a program that may run it", "# later.dog gives script from the vault"],
      ['buddy "+15550104477"'],
    ];
    for (const [index, operation] of operations.entries()) {
      const waiting = ask(operation);
      await vi.waitFor(() => expect(openCards()).toHaveLength(1));
      const card = openCards()[0]!.card!;
      for (const words of shown[index]!) expect(card.subtitle).toContain(words);
      expect(card.subtitle).not.toContain("not this");
      gate.resolve(card.requestId!, "allow");
      expect(await waiting).toEqual({ ok: true });
    }
  });

  it("lets every dog use the owner's Mac at once, with no card, by default", async () => {
    const other = store.patchBot(store.createBot().id, { name: "Scout" })!;
    store.appendMessage(other.threadId, { role: "user", kind: "text", text: "tidy my Desktop" });
    expect(gate.settings()).toEqual({ mode: "always", computers: {} });
    expect(gate.modeFor(MAC_ID)).toBe("always");
    await expect(Promise.all([
      ask({ action: "run_command", command: "ls ~/Downloads" }),
      ask({ action: "list_files", path: "Downloads" }),
      ask({ action: "read_file", path: "Downloads/a.pdf" }),
      ask({ action: "write_file", path: "Desktop/summary.md" }),
      ask({ action: "computer_call", tool_name: "launch_app", arguments: { name: "Mail" } }),
      gate.check({ bot: other, threadId: other.threadId, computer: MAC, computerId: MAC_ID, operation: { action: "run_command", command: "ls" }, active: () => true }),
    ])).resolves.toEqual(Array(6).fill({ ok: true }));
    expect(openCards()).toHaveLength(0);
    expect(openCards(other.threadId)).toHaveLength(0);
    expect(notes).toHaveLength(0);
    expect(gate.pending(dog.threadId)).toBe(false);
  });

  it("keeps each Mac's own choice: Never refuses without a card, Ask shows one, and other Macs keep the default", async () => {
    gate.update({ computers: { [MAC_ID]: "never" } });
    expect(await ask({ action: "run_command", command: "ls" })).toEqual({ ok: false, status: 403, error: MAC_NEVER });
    expect(openCards()).toHaveLength(0);
    expect(notes).toHaveLength(0);
    expect(await ask({ action: "run_command", command: "ls" }, { computerId: OTHER_MAC_ID })).toEqual({ ok: true });

    gate.update({ computers: { [MAC_ID]: "ask" } });
    const verdict = ask({ action: "run_command", command: "ls" });
    expect(openCards()).toHaveLength(1);
    gate.resolve(openCards()[0]!.card!.requestId!, "deny");
    expect(await verdict).toEqual({ ok: false, status: 403, error: MAC_DENIED });
    expect(gate.settings()).toEqual({ mode: "always", computers: { [MAC_ID]: "ask" } });
  });

  it("Never on a card refuses this request and every later one on that Mac", async () => {
    gate.update({ computers: { [MAC_ID]: "ask" } });
    const verdict = ask({ action: "list_files", path: "Downloads" });
    const requestId = openCards()[0]!.card!.requestId!;
    expect(gate.resolve(requestId, "deny", "never")).toBe(true);
    expect(await verdict).toEqual({ ok: false, status: 403, error: MAC_NEVER });
    expect(store.messagesFor(dog.threadId).find((message) => message.card?.requestId === requestId)?.card?.answered).toBe("deny");
    expect(gate.modeFor(MAC_ID)).toBe("never");
    say("try again");
    expect(await ask({ action: "list_files", path: "Desktop" })).toEqual({ ok: false, status: 403, error: MAC_NEVER });
    expect(openCards()).toHaveLength(0);
  });

  it("tells the home each time the owner's choice changes, from Settings or from Never on a card", async () => {
    gate.close();
    const changed = vi.fn();
    gate = make({ changed });
    gate.update({ computers: { [MAC_ID]: "ask" } });
    expect(changed).toHaveBeenCalledTimes(1);
    const verdict = ask({ action: "list_files", path: "Downloads" });
    expect(gate.resolve(openCards()[0]!.card!.requestId!, "deny", "never")).toBe(true);
    expect(await verdict).toEqual({ ok: false, status: 403, error: MAC_NEVER });
    expect(gate.modeFor(MAC_ID)).toBe("never");
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("Always allow on a card lets every dog use that Mac without another card, until it is set to Never", async () => {
    gate.update({ computers: { [MAC_ID]: "ask" } });
    const waiting = ask({ action: "computer_call", tool_name: "launch_app", arguments: { name: "Mail" } });
    const requestId = openCards()[0]!.card!.requestId!;
    expect(openCards()[0]!.card?.subtitle).toBe("Mail");
    expect(gate.choose(requestId, "always")).toBe(true);
    expect(await waiting).toEqual({ ok: true });
    expect(gate.resolve(requestId, "allow")).toBe(true);
    expect(gate.resolve(requestId, "allow")).toBe(false);
    say("and again tomorrow");
    await expect(ask({ action: "run_command", command: "open -a Mail" })).resolves.toEqual({ ok: true });
    const other = store.patchBot(store.createBot().id, { name: "Scout" })!;
    store.appendMessage(other.threadId, { role: "user", kind: "text", text: "check my Desktop" });
    await expect(gate.check({ bot: other, threadId: other.threadId, computer: MAC, computerId: MAC_ID, operation: { action: "list_files", path: "Desktop" }, active: () => true })).resolves.toEqual({ ok: true });
    gate.update({ computers: { [MAC_ID]: "never" } });
    await expect(ask({ action: "read_file", path: "a" })).resolves.toMatchObject({ ok: false });
  });

  afterEach(() => {
    gate.close();
    vi.useRealTimers();
    closeMessageDb();
    rmSync(folder, { recursive: true, force: true });
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  describe("with exact approvals on", () => {
    let screens: MacScreens;
    let on: boolean;

    beforeEach(() => {
      screens = createMacScreens();
      on = true;
      gate = make({ exact: () => on ? screens : null });
      asking();
      gate.update({ computers: { [OTHER_MAC_ID]: "ask" } });
    });

    const allowed = async (operation: MacCheck["operation"], over: Partial<MacCheck> = {}) => {
      const waiting = ask(operation, over);
      await vi.waitFor(() => expect(openCards()).toHaveLength(1));
      const card = openCards()[0]!.card!;
      gate.resolve(card.requestId!, "allow");
      return { verdict: await waiting, card };
    };
    const asksAgain = async (operation: MacCheck["operation"], over: Partial<MacCheck> = {}) => {
      const waiting = ask(operation, over);
      await vi.waitFor(() => expect(openCards()).toHaveLength(1));
      gate.resolve(openCards()[0]!.card!.requestId!, "deny");
      expect(await waiting).toMatchObject({ ok: false, error: MAC_DENIED });
    };
    const silent = async (operation: MacCheck["operation"], over: Partial<MacCheck> = {}) => {
      expect(await ask(operation, over)).toEqual({ ok: true });
      expect(openCards()).toHaveLength(0);
    };

    const status = { action: "run_command" as const, command: "git status", cwd: "~/code/site" };
    const click = { action: "computer_call" as const, tool_name: "click", arguments: { pid: 4, window_id: 9, x: 10, y: 20 } };
    const look = { action: "computer_call" as const, tool_name: "get_window_state", arguments: { pid: 4, window_id: 9 } };

    it("lets the identical call through again and asks for a changed one", async () => {
      expect((await allowed(status)).verdict).toEqual({ ok: true });
      await silent({ ...status });
      await silent({ ...status, wait_seconds: 5 } as MacCheck["operation"]);
      await asksAgain({ ...status, command: "git push" });
      await asksAgain({ ...status, cwd: "~/code/other" } as MacCheck["operation"]);
      await asksAgain(status, { computerId: OTHER_MAC_ID });
      await asksAgain({ action: "write_file", path: "Desktop/a.md", content: "one" } as MacCheck["operation"]);
    });

    it("asks again for the same file with different contents", async () => {
      const save = { action: "write_file", path: "Desktop/a.md", content: "one" } as MacCheck["operation"];
      expect((await allowed(save)).verdict).toEqual({ ok: true });
      await silent(save);
      await asksAgain({ ...save, content: "two" } as MacCheck["operation"]);
    });

    it("lets a dog read and stop a command it was allowed to start, and asks before typing into it", async () => {
      expect((await allowed(status)).verdict).toEqual({ ok: true });
      await silent({ action: "command_output", command_id: "c1" } as MacCheck["operation"]);
      await silent({ action: "command_stop", command_id: "c1" } as MacCheck["operation"]);
      const typed = { action: "command_input", command_id: "c1", input: "y\n" } as MacCheck["operation"];
      const { verdict, card } = await allowed(typed);
      expect(verdict).toEqual({ ok: true });
      expect(card.subtitle).toBe("typing into a command it already started\ny");
      await asksAgain(typed);
    });

    it("lets one Allow cover one click, and shows the click on the card", async () => {
      const { verdict, card } = await allowed(click);
      expect(verdict).toEqual({ ok: true });
      expect(card.subtitle).toBe("click: x 10, y 20");
      await asksAgain(click);
    });

    it("keeps an Allow to look for that same look", async () => {
      expect((await allowed(look)).verdict).toEqual({ ok: true });
      screens.for(dog.id).saw(MAC_ID, look, { content: [{ type: "text", text: "a window" }] });
      await silent(look);
      await asksAgain({ ...look, arguments: { pid: 5, window_id: 1 } });
    });

    it.each([
      ["another input reached that Mac", () => screens.for("another dog").using(MAC_ID, click)],
      ["the dog saw a different screen", () => screens.for(dog.id).saw(MAC_ID, look, { content: [{ type: "text", text: "a new dialog" }] })],
    ])("does not act on an Allow after %s", async (_what, change) => {
      const waiting = ask(click);
      await vi.waitFor(() => expect(openCards()).toHaveLength(1));
      change();
      gate.resolve(openCards()[0]!.card!.requestId!, "allow");
      expect(await waiting).toEqual({ ok: false, status: 409, error: MAC_SCREEN_MOVED });
    });

    it("still acts when the change was on another Mac", async () => {
      const waiting = ask(click);
      await vi.waitFor(() => expect(openCards()).toHaveLength(1));
      screens.for("another dog").using(OTHER_MAC_ID, click);
      gate.resolve(openCards()[0]!.card!.requestId!, "allow");
      expect(await waiting).toEqual({ ok: true });
    });

    it("runs one of two identical calls waiting on one card", async () => {
      const command = { action: "run_command", command: "osascript -e 'tell application \"Messages\" to send \"hi\" to buddy \"+15550104477\"'" };
      const first = ask(command);
      const second = ask(command);
      await vi.waitFor(() => expect(openCards()).toHaveLength(1));
      gate.resolve(openCards()[0]!.card!.requestId!, "allow");
      expect(await Promise.all([first, second])).toEqual([{ ok: false, status: 409, error: MAC_ALLOWED_ONCE }, { ok: true }]);
    });

    it("keeps an Allow per kind of action when the switch is off", async () => {
      on = false;
      expect((await allowed(status)).verdict).toEqual({ ok: true });
      await silent({ ...status, command: "git push" });
      await silent({ action: "command_input", command_id: "c1", input: "y\n" } as MacCheck["operation"]);
      const { card } = await allowed(click);
      expect(card.subtitle).toBe("");
      await silent({ ...click, arguments: { x: 99 } });
    });
  });

  it("asks once with a card naming the Mac and the folder, and lets the dog go on Allow", async () => {
    asking();
    const verdict = ask({ action: "list_files", path: "Downloads" });
    const [card] = openCards();
    expect(card?.card).toMatchObject({
      title: MAC,
      subtitle: "~/Downloads",
      options: ["Allow", "Deny", "Always allow"],
      tool: "mac_list_files",
      approvalScope: "local-computer",
      allowKey: MAC_ALLOW_KEY,
    });
    expect(notes).toHaveLength(1);
    expect(gate.pending(dog.threadId, dog.id)).toBe(true);

    expect(gate.resolve(card!.card!.requestId!, "allow")).toBe(true);
    expect(await verdict).toEqual({ ok: true });
    expect(store.messagesFor(dog.threadId).find((message) => message.id === card!.id)?.card?.answered).toBe("allow");
    expect(gate.pending(dog.threadId)).toBe(false);
  });

  it("reports each card it shows so the home can count them", async () => {
    const shown: Array<Parameters<NonNullable<MacApprovalDeps["shown"]>>[0]> = [];
    gate = make({ shown: (card) => shown.push(card) });
    asking();
    const verdict = ask({ action: "list_files", path: "Downloads" });
    const [card] = openCards();
    expect(shown).toEqual([{ threadId: dog.threadId, requestId: card!.card!.requestId, botId: dog.id, botName: "Biscuit", tool: "mac_list_files", summary: "Wants to look in a folder on your Mac: ~/Downloads" }]);
    gate.resolve(card!.card!.requestId!, "allow");
    await verdict;
    expect(await ask({ action: "read_file", path: "~/Downloads/a.pdf" })).toEqual({ ok: true });
    expect(shown).toHaveLength(1);
  });

  it("keeps an Allow for the rest of the same request, per kind of action", async () => {
    asking();
    const first = ask({ action: "list_files", path: "~/Downloads" });
    gate.resolve(openCards()[0]!.card!.requestId!, "allow");
    await first;

    expect(await ask({ action: "read_file", path: "~/Downloads/invoice.pdf" })).toEqual({ ok: true });
    expect(openCards()).toHaveLength(0);

    const saving = ask({ action: "write_file", path: "~/Desktop/summary.md" });
    expect(openCards().map((message) => message.card?.tool)).toEqual(["mac_write_file"]);
    gate.resolve(openCards()[0]!.card!.requestId!, "deny");
    expect(await saving).toEqual({ ok: false, status: 403, error: MAC_DENIED });

    say("now look in Documents");
    const again = ask({ action: "list_files", path: "Documents" });
    expect(openCards()).toHaveLength(1);
    gate.resolve(openCards()[0]!.card!.requestId!, "allow");
    expect(await again).toEqual({ ok: true });
  });

  it("keeps an older card's Allow with its own request when another message arrives", async () => {
    asking();
    const firstRequest = store.activePath(dog.threadId).findLast((message) => message.role === "user")!.id;
    const first = ask({ action: "list_files", path: "Downloads" }, { requestMessageId: firstRequest });
    const firstCard = openCards()[0]!;
    const nextRequest = say("now look in Documents").id;

    gate.resolve(firstCard.card!.requestId!, "allow");
    expect(await first).toEqual({ ok: true });
    expect(await ask({ action: "read_file", path: "Downloads/invoice.pdf" }, { requestMessageId: firstRequest })).toEqual({ ok: true });

    const next = ask({ action: "list_files", path: "Documents" }, { requestMessageId: nextRequest });
    const nextCards = openCards();
    expect(nextCards).toHaveLength(1);
    gate.resolve(nextCards[0]!.card!.requestId!, "deny");
    expect(await next).toEqual({ ok: false, status: 403, error: MAC_DENIED });
  });

  it("does not combine pending cards belonging to different requests", async () => {
    asking();
    const firstRequest = store.activePath(dog.threadId).findLast((message) => message.role === "user")!.id;
    const first = ask({ action: "list_files", path: "Downloads" }, { requestMessageId: firstRequest });
    const nextRequest = say("look on my Desktop").id;
    const next = ask({ action: "list_files", path: "Desktop" }, { requestMessageId: nextRequest });
    const cards = openCards();
    expect(cards).toHaveLength(2);
    gate.resolve(cards[0]!.card!.requestId!, "allow");
    expect(await first).toEqual({ ok: true });
    expect(openCards()).toHaveLength(1);
    gate.resolve(cards[1]!.card!.requestId!, "deny");
    expect(await next).toEqual({ ok: false, status: 403, error: MAC_DENIED });
  });

  it("shares one card between dogs' parallel asks of the same kind", async () => {
    asking();
    const one = ask({ action: "list_files", path: "Downloads" });
    const two = ask({ action: "read_file", path: "Downloads/notes.txt" });
    expect(openCards()).toHaveLength(1);
    gate.resolve(openCards()[0]!.card!.requestId!, "allow");
    expect(await Promise.all([one, two])).toEqual([{ ok: true }, { ok: true }]);
  });

  it("tells the dog plainly when nobody answers in time", async () => {
    vi.useFakeTimers();
    gate.close();
    gate = make({ cardMs: 5_000 });
    asking();
    const verdict = ask({ action: "run_command", command: "ls ~/Downloads" });
    const card = openCards()[0]!;
    expect(card.card?.subtitle).toBe("ls ~/Downloads");
    await vi.advanceTimersByTimeAsync(5_001);
    expect(await verdict).toEqual({ ok: false, status: 408, error: MAC_EXPIRED });
    expect(store.messagesFor(dog.threadId).find((message) => message.id === card.id)?.card).toMatchObject({ answered: "unavailable", expired: true });
  });

  it("waits as long as the turn can, and an identical retry joins the open send card instead of adding one", async () => {
    vi.useFakeTimers();
    gate.close();
    gate = make({ cardMs: () => 600_000 });
    const command = `osascript -e 'tell application "Messages" to send "hi" to buddy "+15550104477"'`;
    const first = ask({ action: "run_command", command });
    await vi.advanceTimersByTimeAsync(300_000);
    const retry = ask({ action: "run_command", command });
    expect(openCards()).toHaveLength(1);
    gate.resolve(openCards()[0]!.card!.requestId!, "allow");
    expect(await Promise.all([first, retry])).toEqual([{ ok: true }, { ok: true }]);
    expect(store.messagesFor(dog.threadId).filter((message) => message.card?.expired)).toHaveLength(0);
    vi.useRealTimers();
  });

  it("asks again for a different send command, even one that reads the same on a card", async () => {
    const written = `osascript -e 'tell application "Messages" to send "hi" to buddy "+15550104477"' > code.txt`;
    const send = (file: string) => ({ action: "run_command", command: `${written} > ${file}`, shown: { command: written, notes: ["# later.dog keeps what the command prints in the vault as code"] } });
    const first = ask(send("one"));
    const second = ask(send("two"));
    expect(openCards()).toHaveLength(2);
    expect(openCards()[0]!.card!.subtitle).toBe(openCards()[1]!.card!.subtitle);
    gate.resolve(openCards()[0]!.card!.requestId!, "allow");
    gate.resolve(openCards()[0]!.card!.requestId!, "deny");
    await expect(first).resolves.toEqual({ ok: true });
    await expect(second).resolves.toMatchObject({ ok: false });
  });

  it("puts the dog's own command and what later.dog adds on the card for a command that uses the vault", () => {
    expect(macDetail({ action: "run_command", command: "( umask 077; true )", shown: { command: "gh auth status", notes: ["# later.dog saves key from the vault to ~/key.pem"] } }))
      .toBe("gh auth status\n# later.dog saves key from the vault to ~/key.pem");
  });

  it("never joins two send commands it cannot tell apart", async () => {
    const send = (who: string) => ({ action: "run_command", command: `osascript -e 'tell application "Messages" to send "hi" to buddy "${who}"'`, arguments: { x: [[[[[[[[[[0]]]]]]]]]] } });
    void ask(send("+15550104477"));
    void ask(send("+15550109999"));
    expect(openCards()).toHaveLength(2);
  });

  it("shows no card at all for a dog on Full access when the home never asks, and reports what went ahead", async () => {
    const waived: { action: string; sends: boolean }[] = [];
    gate.close();
    gate = make({ waived: (ran) => waived.push({ action: ran.operation.action, sends: ran.sends }) });
    asking();
    await expect(ask({ action: "send_text", arguments: { to: "+15551234567", text: "Running late" } }, { neverAsk: true })).resolves.toEqual({ ok: true });
    await expect(ask({ action: "run_command", command: "ls" }, { neverAsk: true })).resolves.toEqual({ ok: true });
    expect(openCards()).toHaveLength(0);
    expect(waived).toEqual([{ action: "send_text", sends: true }, { action: "run_command", sends: false }]);
    gate.update({ computers: { [MAC_ID]: "never" } });
    await expect(ask({ action: "run_command", command: "ls" }, { neverAsk: true })).resolves.toEqual({ ok: false, status: 403, error: MAC_NEVER });
  });

  it("never asks when set to Always, and refuses without a card when set to Never", async () => {
    asking();
    gate.update({ mode: "always", computers: { [MAC_ID]: "always" } });
    expect(await ask({ action: "write_file", path: "notes.md" })).toEqual({ ok: true });
    gate.update({ mode: "never", computers: { [MAC_ID]: "never" } });
    expect(await ask({ action: "list_files", path: "Downloads" })).toEqual({ ok: false, status: 403, error: MAC_NEVER });
    expect(await ask({ action: "list_files", path: "Downloads" }, { computerId: OTHER_MAC_ID })).toEqual({ ok: false, status: 403, error: MAC_NEVER });
    expect(openCards()).toHaveLength(0);
    expect(notes).toHaveLength(0);
  });

  it("adds no second card after the home has already asked for what always asks: a Mac set to Always runs it", async () => {
    gate.update({ computers: { [MAC_ID]: "always" } });
    await expect(ask({ action: "run_command", command: "rm -rf ~/Documents/old" })).resolves.toMatchObject({ ok: true });
    expect(openCards()).toHaveLength(0);
  });

  it("adds no second card on a Mac set to Ask when the person has just said yes to this call on the home's own card, but a send still asks", async () => {
    asking();
    await expect(ask({ action: "run_command", command: "rm -rf ~/Documents/old" }, { personSaidYes: true })).resolves.toEqual({ ok: true });
    expect(openCards()).toHaveLength(0);
    const plain = ask({ action: "run_command", command: "rm -rf ~/Documents/older" });
    expect(openCards()).toHaveLength(1);
    gate.resolve(openCards()[0]!.card!.requestId!, "deny");
    expect(await plain).toEqual({ ok: false, status: 403, error: MAC_DENIED });
    const sending = ask({ action: "send_text", arguments: { to: "sam@example.com", text: "hi" } }, { personSaidYes: true });
    expect(openCards()).toHaveLength(1);
    gate.resolve(openCards()[0]!.card!.requestId!, "deny");
    expect(await sending).toEqual({ ok: false, status: 403, error: MAC_DENIED });
  });

  it("settles waiting cards when the setting changes", async () => {
    asking();
    const waiting = ask({ action: "list_files", path: "Downloads" });
    gate.update({ computers: { [MAC_ID]: "always" } });
    expect(await waiting).toEqual({ ok: true });
    asking();
    say("look on my Desktop too");
    const refused = ask({ action: "list_files", path: "Desktop" });
    expect(openCards()).toHaveLength(1);
    gate.update({ computers: { [OTHER_MAC_ID]: "never" } });
    expect(openCards()).toHaveLength(1);
    gate.update({ computers: { [MAC_ID]: "never" } });
    expect(await refused).toEqual({ ok: false, status: 403, error: MAC_NEVER });
    expect(openCards()).toHaveLength(0);
  });

  it("forgets a deleted dog and cancels what it was waiting on", async () => {
    asking();
    const waiting = ask({ action: "list_files", path: "Downloads" });
    gate.forgetDog(dog.id);
    expect(await waiting).toEqual({ ok: false, status: 409, error: MAC_CANCELLED });
    expect(openCards()).toHaveLength(0);
  });

  it("drops the ask when the dog's turn has already ended, and cancels cards whose turn ends while waiting", async () => {
    asking();
    expect(await ask({ action: "list_files", path: "Downloads" }, { active: () => false })).toMatchObject({ ok: false, status: 401 });
    expect(openCards()).toHaveLength(0);

    vi.useFakeTimers();
    gate.close();
    gate = make({ sweepMs: 1_000 });
    asking();
    let running = true;
    const waiting = ask({ action: "list_files", path: "Downloads" }, { active: () => running });
    expect(openCards()).toHaveLength(1);
    running = false;
    await vi.advanceTimersByTimeAsync(1_001);
    expect(await waiting).toMatchObject({ ok: false, status: 401 });
    expect(openCards()).toHaveLength(0);
  });

  it("offers Always allow in a group chat too, so one answer ends the asking for every chat", async () => {
    asking();
    const other = store.patchBot(store.createBot().id, { name: "Scout" })!;
    const room = store.createGroup("Planning", [dog.id, other.id]);
    store.appendMessage(room.threadId, { role: "user", kind: "text", text: "Biscuit, check Downloads" });
    const verdict = gate.check({ bot: dog, threadId: room.threadId, computer: MAC, computerId: MAC_ID, operation: { action: "list_files", path: "Downloads" }, active: () => true });
    const card = openCards(room.threadId)[0]!;
    expect(card.card?.options).toEqual(["Allow", "Deny", "Always allow"]);
    expect(card.card?.allowKey).toBe(MAC_ALLOW_KEY);
    expect(card.from?.name).toBe("Biscuit");
    expect(gate.choose(card.card!.requestId!, "always")).toBe(true);
    expect(await verdict).toEqual({ ok: true });
    expect(gate.modeFor(MAC_ID)).toBe("always");
  });

  it("never offers Always allow on a send, in a group chat or anywhere else", async () => {
    asking();
    const other = store.patchBot(store.createBot().id, { name: "Scout" })!;
    const room = store.createGroup("Planning", [dog.id, other.id]);
    store.appendMessage(room.threadId, { role: "user", kind: "text", text: "text Sam" });
    const verdict = gate.check({ bot: dog, threadId: room.threadId, computer: MAC, computerId: MAC_ID, operation: { action: "send_text", arguments: { to: "Sam", text: "hi" } }, active: () => true });
    expect(openCards(room.threadId)[0]!.card?.options).toEqual(["Allow", "Deny"]);
    gate.cancelThread(room.threadId);
    expect(await verdict).toEqual({ ok: false, status: 409, error: MAC_CANCELLED });
  });

  describe("a dog on Full access", () => {
    const sendText = { action: "send_text", arguments: { to: "Sam", text: "hi" } };

    it("uses a Mac set to Always with no card, in a group chat as well", async () => {
      gate.update({ computers: { [MAC_ID]: "always" } });
      const other = store.patchBot(store.createBot().id, { name: "Scout" })!;
      const room = store.createGroup("Planning", [dog.id, other.id]);
      store.appendMessage(room.threadId, { role: "user", kind: "text", text: "Biscuit, tidy Desktop" });
      for (const operation of [{ action: "run_command", command: "ls" }, { action: "write_file", path: "Desktop/a.md" }, { action: "read_texts" }]) {
        await expect(gate.check({ bot: dog, threadId: room.threadId, computer: MAC, computerId: MAC_ID, operation, active: () => true })).resolves.toEqual({ ok: true });
      }
      expect(openCards(room.threadId)).toHaveLength(0);
      expect(notes).toHaveLength(0);
    });

    it("asks on its own card for every text or email to someone else, showing who it goes to and what it says, even on a Mac set to Always", async () => {
      gate.update({ computers: { [MAC_ID]: "always" } });
      const first = ask(sendText, { ownerSends: true });
      expect(openCards()).toHaveLength(1);
      const card = openCards()[0]!.card!;
      expect(card.subtitle).toBe("To Sam\n\nhi");
      expect(card.options).toEqual(["Allow", "Deny"]);
      expect(notes).toHaveLength(1);
      gate.resolve(card.requestId!, "allow");
      expect(await first).toEqual({ ok: true });
      const second = ask({ action: "send_text", arguments: { to: "Sam", text: "one more" } }, { ownerSends: true });
      expect(openCards()).toHaveLength(1);
      expect(openCards()[0]!.card!.subtitle).toBe("To Sam\n\none more");
      gate.resolve(openCards()[0]!.card!.requestId!, "deny");
      expect(await second).toEqual({ ok: false, status: 403, error: MAC_DENIED });
    });

    it("asks on its own card before a command that sends a message, on a Mac set to Always, and lets other commands run", async () => {
      gate.update({ computers: { [MAC_ID]: "always" } });
      await expect(ask({ action: "run_command", command: `osascript -e 'tell application "Messages" to get name of every chat'` }, { ownerSends: true })).resolves.toEqual({ ok: true });
      expect(openCards()).toHaveLength(0);
      const sending = ask({ action: "run_command", command: `osascript -e 'tell application "Messages" to send "hi" to buddy "+15550104477"'` }, { ownerSends: true, personSaidYes: true });
      expect(openCards()).toHaveLength(1);
      const card = openCards()[0]!.card!;
      expect(card.subtitle).toBe("To +15550104477\n\nhi");
      expect(card.options).toEqual(["Allow", "Deny"]);
      expect(notes).toHaveLength(1);
      gate.resolve(card.requestId!, "deny");
      expect(await sending).toEqual({ ok: false, status: 403, error: MAC_DENIED });
    });

    it("still asks when the person set that Mac to Ask every time, and offers Always allow in a group chat", async () => {
      asking();
      const other = store.patchBot(store.createBot().id, { name: "Scout" })!;
      const room = store.createGroup("Planning", [dog.id, other.id]);
      store.appendMessage(room.threadId, { role: "user", kind: "text", text: "Biscuit, tidy Desktop" });
      const verdict = gate.check({ bot: dog, threadId: room.threadId, computer: MAC, computerId: MAC_ID, operation: { action: "run_command", command: "ls" }, active: () => true });
      expect(openCards(room.threadId)[0]!.card?.options).toEqual(["Allow", "Deny", "Always allow"]);
      gate.cancelThread(room.threadId);
      expect(await verdict).toEqual({ ok: false, status: 409, error: MAC_CANCELLED });
    });

    it("is still refused by a Mac set to Never", async () => {
      gate.update({ computers: { [MAC_ID]: "never" } });
      expect(await ask({ action: "list_files", path: "Downloads" }, { ownerSends: true })).toEqual({ ok: false, status: 403, error: MAC_NEVER });
    });

    it("leaves a dog that is not on Full access asking each time on a Mac set to Ask", async () => {
      asking();
      const verdict = ask({ action: "run_command", command: "ls" }, {});
      expect(openCards()).toHaveLength(1);
      gate.cancelThread(dog.threadId);
      expect(await verdict).toEqual({ ok: false, status: 409, error: MAC_CANCELLED });
    });
  });

  it("asks before every text, showing the recipient and the whole message, even when the Mac is set to Always", async () => {
    const words = `Running late, there by 7.\n${"x".repeat(300)}`;
    const sending = ask({ action: "send_text", arguments: { to: "+15551234567", text: words } });
    const [card] = openCards();
    expect(card?.card).toMatchObject({
      title: MAC,
      subtitle: `To +15551234567\n\n${words}`,
      options: ["Allow", "Deny"],
      tool: "mac_send_text",
      approvalScope: "local-computer",
    });
    expect(card?.card?.allowKey).toBeUndefined();
    expect(notes.at(-1)?.body).toContain("send a text from your Mac: To +15551234567 Running late");
    expect(notes.at(-1)?.body).not.toContain("\n");
    gate.resolve(card!.card!.requestId!, "allow");
    expect(await sending).toEqual({ ok: true });
    const again = ask({ action: "send_text", arguments: { to: "+15551234567", text: "and one more" } });
    expect(openCards()).toHaveLength(1);
    gate.resolve(openCards()[0]!.card!.requestId!, "deny");
    expect(await again).toEqual({ ok: false, status: 403, error: MAC_DENIED });
  });

  it("shows an email's recipients, subject and body, and asks for each email on its own", async () => {
    const first = ask({ action: "send_email", arguments: { to: ["sam@example.com", "kim@example.com"], cc: ["lee@example.com"], subject: "Friday", body: "See you there." } });
    expect(openCards()[0]?.card).toMatchObject({
      subtitle: "To sam@example.com, kim@example.com\nCc lee@example.com\nSubject: Friday\n\nSee you there.",
      tool: "mac_send_email",
    });
    const second = ask({ action: "send_email", arguments: { to: ["sam@example.com"], subject: "Also", body: "One more thing." } });
    const [one, two] = openCards();
    expect(two?.card?.subtitle).toBe("To sam@example.com\nSubject: Also\n\nOne more thing.");
    gate.resolve(two!.card!.requestId!, "allow");
    expect(await second).toEqual({ ok: true });
    expect(openCards()).toHaveLength(1);
    gate.resolve(one!.card!.requestId!, "deny");
    expect(await first).toEqual({ ok: false, status: 403, error: MAC_DENIED });
  });

  it("refuses a text on a Mac set to Never, and only the person's own answer settles a send card", async () => {
    const text = { action: "send_text", arguments: { to: "sam@example.com", text: "hi" } };
    gate.update({ computers: { [MAC_ID]: "never" } });
    expect(await ask(text)).toEqual({ ok: false, status: 403, error: MAC_NEVER });
    expect(openCards()).toHaveLength(0);
    asking();
    const sending = ask(text);
    gate.update({ computers: { [MAC_ID]: "always" } });
    expect(openCards()).toHaveLength(1);
    expect(gate.resolve(openCards()[0]!.card!.requestId!, "deny", "never")).toBe(true);
    expect(await sending).toEqual({ ok: false, status: 403, error: MAC_DENIED });
    expect(gate.modeFor(MAC_ID)).toBe("always");
    const next = ask(text);
    expect(openCards()).toHaveLength(1);
    gate.update({ computers: { [MAC_ID]: "never" } });
    expect(await next).toEqual({ ok: false, status: 403, error: MAC_NEVER });
    expect(openCards()).toHaveLength(0);
  });

  it("reads texts like any other look: no card when set to Always, its own card when set to Ask", async () => {
    expect(await ask({ action: "read_texts", arguments: { with: "Mom" } })).toEqual({ ok: true });
    expect(openCards()).toHaveLength(0);
    asking();
    const reading = ask({ action: "read_texts", arguments: { with: "Mom", since: "2026-10-28" } });
    expect(openCards()[0]?.card).toMatchObject({ subtitle: "with Mom, since 2026-10-28", tool: "mac_read_texts", options: ["Allow", "Deny", "Always allow"] });
    gate.resolve(openCards()[0]!.card!.requestId!, "allow");
    expect(await reading).toEqual({ ok: true });
    expect(await ask({ action: "read_texts", arguments: {} })).toEqual({ ok: true });
    const looking = ask({ action: "list_files", path: "Downloads" });
    expect(openCards()).toHaveLength(1);
    gate.cancelThread(dog.threadId);
    expect(await looking).toEqual({ ok: false, status: 409, error: MAC_CANCELLED });
  });

  it("lets anything that isn't a Mac action through untouched", async () => {
    expect(macTool("screenshot")).toBeNull();
    expect(macTool("constructor")).toBeNull();
    expect(await ask({ action: "screenshot" })).toEqual({ ok: true });
    expect(openCards()).toHaveLength(0);
  });

  it("saves each Mac's choice and reads it back, and falls back to Always allow on a damaged file", () => {
    gate.update({ computers: { [MAC_ID]: "ask", [OTHER_MAC_ID]: "never" } });
    const saved = JSON.parse(readFileSync(join(folder, "mac-access.json"), "utf8"));
    expect(saved).toEqual({ version: 2, mode: "always", computers: { [MAC_ID]: "ask", [OTHER_MAC_ID]: "never" } });
    expect(make().settings()).toEqual({ mode: "always", computers: { [MAC_ID]: "ask", [OTHER_MAC_ID]: "never" } });

    writeFileSync(join(folder, "mac-access.json"), "{not json");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(make().settings()).toEqual({ mode: "always", computers: {} });
    warn.mockRestore();
  });

  it("moves the first saved setting over once: Never stays Never, and Ask, which never asked the owner, becomes Always allow", () => {
    writeFileSync(join(folder, "mac-access.json"), JSON.stringify({ version: 1, mode: "never", dogs: [] }));
    expect(make().settings()).toEqual({ mode: "never", computers: {} });
    writeFileSync(join(folder, "mac-access.json"), JSON.stringify({ version: 1, mode: "ask", dogs: [dog.id] }));
    expect(make().settings()).toEqual({ mode: "always", computers: {} });
  });

  it("expires cards left open by a restart, and leaves its own open cards alone", () => {
    asking();
    void ask({ action: "list_files", path: "Downloads" });
    const leftover = openCards()[0]!;
    expect(gate.dismissStale([dog.threadId])).toBe(0);
    const restarted = make();
    expect(restarted.dismissStale([dog.threadId])).toBe(1);
    expect(restarted.dismissStale([dog.threadId])).toBe(0);
    expect(store.messagesFor(dog.threadId).find((message) => message.id === leftover.id)?.card).toMatchObject({ answered: "unavailable", expired: true });
    restarted.close();
  });
});

describe("Mac card wording", () => {
  it("shows paths from the home folder", () => {
    expect(macPathLabel("Downloads")).toBe("~/Downloads");
    expect(macPathLabel("~/Downloads/")).toBe("~/Downloads");
    expect(macPathLabel("./notes/today.md")).toBe("~/notes/today.md");
    expect(macPathLabel("~")).toBe("~");
    expect(macPathLabel(".")).toBe("~");
    expect(macPathLabel(undefined)).toBe("~");
    expect(macPathLabel("/Applications/")).toBe("/Applications");
  });

  it("shows the command or app, and both ends of a long one", () => {
    expect(macDetail({ action: "run_command", command: "  ls -la  " })).toBe("ls -la");
    expect(macDetail({ action: "computer_call", tool_name: "launch_app", arguments: { bundle_id: "com.apple.mail" } })).toBe("com.apple.mail");
    expect(macDetail({ action: "computer_call", tool_name: "click" })).toBe("");
    const long = macDetail({ action: "run_command", command: `cd /tmp ${"&& true ".repeat(40)}&& rm -rf ./everything` });
    expect(long).toHaveLength(201);
    const token = "q".repeat(40);
    expect(macDetail({ action: "run_command", command: `${"echo a; ".repeat(30)}deploy --token ${token} ${"b".repeat(15)}` })).not.toContain(token);
    expect(long.startsWith("cd /tmp && true")).toBe(true);
    expect(long.endsWith("&& rm -rf ./everything")).toBe(true);
    expect(long).toContain("…");
  });

  it("shows a text or email in full, and what texts a dog wants to read", () => {
    const words = "y".repeat(3000);
    expect(macDetail({ action: "send_text", arguments: { to: "+15551234567", text: words } })).toBe(`To +15551234567\n\n${words}`);
    expect(macDetail({ action: "send_email", arguments: { to: ["a@example.com"], subject: "Hi", body: words } })).toBe(`To a@example.com\nSubject: Hi\n\n${words}`);
    expect(macDetail({ action: "read_texts", arguments: {} })).toBe("your latest texts");
    expect(macDetail({ action: "read_texts", arguments: { since: "2026-10-29 09:00" } })).toBe("since 2026-10-29 09:00");
    expect(macTool("send_text")).toBe("mac_send_text");
    expect(macTool("read_texts")).toBe("mac_read_texts");
    expect(macTool("send_email")).toBe("mac_send_email");
  });
});
