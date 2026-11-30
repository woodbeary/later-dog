import { workerData, type MessagePort } from "node:worker_threads";
import { HISTORY_PAGE_MAX, HISTORY_ROUTE, type HistoryPage } from "../../shared/history-object.ts";
import { capabilitySecret, signCapabilitySync } from "./signed-capability-node.ts";
import type { WindowChatAsk, WindowChatReply } from "./window-chat-reader.ts";

interface ReaderJob {
  origin: string;
  home: string;
  bootstrapSecret: string;
  port: MessagePort;
  signal: Int32Array;
  pageTimeoutMs: number;
}

const job = workerData as ReaderJob;
const secret = capabilitySecret(job.bootstrapSecret);
const TOKEN_MS = 10 * 60_000;

async function page(ask: WindowChatAsk, after: number): Promise<HistoryPage> {
  const at = Date.now();
  const token = signCapabilitySync(secret, { home: job.home, dog: ask.dog, chat: ask.chat, generation: "history", kind: "turns", issuedAt: at, expiresAt: at + TOKEN_MS });
  const response = await fetch(`${job.origin}${HISTORY_ROUTE}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ op: "after", after, limit: HISTORY_PAGE_MAX }),
    signal: AbortSignal.timeout(job.pageTimeoutMs),
  });
  if (!response.ok) throw new Error(`history after answered ${response.status}`);
  return await response.json() as HistoryPage;
}

async function whole(ask: WindowChatAsk): Promise<WindowChatReply> {
  const started = Date.now();
  const rows: Array<{ id: string; json: string }> = [];
  let after = 0;
  let pages = 0;
  for (;;) {
    const next = await page(ask, after);
    pages += 1;
    for (const row of next.rows) rows.push({ id: row.id, json: row.json });
    if (!next.more || !next.rows.length) return { id: ask.id, chat: ask.chat, rows, leaf: next.leaf, pages, ms: Date.now() - started };
    after = next.rows.at(-1)!.ord;
  }
}

function answer(reply: WindowChatReply): void {
  job.port.postMessage(reply);
  Atomics.add(job.signal, 0, 1);
  Atomics.notify(job.signal, 0);
}

job.port.on("message", (ask: WindowChatAsk) => {
  whole(ask).then(answer, (error: unknown) => answer({ id: ask.id, chat: ask.chat, error: error instanceof Error ? error.message : String(error) }));
});
