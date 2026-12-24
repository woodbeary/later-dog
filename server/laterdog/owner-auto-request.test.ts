import { describe, expect, it } from "vitest";
import type { RequestOutcome } from "../contracts.ts";
import type { GitLookup } from "./owner-guard.ts";
import { settleOwnerAutoPermission } from "./owner-auto-request.ts";

const workspace = "/srv/laterdog/task-workspaces/dog-1/thread-1";
const git: GitLookup = { currentBranch: async () => "main", defaultBranch: async () => "main" };

function settle(command: string, fullAccess: boolean, tool = "Bash") {
  const calls: string[] = [];
  return settleOwnerAutoPermission({ tool, command }, {
    guard: { cwd: workspace, workspaceRoots: [workspace], tempRoots: ["/tmp"], home: "/data", git, fullAccess },
    allow: async (): Promise<RequestOutcome> => { calls.push("allow"); return "allowed-once"; },
    deny: async (message) => { calls.push(`deny: ${message}`); return "rejected"; },
    hold: (question) => calls.push(`card: ${question}`),
    holdAlways: (hit) => calls.push(`always card: ${hit.id}`),
    isCurrent: () => true,
    approved: () => calls.push("approved"),
    refused: (refusal) => calls.push(`refused: ${refusal.rule}`),
    failed: (failure) => calls.push(`failed: ${failure}`),
  }).then((settled) => ({ settled, calls }));
}

describe("a Full access dog deleting outside its workspace", () => {
  it("goes ahead without a card, for a named folder and for a path in a variable", async () => {
    expect(await settle("rm -rf /data/v3work", true)).toEqual({ settled: "approved", calls: ["allow", "approved"] });
    expect(await settle('rm -rf "$W"', true)).toEqual({ settled: "approved", calls: ["allow", "approved"] });
  });

  it("still asks on a card when the dog is not on Full access", async () => {
    const asked = await settle("rm -rf /data/v3work", false);
    expect(asked.settled).toBe("held");
    expect(asked.calls).toEqual(["card: This deletes /data/v3work and everything in it, outside this dog's workspace and /tmp. Allow only if you want it gone."]);
    const unreadable = await settle('rm -rf "$W"', false);
    expect(unreadable.settled).toBe("held");
    expect(unreadable.calls).toHaveLength(1);
    expect(unreadable.calls[0]).toMatch(/^card: This deletes .* and everything in it/);
  });

  it("still refuses a force-push to the default branch, with no card", async () => {
    expect(await settle("git push --force origin main", true)).toEqual({
      settled: "refused",
      calls: ["deny: later.dog refused this: force-pushing main, the repository's default branch, is never allowed. Push a new branch and open a pull request instead.", "refused: force-push-default-branch"],
    });
  });
});

describe("a step that waits for the owner", () => {
  async function held(command: string) {
    const calls: string[] = [];
    const settled = await settleOwnerAutoPermission({ tool: "Bash", command }, {
      guard: { cwd: workspace, workspaceRoots: [workspace], tempRoots: ["/tmp"], home: "/data", git, fullAccess: false },
      allow: async (): Promise<RequestOutcome> => { calls.push("allow"); return "allowed-once"; },
      deny: async () => { calls.push("deny"); return "rejected"; },
      holdForOwner: () => calls.push("card"),
      isCurrent: () => true,
      approved: () => calls.push("approved"),
      refused: (refusal) => calls.push(`refused: ${refusal.rule}`),
      failed: (failure) => calls.push(`failed: ${failure}`),
    });
    return { settled, calls };
  }

  it("shows a card in place of the answer", async () => {
    expect(await held("git push origin main")).toEqual({ settled: "held", calls: ["card"] });
  });

  it("is still refused when it hits the guard", async () => {
    expect(await held("git push --force origin main")).toEqual({ settled: "refused", calls: ["deny", "refused: force-push-default-branch"] });
  });
});
