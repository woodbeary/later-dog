import { createHash, randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { SkillRequestCardData } from "../../shared/skill-request.ts";
import { appendDecision } from "../decision-log.ts";
import { json } from "../harness/http.ts";
import type { listStagedSkillWrites } from "../skills.ts";
import { skillsCall } from "../skills-thread.ts";
import type { BotRecord, GroupRecord, Store } from "../store.ts";

export type StagedSkillListing = Omit<
  ReturnType<typeof listStagedSkillWrites>[number],
  "files" | "baseSha256" | "baseAppliedStageId"
>;

export interface SkillRequestsDeps {
  dataDir: string;
  store: Pick<Store, "bot" | "botByThread" | "activePath" | "messagesFor" | "appendMessage" | "patchMessage">;
  connectorThread(botId: string, threadId: string): { bot: BotRecord; group: GroupRecord | undefined } | null;
  fullAccessForSource(botId: string, threadId: string): boolean;
  skillsCall?: typeof skillsCall;
  now?: () => number;
  suggestionDenied?(botId: string, name: string): void;
}

export type SkillResolutionResult =
  | { claimed: false }
  | { claimed: true; status: number; error: string }
  | { claimed: true; outcome: "allowed-once" | "rejected"; alreadySettled?: true };

export function stagedSkillListing(staged: ReturnType<typeof listStagedSkillWrites>[number]): StagedSkillListing {
  const { files: _files, baseSha256: _baseSha256, baseAppliedStageId: _baseAppliedStageId, ...listing } = staged;
  return listing;
}

export function skillCardCopy(staged: { action: "create" | "update"; name: string; gist: string; warnings: string[] }): {
  title: string;
  subtitle: string;
  tool: string;
} {
  const warnings = staged.warnings.length ? `\n\nWarnings:\n- ${staged.warnings.join("\n- ")}` : "";
  return {
    title: staged.action === "create"
      ? `Enable trick "${staged.name}"?`
      : `Update trick "${staged.name}"?`,
    subtitle: `${staged.gist || staged.name}\n\nAdds one line to the prompt index; the body is read only when used.${warnings}`,
    tool: "stage_skill",
  };
}

export function sendSkillResolution(res: ServerResponse, result: SkillResolutionResult): boolean {
  if (!result.claimed) return false;
  if ("error" in result) {
    json(res, result.status, { error: result.error });
    return true;
  }
  json(res, 200, { ok: true, outcome: result.outcome, alreadySettled: result.alreadySettled });
  return true;
}

export interface SkillRequests {
  skillProposalPersistence(botId: string, threadId: string, opensCard?: boolean): { ok: true } | { ok: false; status: number; error: string };
  stagedSkillCleanupsForThread(threadId: string): Array<{ botId: string; stagedId: string }>;
  rejectDeletedThreadSkillStages(cleanups: Array<{ botId: string; stagedId: string }>): void;
  appendSkillRequestCard(args: {
    botId: string;
    threadId: string;
    applied?: boolean;
    suggested?: boolean;
    previous?: SkillRequestCardData["previous"];
    staged: {
      id: string;
      action: "create" | "update";
      name: string;
      gist: string;
      source: string;
      files: Array<{ path: string; content: string }>;
      sha256: string;
      warnings: string[];
    };
  }): { requestId: string; summary: string };
  resolveSkillRequest(args: {
    botId: string;
    botName?: string;
    threadId: string;
    requestId: string;
    behavior: "allow" | "deny" | "answer";
    reviewedSha256?: string;
  }): Promise<SkillResolutionResult>;
}

export function createSkillRequests(deps: SkillRequestsDeps): SkillRequests {
  const { store, dataDir } = deps;
  const callSkills = deps.skillsCall ?? skillsCall;
  const now = deps.now ?? Date.now;

  function skillProposalPersistence(botId: string, threadId: string, opensCard = true) {
    if (!store.bot(botId)) {
      return { ok: false as const, status: 403, error: "unknown sender" };
    }
    if (!deps.connectorThread(botId, threadId)) {
      return { ok: false as const, status: 403, error: "source conversation does not belong to sender" };
    }
    if (!opensCard || deps.fullAccessForSource(botId, threadId)) return { ok: true as const };
    const openRequests = store.activePath(threadId).filter(
      (message) =>
        message.card?.skillRequest?.botId === botId &&
        !message.card.answered &&
        !message.card.dismissed,
    ).length;
    return openRequests >= 8
      ? { ok: false as const, status: 429, error: "confirm or cancel an existing learned-skill card first" }
      : { ok: true as const };
  }

  function stagedSkillCleanupsForThread(threadId: string): Array<{ botId: string; stagedId: string }> {
    const directOwner = store.botByThread(threadId)?.id;
    const seen = new Set<string>();
    const cleanups: Array<{ botId: string; stagedId: string }> = [];
    for (const message of store.messagesFor(threadId)) {
      const request = message.card?.skillRequest;
      const botId = message.from?.botId ?? directOwner;
      if (!request || !botId) continue;
      const key = `${botId}:${request.stagedId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      cleanups.push({ botId, stagedId: request.stagedId });
    }
    return cleanups;
  }

  function rejectDeletedThreadSkillStages(cleanups: Array<{ botId: string; stagedId: string }>): void {
    for (const cleanup of cleanups) {
      void callSkills(cleanup.botId, "rejectStagedSkillWrite", cleanup.botId, cleanup.stagedId).catch(() => {});
    }
  }

  function appendSkillRequestCard(args: {
    botId: string;
    threadId: string;
    applied?: boolean;
    suggested?: boolean;
    previous?: SkillRequestCardData["previous"];
    staged: {
      id: string;
      action: "create" | "update";
      name: string;
      gist: string;
      source: string;
      files: Array<{ path: string; content: string }>;
      sha256: string;
      warnings: string[];
    };
  }): { requestId: string; summary: string } {
    const requestId = randomUUID();
    const copy = skillCardCopy(args.staged);
    const payload: SkillRequestCardData = {
      version: 1,
      requestId,
      botId: args.botId,
      threadId: args.threadId,
      stagedId: args.staged.id,
      action: args.staged.action,
      name: args.staged.name,
      gist: args.staged.gist,
      source: args.staged.source,
      preview: args.staged.files.find((file) => file.path === "SKILL.md")?.content ?? "",
      sha256: args.staged.sha256,
      warnings: args.staged.warnings,
      createdAt: now(),
      ...(args.suggested ? { suggested: true } : {}),
      ...(args.applied && args.previous ? { previous: args.previous } : {}),
    };
    const from = store.bot(args.botId);
    store.appendMessage(args.threadId, {
      role: "bot",
      kind: "options",
      from: from ? { botId: from.id, name: from.name, color: from.color } : undefined,
      card: {
        title: copy.title,
        subtitle: copy.subtitle,
        options: args.applied ? [] : [args.staged.action === "create" ? "Enable" : "Update", "Deny"],
        ...(args.applied ? { answered: "allow", autoApplied: true, title: `Trick "${args.staged.name}" ${args.staged.action === "create" ? "enabled" : "updated"}` } : {}),
        requestId,
        tool: copy.tool,
        skillRequest: payload,
      },
    });
    return {
      requestId,
      summary: `${copy.title} ${args.staged.gist}`.trim(),
    };
  }

  async function resolveSkillRequest(args: {
    botId: string;
    botName?: string;
    threadId: string;
    requestId: string;
    behavior: "allow" | "deny" | "answer";
    reviewedSha256?: string;
  }): Promise<SkillResolutionResult> {
    const message = store.messagesFor(args.threadId).find(
      (candidate) => candidate.card?.requestId === args.requestId && candidate.card.skillRequest,
    );
    const card = message?.card;
    const request = card?.skillRequest;
    if (!request || !card || !message) return { claimed: false };
    if (request.botId !== args.botId) {
      return { claimed: true, status: 403, error: "this skill request belongs to a different bot" };
    }
    if (card.answered || card.dismissed) {
      const cleanup = await callSkills(args.botId, "rejectStagedSkillWrite", args.botId, request.stagedId);
      if ("applied" in cleanup && cleanup.applied && card.answered !== "allow") {
        store.patchMessage(args.threadId, message.id, {
          card: { ...card, answered: "allow", dismissed: false, held: undefined },
        });
        return { claimed: true, outcome: "allowed-once", alreadySettled: true };
      }
      return { claimed: true, outcome: card.answered === "allow" ? "allowed-once" : "rejected", alreadySettled: true };
    }
    if (args.behavior !== "allow") {
      const rejected = await callSkills(args.botId, "rejectStagedSkillWrite", args.botId, request.stagedId);
      if ("error" in rejected && rejected.error !== "no such staged skill") {
        return { claimed: true, status: 409, error: rejected.error };
      }
      if ("applied" in rejected) {
        store.patchMessage(args.threadId, message.id, {
          card: { ...card, answered: "allow", dismissed: false, held: undefined },
        });
        appendDecision(dataDir, {
          threadId: args.threadId,
          requestId: args.requestId,
          botId: args.botId,
          botName: args.botName,
          tool: card.tool,
          summary: card.subtitle,
          decision: "user-approved",
          source: "user",
        });
        return { claimed: true, outcome: "allowed-once" };
      }
      store.patchMessage(args.threadId, message.id, {
        card: { ...card, answered: "deny", dismissed: true, held: undefined },
      });
      if (request.suggested) deps.suggestionDenied?.(args.botId, request.name);
      appendDecision(dataDir, {
        threadId: args.threadId,
        requestId: args.requestId,
        botId: args.botId,
        botName: args.botName,
        tool: card.tool,
        summary: card.subtitle,
        decision: "user-denied",
        source: "user",
      });
      return { claimed: true, outcome: "rejected" };
    }
    if (typeof request.preview !== "string" || typeof request.sha256 !== "string") {
      return {
        claimed: true,
        status: 409,
        error: "this proposal was created by an older build — deny it and ask the dog to create it again",
      };
    }
    if (args.reviewedSha256 !== request.sha256) {
      return {
        claimed: true,
        status: 409,
        error: "reviewedSha256 must match the skill shown on the approval card",
      };
    }
    const previewSha256 = createHash("sha256").update(request.preview).digest("hex");
    if (previewSha256 !== request.sha256) {
      return { claimed: true, status: 422, error: "the skill preview changed after review — deny and recreate it" };
    }
    const staged = await callSkills(args.botId, "getStagedSkillWrite", args.botId, request.stagedId);
    if (!staged) {
      const replayed = await callSkills(args.botId, "applyStagedSkillWrite", args.botId, request.stagedId, {
        expectedSha256: request.sha256,
      });
      if (
        "error" in replayed ||
        replayed.name !== request.name ||
        replayed.source !== request.source
      ) {
        return {
          claimed: true,
          status: 422,
          error: "the staged skill no longer matches this approval card",
        };
      }
      const patched = store.patchMessage(args.threadId, message.id, {
        card: { ...card, answered: "allow", held: undefined },
      });
      if (!patched) {
        return { claimed: true, status: 409, error: "the learned-skill approval card is no longer available" };
      }
      appendDecision(dataDir, {
        threadId: args.threadId,
        requestId: args.requestId,
        botId: args.botId,
        botName: args.botName,
        tool: card.tool,
        summary: card.subtitle,
        decision: "user-approved",
        source: "user",
      });
      return { claimed: true, outcome: "allowed-once" };
    }
    if (
      request.requestId !== args.requestId ||
      request.threadId !== args.threadId ||
      staged.action !== request.action ||
      staged.name !== request.name ||
      staged.source !== request.source ||
      staged.sha256 !== request.sha256
    ) {
      return { claimed: true, status: 422, error: "the staged skill no longer matches this approval card" };
    }
    const applied = await callSkills(args.botId, "applyStagedSkillWrite", args.botId, request.stagedId, {
      expectedSha256: request.sha256,
      onApplied: () => {
        const patched = store.patchMessage(args.threadId, message.id, {
          card: { ...card, answered: "allow", held: undefined },
        });
        if (!patched) throw new Error("the learned-skill approval card is no longer available");
      },
    });
    if ("error" in applied) {
      store.patchMessage(args.threadId, message.id, {
        card: { ...card, held: applied.error },
      });
      return { claimed: true, status: 422, error: applied.error };
    }
    appendDecision(dataDir, {
      threadId: args.threadId,
      requestId: args.requestId,
      botId: args.botId,
      botName: args.botName,
      tool: card.tool,
      summary: card.subtitle,
      decision: "user-approved",
      source: "user",
    });
    return { claimed: true, outcome: "allowed-once" };
  }

  return {
    skillProposalPersistence,
    stagedSkillCleanupsForThread,
    rejectDeletedThreadSkillStages,
    appendSkillRequestCard,
    resolveSkillRequest,
  };
}
