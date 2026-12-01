import { selectionOnAccount, type BatteryAccount } from "./account-battery.ts";
import { z } from "zod";
import type { ModelSelection, TaskOpenedBy } from "../../shared/wire.ts";
import { MACHINE_SIZES, type MachineSize } from "./machine-size-words.ts";

export const START_TASKS_PATH = "/api/internal/tasks/start";
export const MAX_NEW_TASKS = 5;

export const startTasksInput = z.object({
  tasks: z.array(z.object({
    title: z.string().trim().min(1).max(60),
    instruction: z.string().trim().min(1).max(4000),
    machine: z.enum(MACHINE_SIZES).optional(),
  }).strict()).min(1).max(MAX_NEW_TASKS),
}).strict();

export type StartTasksInput = z.infer<typeof startTasksInput>;

export interface TaskStarter {
  open(title: string, openedBy: TaskOpenedBy, machine?: MachineSize): string | null;
  run(threadId: string, instruction: string, onSettled?: () => void): Promise<unknown>;
}

export interface TaskReturnHooks {
  started(task: { botId: string; parentThreadId: string; threadId: string; title: string }): void;
  settled(threadId: string): void;
  forget(threadId: string): void;
}

export interface StartedTasks {
  started: { threadId: string; title: string }[];
  failed: { title: string; error: string }[];
}

export const TASK_IN_TASK = "You're already working on a task. Do this work here instead of starting more tasks.";

export function startedFromTask(openedBy: TaskOpenedBy | undefined, dogId: string): boolean {
  return openedBy?.kind === "work" && openedBy.botId === dogId;
}

export async function startTasks(
  starter: TaskStarter,
  dog: { id: string; name: string },
  fromThreadId: string,
  input: StartTasksInput,
  now = Date.now(),
  returns?: TaskReturnHooks,
): Promise<StartedTasks> {
  const result: StartedTasks = { started: [], failed: [] };
  for (const task of input.tasks) {
    const threadId = starter.open(task.title, { botId: dog.id, name: dog.name, kind: "work", threadId: fromThreadId, at: now }, task.machine);
    if (!threadId) {
      result.failed.push({ title: task.title, error: "it couldn't be opened" });
      continue;
    }
    returns?.started({ botId: dog.id, parentThreadId: fromThreadId, threadId, title: task.title });
    try {
      await starter.run(threadId, task.instruction, returns ? () => returns.settled(threadId) : undefined);
      result.started.push({ threadId, title: task.title });
    } catch (error) {
      returns?.forget(threadId);
      result.failed.push({ title: task.title, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

const quoted = (tasks: { title: string }[]) => tasks.map((task) => `“${task.title}”`).join(", ");

export function startedWords(result: StartedTasks): string {
  const lines: string[] = [];
  if (result.started.length) {
    const count = result.started.length === 1 ? "a task" : `${result.started.length} tasks`;
    lines.push(`Started ${count}: ${quoted(result.started)}. Each works in its own conversation of yours and shows in the person's Tasks list, where they follow it, answer it and mark it done. When each one finishes, its result comes back here and you pass it on to the person. Tell the person in a sentence what you started, then stop; don't wait for or check on the tasks.`);
  }
  if (result.failed.length) {
    lines.push(`Couldn't start ${quoted(result.failed)}: ${result.failed.map((task) => task.error).join("; ")}. Do that work here instead.`);
  }
  return lines.join(" ");
}

export function helperSelection(input: {
  parent: ModelSelection;
  runningOn: string | undefined;
  botDefault: ModelSelection;
  accounts: readonly BatteryAccount[];
  preferred?: readonly ModelSelection[];
}): ModelSelection | undefined {
  const on = input.runningOn ?? input.parent.instanceId;
  const account = input.accounts.find((candidate) => candidate.instanceId === on);
  const inherited = account && on !== input.parent.instanceId ? selectionOnAccount(input.parent, account, input.accounts, input.preferred) : input.parent;
  return inherited.instanceId === input.botDefault.instanceId && inherited.model === input.botDefault.model ? undefined : inherited;
}
