import { describe, expect, it } from "vitest";
import { wentAheadView } from "../../shared/went-ahead.ts";
import { askedEntry, connectorEntry, macEntry, neverAskOn, neverAsks, wentAheadRow } from "./never-ask.ts";

const describeTool = (tool: string) => tool.includes("stripe") ? { app: "Stripe", label: "Create payment" } : { app: null, label: tool };

describe("never asking on Full access", () => {
  it("is off unless the home turns it on, and only covers dogs on Full access", () => {
    expect(neverAskOn(undefined)).toBe(false);
    expect(neverAsks({}, true)).toBe(false);
    expect(neverAsks({ neverAskOnFullAccess: true }, false)).toBe(false);
    expect(neverAsks({ neverAskOnFullAccess: true }, true)).toBe(true);
  });

  it("names the tool, what it did and why, in a few words", () => {
    expect(macEntry({ action: "send_text", arguments: { to: "+15551234567", text: "Running late" } }, true, 1)).toEqual({
      tool: "Mac", action: "texted +15551234567", skipped: "asks before anything that could send a message from your Mac", detail: "Running late", at: 1,
    });
    expect(macEntry({ action: "run_command", command: "cd ~/heloc\npython3 - <<'E'\nprint(1)\nE" }, true, 1).action).toBe("ran cd ~/heloc (+3 lines)");
    expect(askedEntry({ tool: "Bash", input: { command: "git push --no-verify origin claude/x", description: "Publish the fix branch" } }, "pushes code without running its checks", describeTool, 2))
      .toEqual({ tool: "Shell", action: "ran git push --no-verify origin claude/x", skipped: "asks before it pushes code without running its checks", reason: "Publish the fix branch", at: 2 });
    expect(askedEntry({ tool: "mcp__stripe__create_payment", input: { amount: 5 } }, "pays or moves money from a connected app", describeTool, 3).action).toBe("create payment");
    expect(connectorEntry("Gmail", [{ label: "Send email", arguments: { to: "ana@example.com", subject: "Lunch" } }], 4))
      .toEqual({ tool: "Gmail", action: "send email to ana@example.com", skipped: "asks before it sends or posts as you", detail: "Lunch", at: 4 });
  });

  it("keeps one quiet row per reply, adding to it until the person writes again", () => {
    expect(macEntry({ action: "command_input", input: "hunter2-hunter2\n", shown: { input: "the saved password" } }, false, 1).detail).toBe("the saved password");
    const vault = macEntry({ action: "run_command", command: "export A=1\n{\ngh pr list\n}", shown: { command: "gh pr list", notes: ["# later.dog puts gh from the vault in A"] } }, false, 1);
    expect([vault.action, vault.detail]).toEqual(["ran gh pr list", "gh pr list\n# later.dog puts gh from the vault in A"]);
    const first = macEntry({ action: "run_command", command: "ls" }, false, 1);
    const fresh = wentAheadRow([{ id: "u1", role: "user", kind: "text" }], first);
    expect(fresh).toEqual({ tool: { name: "notice: Without asking · ran ls", ok: true, wentAhead: [first] } });
    const second = macEntry({ action: "delete_file", path: "~/old.txt" }, false, 2);
    const recent = [{ id: "u1", role: "user", kind: "text" }, { id: "a1", role: "bot", kind: "activity", tool: fresh.tool }];
    expect(wentAheadRow(recent, second)).toEqual({ messageId: "a1", tool: { name: "notice: 2 without asking", ok: true, wentAhead: [first, second] } });
    expect(wentAheadRow([...recent, { id: "u2", role: "user", kind: "text" }], second).messageId).toBeUndefined();
  });

  it("masks keys and tokens before anything is cut, in the label, the reason and the code", () => {
    const key = `sk-proj-${"a1B2".repeat(8)}`;
    const token = "q7".repeat(20);
    const ran = askedEntry({ tool: "Bash", input: { command: `echo ${"a".repeat(30)} && export API_TOKEN=${token}`, description: `Call it with ${key}` } }, "leaves the sandbox", describeTool, 1);
    expect(JSON.stringify(ran)).not.toContain("q7q7");
    expect(JSON.stringify(ran)).not.toContain("a1B2a1B2");
    const code = connectorEntry(null, [{ label: "Run code", slug: "COMPOSIO_PROXY_EXECUTE", arguments: { code_to_execute: `client = Client(api_key="${key}")\nclient.send()` } }], 2);
    expect(code.detail).toContain("client.send()");
    expect(code.detail).not.toContain("a1B2a1B2");
    const sent = connectorEntry("Slack", [{ label: "Send message", slug: "SLACK_SEND_MESSAGE", arguments: { channel: `ghp_${"z4".repeat(18)}`, text: "hi" } }], 3);
    expect(sent.action).not.toContain("z4z4");
    const wrote = macEntry({ action: "write_file", path: `/Users/x/exports/2026/backups/nightly/${key}.env` }, false, 4);
    expect(wrote.action).not.toContain("a1B2");
  });

  it("shows what an unread call did, and leaves a plain tool's own code argument alone", () => {
    const unread = (args: unknown) => connectorEntry(null, [{ label: "Run code", slug: "COMPOSIO_PROXY_EXECUTE", arguments: args }], 1);
    expect(unread({ tool_slug: "COMPOSIO_REMOTE_WORKBENCH", arguments: { code: "print(1)\nprint(2)" } }).detail).toBe("print(1)\nprint(2)");
    expect(unread({ endpoint: "/repos/o/r", method: "DELETE" })).toMatchObject({ tool: "Connected app", detail: "DELETE /repos/o/r", skipped: "asks before it runs code in your apps" });
    expect(connectorEntry("Shop", [{ label: "Apply discount", slug: "SHOP_APPLY_DISCOUNT", arguments: { code: "SPRING" } }], 1).detail).toBeUndefined();
  });

  it("still shows a row written before this as one short line", () => {
    expect(wentAheadView({ name: "notice: Full access, so it went ahead without asking: run a command on your Mac (ls -la)." }, 5)).toEqual({
      label: "Without asking · run a command on your Mac",
      entries: [{ tool: "", action: "run a command on your Mac", skipped: "", detail: "ls -la", at: 5 }],
    });
    expect(wentAheadView({ name: "notice: Something else." })).toBeNull();
  });
});
