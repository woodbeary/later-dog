import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { flushDecisionLog } from "../decision-log.ts";
import { Store } from "../store.ts";
import { createSkillRequests, skillCardCopy } from "./skill-requests.ts";

const defaultSelection = (): ModelSelection => ({ instanceId: "claude-1", model: "sonnet" });

describe("createSkillRequests", () => {
  const dirs: string[] = [];

  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await flushDecisionLog(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function setup(fullAccess = false) {
    const dir = mkdtempSync(join(tmpdir(), "skill-req-"));
    dirs.push(dir);
    const store = new Store(defaultSelection);
    const bot = store.createBot({
      name: "Milo",
      modelSelection: { instanceId: "claude-1", model: "sonnet" },
    });
    const callMock = vi.fn();
    const svc = createSkillRequests({
      dataDir: dir,
      store,
      connectorThread: (botId, threadId) => (botId === bot.id && threadId === bot.threadId ? { bot, group: undefined } : null),
      fullAccessForSource: () => fullAccess,
      skillsCall: callMock as unknown as typeof import("../skills-thread.ts").skillsCall,
      now: () => 1_700_000_000_000,
    });
    return { dir, store, bot, callMock, svc };
  }

  it("formats create and update skill card copy with optional warnings", () => {
    expect(skillCardCopy({ action: "create", name: "deploy", gist: "Deploys code", warnings: ["runs shell"] })).toEqual({
      title: 'Enable trick "deploy"?',
      subtitle: "Deploys code\n\nAdds one line to the prompt index; the body is read only when used.\n\nWarnings:\n- runs shell",
      tool: "stage_skill",
    });
    expect(skillCardCopy({ action: "update", name: "deploy", gist: "", warnings: [] }).title).toBe('Update trick "deploy"?');
  });

  it("caps open learned-skill cards at 8 unless full access applies", () => {
    const { svc, bot } = setup(false);
    const text = "---\nname: demo\n---\nbody";
    const sha256 = createHash("sha256").update(text).digest("hex");
    for (let i = 0; i < 8; i += 1) {
      expect(svc.skillProposalPersistence(bot.id, bot.threadId, true)).toEqual({ ok: true });
      svc.appendSkillRequestCard({
        botId: bot.id,
        threadId: bot.threadId,
        staged: { id: `st-${i}`, action: "create", name: `skill-${i}`, gist: "g", source: "conversation", files: [{ path: "SKILL.md", content: text }], sha256, warnings: [] },
      });
    }
    expect(svc.skillProposalPersistence(bot.id, bot.threadId, true)).toEqual({
      ok: false,
      status: 429,
      error: "confirm or cancel an existing learned-skill card first",
    });
    expect(svc.stagedSkillCleanupsForThread(bot.threadId)).toHaveLength(8);
  });

  it("enforces reviewedSha256 and applies matching staged skill writes", async () => {
    const { svc, store, bot, callMock } = setup(false);
    const content = "---\nname: triage\n---\nsteps";
    const sha256 = createHash("sha256").update(content).digest("hex");
    const { requestId } = svc.appendSkillRequestCard({
      botId: bot.id,
      threadId: bot.threadId,
      staged: { id: "st-1", action: "create", name: "triage", gist: "Triage issues", source: "conversation", files: [{ path: "SKILL.md", content }], sha256, warnings: [] },
    });

    const badSha = await svc.resolveSkillRequest({ botId: bot.id, threadId: bot.threadId, requestId, behavior: "allow", reviewedSha256: "wrong" });
    expect(badSha).toEqual({ claimed: true, status: 409, error: "reviewedSha256 must match the skill shown on the approval card" });

    callMock
      .mockResolvedValueOnce({ id: "st-1", action: "create", name: "triage", source: "conversation", sha256 })
      .mockImplementationOnce(async (_b, _m, _id, _sid, opts: { onApplied?: () => void }) => {
        opts?.onApplied?.();
        return { name: "triage", source: "conversation" };
      });
    const ok = await svc.resolveSkillRequest({ botId: bot.id, botName: bot.name, threadId: bot.threadId, requestId, behavior: "allow", reviewedSha256: sha256 });
    expect(ok).toEqual({ claimed: true, outcome: "allowed-once" });
    expect(store.messagesFor(bot.threadId).at(-1)?.card?.answered).toBe("allow");
  });

  it("denies a skill request and marks card dismissed", async () => {
    const { svc, store, bot, callMock } = setup(false);
    const content = "---\nname: deny-me\n---\nbody";
    const sha256 = createHash("sha256").update(content).digest("hex");
    const { requestId } = svc.appendSkillRequestCard({
      botId: bot.id,
      threadId: bot.threadId,
      staged: { id: "st-2", action: "create", name: "deny-me", gist: "g", source: "conversation", files: [{ path: "SKILL.md", content }], sha256, warnings: [] },
    });
    callMock.mockResolvedValueOnce({ rejected: true });
    const res = await svc.resolveSkillRequest({ botId: bot.id, botName: bot.name, threadId: bot.threadId, requestId, behavior: "deny" });
    expect(res).toEqual({ claimed: true, outcome: "rejected" });
    expect(store.messagesFor(bot.threadId).at(-1)?.card).toMatchObject({ answered: "deny", dismissed: true });
  });
});
