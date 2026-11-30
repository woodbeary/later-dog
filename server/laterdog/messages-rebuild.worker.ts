import { parentPort, workerData } from "node:worker_threads";
import { openMessagesFile } from "../message-db.ts";
import { HISTORY_ROUTE, type HistoryPage } from "../../shared/history-object.ts";
import { capabilitySecret, signCapabilitySync } from "./signed-capability-node.ts";
import { MessagesRebuildStopped, rebuildMessages, type RebuiltMemoryFile } from "./messages-rebuild.ts";

interface RebuildJob {
  file: string;
  origin: string;
  home: string;
  bootstrapSecret: string;
  chats: Array<{ chat: string; dog: string }>;
  memory: RebuiltMemoryFile[];
}

const job = workerData as RebuildJob;
const secret = capabilitySecret(job.bootstrapSecret);
const owners = new Map(job.chats.map((entry) => [entry.chat, entry.dog]));
const TOKEN_MS = 10 * 60_000;

async function page(threadId: string, after: number, limit: number): Promise<HistoryPage> {
  const at = Date.now();
  const token = signCapabilitySync(secret, { home: job.home, dog: owners.get(threadId) ?? "home", chat: threadId, generation: "history", kind: "turns", issuedAt: at, expiresAt: at + TOKEN_MS });
  const response = await fetch(`${job.origin}${HISTORY_ROUTE}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ op: "after", after, limit }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`history after answered ${response.status}`);
  return await response.json() as HistoryPage;
}

rebuildMessages({ file: job.file, open: openMessagesFile, chats: () => job.chats.map((entry) => entry.chat), page, memory: async () => job.memory })
  .then((result) => parentPort!.postMessage({ result }))
  .catch((error: unknown) => parentPort!.postMessage({ error: error instanceof Error ? error.message : String(error), stopped: error instanceof MessagesRebuildStopped }));
