import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { sessionTail as chatSessionTail } from "../../deploy/laterdog/home/src/session-tail.ts";
import { verifyCapabilitySync, capabilitySecret } from "./signed-capability-node.ts";
import { SESSION_READ_GENERATION, SESSION_TAIL_PART_BYTES, SessionTail } from "./session-tail.ts";

const HOME = "h0123456789abcdef01234567";
const SECRET = "bootstrap-secret";
const NAME = "0b5e7a0c-1d2e-4f3a-9b8c-7d6e5f4a3b2c.jsonl";

function chatObject() {
  const database = new DatabaseSync(":memory:");
  const store = chatSessionTail({ exec: (query: string, ...bindings: unknown[]) => {
    const rows = database.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[];
    return { toArray: () => rows };
  } });
  const appended: number[] = [];
  const kinds: string[] = [];
  const answer = (async (_url: string, init: RequestInit): Promise<Response> => {
    const token = String(new Headers(init.headers).get("authorization")).replace(/^Bearer /, "");
    const check = verifyCapabilitySync(capabilitySecret(SECRET), token, { home: HOME, now: Date.now() });
    if (!check.ok) return Response.json({ error: "capability" }, { status: 401 });
    kinds.push(`${check.claims.kind}:${check.claims.generation}`);
    const body = JSON.parse(String(init.body));
    if (body.op === "head") return Response.json({ ok: true, head: await store.sessionHead(body.name) });
    appended.push(body.from);
    const result = await store.appendSession({ name: body.name, from: body.from, bytes: Buffer.from(body.data, "base64"), prefixHash: body.prefixHash, size: body.size, hash: body.hash });
    return Response.json(result, { status: result.ok ? 200 : 409 });
  }) as typeof globalThis.fetch;
  return { store, fetch: answer, appended, kinds };
}

describe("keeping a chat's session tail with the chat", () => {
  it("sends only what is new since the last keep, in parts, and starts over when the session was rewritten", async () => {
    const chat = chatObject();
    const tail = new SessionTail({ origin: "https://home", home: HOME, bootstrapSecret: SECRET, fetch: chat.fetch });
    const dir = mkdtempSync(join(tmpdir(), "session-tail-"));
    const file = join(dir, NAME);
    writeFileSync(file, "x".repeat(SESSION_TAIL_PART_BYTES + 10));
    expect(await tail.keep("dog-1", "chat-1", NAME, file)).toMatchObject({ size: SESSION_TAIL_PART_BYTES + 10 });
    expect(chat.appended).toEqual([0, SESSION_TAIL_PART_BYTES]);
    appendFileSync(file, '{"turn":2}\n');
    await tail.keep("dog-1", "chat-1", NAME, file);
    expect(chat.appended.at(-1)).toBe(SESSION_TAIL_PART_BYTES + 10);
    await tail.keep("dog-1", "chat-1", NAME, file);
    expect(tail.counts).toMatchObject({ kept: 2, unchanged: 1, failed: 0 });

    const fresh = new SessionTail({ origin: "https://home", home: HOME, bootstrapSecret: SECRET, fetch: chat.fetch });
    writeFileSync(file, '{"rewritten":true}\n');
    expect(await fresh.keep("dog-1", "chat-1", NAME, file)).toMatchObject({ size: 19 });
    expect(chat.appended.at(-1)).toBe(0);
    expect(new TextDecoder().decode((await chat.store.readSession(NAME, 0, 100))!)).toBe('{"rewritten":true}\n');
    expect(new Set(chat.kinds)).toEqual(new Set(["turns:session-tail"]));
  });

  it("hands the machine a read-only pass for this chat's session and a link that starts where the machine's copy ends", async () => {
    const chat = chatObject();
    const tail = new SessionTail({ origin: "https://home.example", home: HOME, bootstrapSecret: SECRET, fetch: chat.fetch });
    const fetchable = tail.fetchFor("dog-1", "chat-1", NAME, { size: 10, hash: "a".repeat(64) });
    expect(fetchable.url(4)).toBe(`https://home.example/api/internal/coordinator/session?name=${NAME}&from=4`);
    const check = verifyCapabilitySync(capabilitySecret(SECRET), fetchable.token, { home: HOME, now: Date.now(), kinds: ["turns"] });
    expect(check.ok && check.claims).toMatchObject({ dog: "dog-1", chat: "chat-1", kind: "turns", generation: SESSION_READ_GENERATION });
    expect(await tail.head("dog-1", "chat-2", NAME)).toBeNull();
  });
});
