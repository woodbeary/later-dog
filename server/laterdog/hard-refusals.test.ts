import { expect, it } from "vitest";
import { alwaysRefused } from "./hard-refusals.ts";
import type { OwnerGuardContext } from "./owner-guard.ts";

const full: OwnerGuardContext = {
  cwd: "/data/.laterdog/task-workspaces/dog/chat", workspaceRoots: ["/data/.laterdog/task-workspaces/dog/chat"], fullAccess: true,
  git: { currentBranch: async () => "main", defaultBranch: async () => "main" },
};
const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command } });

it("refuses force-pushing the default branch and deleting a remote repository even on Full access", async () => {
  expect((await alwaysRefused(bash("git push --force origin main"), full))?.permissionDecision).toBe("deny");
  expect((await alwaysRefused(bash("cd /tmp/repo && git push -f"), full))?.permissionDecisionReason).toMatch(/refused/);
  expect((await alwaysRefused(bash("gh repo delete woodbeary/old --yes"), full))?.permissionDecisionReason).toMatch(/deleting a remote repository/);
  expect((await alwaysRefused({ tool_name: "mcp__github__delete_repository", tool_input: { owner: "a", repo: "b" } }, full))?.permissionDecision).toBe("deny");
});

it("lets Full access deletes, ordinary pushes and a force-push of the dog's own branch through", async () => {
  for (const command of ["rm -rf /var/tmp/scratch", "git push origin main", "git push --force-with-lease origin my-branch", "rm -rf ~/old-build"]) {
    expect(await alwaysRefused(bash(command), full), command).toBeNull();
  }
});
