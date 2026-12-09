import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Notification } from "../notify.ts";
import type { DiagnosticDetails } from "./diagnostics-journal.ts";
import { createPhonePush, EXPO_PUSH_URL, EXPO_RECEIPTS_URL, newPingId, phonePushRequest } from "./phone-push.ts";

const TOKEN = "ExponentPushToken[abcdefghij0123456789]";
const OTHER = "ExponentPushToken[zyxwvutsrq9876543210]";
type Noted = { kind: string } & DiagnosticDetails;
const noted = (() => {
  const entries: Noted[] = [];
  return { entries, note: (kind: string, details: DiagnosticDetails) => { entries.push({ kind, ...details }); } };
})();
afterEach(() => {
  noted.entries.splice(0);
});
const made: string[] = [];
afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});
function folder(): string {
  const path = mkdtempSync(join(tmpdir(), "laterdog-phone-push-"));
  made.push(path);
  return path;
}
const approval: Notification = { kind: "approval", botId: "b1", botName: "Biscuit", threadId: "t1", title: "Biscuit needs approval", body: "Run the deploy script?" };

describe("push notifications to the phone", () => {
  it("keeps only real Expo push tokens, without repeats", () => {
    const push = createPhonePush({ dataDir: folder(), note: noted.note });
    expect(push.register("not a token")).toBe(false);
    expect(push.register(TOKEN)).toBe(true);
    expect(push.register(TOKEN)).toBe(true);
    expect(push.register(OTHER)).toBe(true);
    expect(push.tokens()).toEqual([TOKEN, OTHER]);
    push.unregister(TOKEN);
    expect(push.tokens()).toEqual([OTHER]);
  });

  it("sends a notification to every phone, urgent ones at high priority", async () => {
    const dataDir = folder();
    const fetcher = vi.fn(async () => Response.json({ data: [{ status: "ok" }] }));
    const push = createPhonePush({ dataDir, note: noted.note, fetcher: fetcher as unknown as typeof fetch, pingId: () => "p1" });
    push.register(TOKEN, "later.dog");
    await push.send(approval);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(EXPO_PUSH_URL);
    expect(JSON.parse(String(init.body))).toEqual([{
      to: TOKEN,
      title: "Biscuit needs approval",
      body: "Run the deploy script?",
      sound: "default",
      data: { kind: "approval", botId: "b1", threadId: "t1", ping: "p1" },
      _contentAvailable: true,
      priority: "high",
      interruptionLevel: "time-sensitive",
    }]);
    expect(readFileSync(join(dataDir, "phone-push.json"), "utf8")).toContain(TOKEN);
  });

  it("lets the person reply from the notification to a dog's message or question, never to an approval or hand-over", async () => {
    const fetcher = vi.fn(async () => Response.json({ data: [{ status: "ok" }] }));
    const push = createPhonePush({ dataDir: folder(), note: noted.note, fetcher: fetcher as unknown as typeof fetch });
    push.register(TOKEN, "later.dog");
    const category = async (kind: Notification["kind"], threadId: string | undefined = "t1") => {
      fetcher.mockClear();
      await push.send({ ...approval, kind, threadId: threadId as string });
      return JSON.parse(String((fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].body))[0].categoryId;
    };
    expect(await category("done")).toBe("reply");
    expect(await category("question")).toBe("reply");
    expect(await category("approval")).toBeUndefined();
    expect(await category("takeover")).toBeUndefined();
    expect(await category("done", "")).toBeUndefined();
  });

  it("marks a chat's ping content-available so the phone can load that chat before it is opened", async () => {
    const fetcher = vi.fn(async () => Response.json({ data: [{ status: "ok", id: "t" }] }));
    const push = createPhonePush({ dataDir: folder(), note: noted.note, fetcher: fetcher as unknown as typeof fetch, later: () => undefined, pingId: () => "p2" });
    push.register(TOKEN, "later.dog");
    const sent = async (threadId: string) => {
      fetcher.mockClear();
      await push.send({ ...approval, kind: "done", title: "Biscuit finished", body: "Sent 6 files", threadId, turnId: "turn-9" });
      return JSON.parse(String((fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].body))[0];
    };
    expect(await sent("t1")).toMatchObject({ _contentAvailable: true, data: { kind: "done", botId: "b1", threadId: "t1" }, categoryId: "reply" });
    expect((await sent(""))._contentAvailable).toBeUndefined();
    expect(noted.entries).toContainEqual({ kind: "push.decision", botId: "b1", threadId: "t1", fields: { pushKind: "done", turnId: "turn-9", outcome: "sent", ping: "p2", phones: 1, accepted: 1, tickets: "t" } });
  });

  it("forgets a phone the push service says is gone, and survives an outage", async () => {
    const warn = vi.fn();
    const answers = [Response.json({ data: [{ status: "error", details: { error: "DeviceNotRegistered" } }, { status: "ok" }] })];
    const fetcher = vi.fn(async () => {
      const next = answers.shift();
      if (!next) throw new Error("offline");
      return next;
    });
    const push = createPhonePush({ dataDir: folder(), note: noted.note, fetcher: fetcher as unknown as typeof fetch, warn });
    push.register(TOKEN, "later.dog");
    push.register(OTHER, "later.dog");
    await push.send({ ...approval, kind: "done", title: "Biscuit is done" });
    expect(push.tokens()).toEqual([OTHER]);
    await push.send(approval);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not reach the push service"));
  });

  it("does nothing when no phone asked for notifications", async () => {
    const fetcher = vi.fn();
    await createPhonePush({ dataDir: folder(), note: noted.note, fetcher: fetcher as unknown as typeof fetch }).send(approval);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("answers the phone's register and remove requests", async () => {
    const push = createPhonePush({ dataDir: folder(), note: noted.note });
    expect(await phonePushRequest("POST", async () => ({ token: TOKEN }), push)).toEqual({ status: 200, body: { ok: true, registered: true, app: "untagged", getsPings: false, phones: 0 } });
    expect(push.tokens()).toEqual([TOKEN]);
    expect((await phonePushRequest("POST", async () => ({ token: "nope" }), push)).status).toBe(400);
    expect((await phonePushRequest("PUT", async () => ({}), push)).status).toBe(405);
    await phonePushRequest("DELETE", async () => ({ token: TOKEN }), push);
    expect(push.tokens()).toEqual([]);
  });
});

describe("pings go to the later.dog app, not Expo Go", () => {
  it("drops tokens from before the app said which app it is once the later.dog app registers", () => {
    const push = createPhonePush({ dataDir: folder(), note: noted.note });
    push.register(OTHER);
    push.register(TOKEN, "later.dog");
    expect(push.tokens()).toEqual([TOKEN]);
    expect(push.register(OTHER)).toBe(false);
    expect(push.tokens()).toEqual([TOKEN]);
  });

  it("never sends to a token Expo Go registers, and forgets it if it was saved before", () => {
    const push = createPhonePush({ dataDir: folder(), note: noted.note });
    push.register(OTHER);
    expect(push.register(OTHER, "expo-go")).toBe(false);
    expect(push.tokens()).toEqual([]);
  });

  it("keeps every device the later.dog app registered", () => {
    const push = createPhonePush({ dataDir: folder(), note: noted.note });
    push.register(TOKEN, "later.dog");
    push.register(OTHER, "later.dog");
    expect(push.tokens()).toEqual([TOKEN, OTHER]);
    push.unregister(TOKEN);
    push.register(TOKEN, "later.dog");
    expect(push.tokens()).toEqual([OTHER, TOKEN]);
  });

  it("reads the app from the registration request", async () => {
    const push = createPhonePush({ dataDir: folder(), note: noted.note });
    push.register(OTHER);
    await phonePushRequest("POST", async () => ({ token: TOKEN, app: "later.dog" }), push);
    expect(push.tokens()).toEqual([TOKEN]);
  });
});

describe("why a ping did not arrive is visible", () => {
  const now = () => new Date("2026-11-10T18:00:00Z");
  const immediately = (run: () => void) => run();

  it("logs the push service's refusal for a phone, which used to be dropped silently", async () => {
    const dataDir = folder();
    const warn = vi.fn();
    const fetcher = vi.fn(async () => Response.json({ data: [{ status: "error", message: "Could not find APNs credentials for dog.later.phone", details: { error: "InvalidCredentials" } }] }));
    const push = createPhonePush({ dataDir, note: noted.note, fetcher: fetcher as unknown as typeof fetch, warn, now, later: immediately, pingId: () => "p3" });
    push.register(TOKEN, "later.dog");
    const report = await push.send(approval);
    expect(report).toEqual({ phones: 1, accepted: 0, errors: ["…456789 InvalidCredentials: Could not find APNs credentials for dog.later.phone"] });
    expect(noted.entries).toContainEqual({ kind: "push.device", fields: { action: "register", phone: "…456789", app: "later.dog", kept: true } });
    expect(noted.entries).toContainEqual({ kind: "push.decision", botId: "b1", threadId: "t1", fields: {
      pushKind: "approval", outcome: "failed", ping: "p3", phones: 1, accepted: 0, error: "…456789 InvalidCredentials: Could not find APNs credentials for dog.later.phone",
    } });
    expect(JSON.stringify(noted.entries)).not.toContain(TOKEN);
    expect(push.tokens()).toEqual([TOKEN]);
  });

  it("checks Expo's receipts later and forgets a phone Apple no longer knows", async () => {
    const dataDir = folder();
    const fetcher = vi.fn(async (url: string) => url === EXPO_RECEIPTS_URL
      ? Response.json({ data: { a: { status: "error", details: { error: "DeviceNotRegistered" } }, b: { status: "ok" } } })
      : Response.json({ data: [{ status: "ok", id: "a" }, { status: "ok", id: "b" }] }));
    const pending: Array<() => void> = [];
    const push = createPhonePush({ dataDir, note: noted.note, fetcher: fetcher as unknown as typeof fetch, warn: () => undefined, now, later: (run) => pending.push(run), pingId: () => "p4" });
    push.register(TOKEN, "later.dog");
    push.register(OTHER, "later.dog");
    expect(await push.send(approval)).toEqual({ phones: 2, accepted: 2, errors: [] });
    expect(push.tokens()).toEqual([TOKEN, OTHER]);
    pending.shift()?.();
    await vi.waitFor(() => expect(push.tokens()).toEqual([OTHER]));
    expect(noted.entries).toContainEqual({ kind: "push.decision", botId: "b1", threadId: "t1", fields: { pushKind: "approval", outcome: "sent", ping: "p4", phones: 2, accepted: 2, tickets: "a b" } });
    expect(noted.entries).toContainEqual({ kind: "push.receipt", botId: "b1", threadId: "t1", fields: { pushKind: "approval", outcome: "refused", ticket: "a", phone: "…456789", error: "DeviceNotRegistered" } });
    expect(noted.entries).toContainEqual(expect.objectContaining({ kind: "push.device", fields: expect.objectContaining({ action: "forgot", phones: "…456789" }) }));
  });

  it("logs when the later.dog app takes over from older tokens", () => {
    const dataDir = folder();
    const push = createPhonePush({ dataDir, note: noted.note, now });
    push.register(OTHER);
    push.register(TOKEN, "later.dog");
    push.register(OTHER);
    expect(noted.entries).toContainEqual({ kind: "push.device", fields: { action: "register", phone: "…456789", app: "later.dog", kept: true, stoppedSendingTo: "…543210" } });
    expect(noted.entries).toContainEqual({ kind: "push.device", fields: { action: "register", phone: "…543210", app: "untagged", kept: false, why: "the later.dog app is registered" } });
  });

  it("tells the phone whether it gets pings only in the registration's answer, never from a token in a URL", async () => {
    const push = createPhonePush({ dataDir: folder(), note: noted.note });
    expect(await phonePushRequest("POST", async () => ({ token: TOKEN, app: "later.dog" }), push)).toEqual({ status: 200, body: { ok: true, registered: true, app: "later.dog", getsPings: true, phones: 1 } });
    expect(await phonePushRequest("GET", async () => ({}), push)).toEqual({ status: 405, body: { error: "method not allowed" } });
  });

  it("sends a real test ping and reports what Expo said, receipts included", async () => {
    const fetcher = vi.fn(async (url: string) => url === EXPO_RECEIPTS_URL
      ? Response.json({ data: { r1: { status: "error", message: "bad device token", details: { error: "InvalidCredentials" } } } })
      : Response.json({ data: [{ status: "ok", id: "r1" }] }));
    const push = createPhonePush({ dataDir: folder(), note: noted.note, fetcher: fetcher as unknown as typeof fetch, warn: () => undefined, now, later: immediately, pingId: () => "p5" });
    expect(await push.test()).toEqual({ phones: 0, accepted: 0, errors: ["No phone is registered for pings."] });
    push.register(TOKEN, "later.dog");
    expect(await push.test()).toEqual({ phones: 1, accepted: 0, errors: ["…456789 InvalidCredentials: bad device token"] });
    const sent = JSON.parse(String((fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(sent).toEqual([{ to: TOKEN, title: "Test ping", body: "Pings from your dogs reach this phone.", sound: "default", data: { kind: "test", ping: "p5" } }]);
  });
});


describe("test ping receipt outages", () => {
  it("reports a receipt lookup failure instead of calling the test successful", async () => {
    const fetcher = vi.fn(async (url: string) => url === EXPO_RECEIPTS_URL
      ? new Response("unavailable", { status: 503 })
      : Response.json({ data: [{ status: "ok", id: "r1" }] }));
    const push = createPhonePush({ dataDir: folder(), note: noted.note, fetcher: fetcher as unknown as typeof fetch, warn: () => undefined, later: (run) => run() });
    push.register(TOKEN, "later.dog");
    expect(await push.test()).toEqual({ phones: 1, accepted: 0, errors: ["receipts: the push service answered 503"] });
  });
});

describe("no registration is invisible and repeating one is harmless", () => {
  it("journals every registration the request turns away, with the token's shape and never the token", async () => {
    const push = createPhonePush({ dataDir: folder(), note: noted.note });
    const looksLike = "ExponentPushToken[short]";
    expect((await phonePushRequest("POST", async () => ({ token: looksLike, app: "later.dog" }), push)).status).toBe(400);
    expect((await phonePushRequest("POST", async () => ({ app: "later.dog" }), push)).status).toBe(400);
    expect((await phonePushRequest("POST", async () => ({ token: 42, app: "laterdog" }), push)).status).toBe(400);
    expect((await phonePushRequest("POST", async () => { throw new Error("not JSON"); }, push)).status).toBe(400);
    expect((await phonePushRequest("DELETE", async () => ({ token: "nope" }), push)).status).toBe(400);
    expect(noted.entries).toEqual([
      { kind: "push.device", fields: { action: "register", kept: false, why: "not a push token", got: "24 characters, starts ExponentPushToken[" } },
      { kind: "push.device", fields: { action: "register", kept: false, why: "not a push token", got: "no token" } },
      { kind: "push.device", fields: { action: "register", kept: false, why: "not a push token", got: "a number, not text", sentApp: "laterdog" } },
      { kind: "push.device", fields: { action: "register", kept: false, why: "not a push token", got: "no token" } },
      { kind: "push.device", fields: { action: "unregister", kept: false, why: "not a push token", got: "4 characters, no closing ]" } },
    ]);
    expect(JSON.stringify(noted.entries)).not.toContain("short]");
    expect(push.tokens()).toEqual([]);
  });

  it("answers a repeat registration the same way, without rewriting the saved phones or the journal", async () => {
    const dataDir = folder();
    const push = createPhonePush({ dataDir, note: noted.note });
    const register = () => phonePushRequest("POST", async () => ({ token: TOKEN, app: "later.dog" }), push);
    const first = await register();
    const saved = readFileSync(join(dataDir, "phone-push.json"), "utf8");
    writeFileSync(join(dataDir, "phone-push.json"), saved.replace("\n", " \n"));
    expect(await register()).toEqual(first);
    expect(readFileSync(join(dataDir, "phone-push.json"), "utf8")).toBe(saved.replace("\n", " \n"));
    expect(noted.entries.map((entry) => entry.fields)).toEqual([
      { action: "register", phone: "…456789", app: "later.dog", kept: true },
    ]);
    await phonePushRequest("POST", async () => ({ token: OTHER }), push);
    await phonePushRequest("POST", async () => ({ token: OTHER }), push);
    expect(noted.entries).toHaveLength(3);
    expect(noted.entries.at(-1)?.fields).toEqual({ action: "register", phone: "…543210", app: "untagged", kept: false, why: "the later.dog app is registered" });
  });

  it("tells the phone apart when the home has its token but does not ping it", async () => {
    const push = createPhonePush({ dataDir: folder(), note: noted.note });
    expect((await phonePushRequest("POST", async () => ({ token: OTHER }), push)).body).toEqual({ ok: true, registered: true, app: "untagged", getsPings: false, phones: 0 });
    expect((await phonePushRequest("POST", async () => ({ token: TOKEN, app: "later.dog" }), push)).body).toEqual({ ok: true, registered: true, app: "later.dog", getsPings: true, phones: 1 });
    expect(push.status(OTHER)).toEqual({ registered: false, app: null, getsPings: false, phones: 1 });
  });
});

describe("a phone can match the ping it got to the home's decision", () => {
  it("puts one id in the ping and in its decision, a new one for every send", async () => {
    const ids = ["first-id", "second-id"];
    const fetcher = vi.fn(async () => Response.json({ data: [{ status: "ok", id: "ticket" }] }));
    const push = createPhonePush({ dataDir: folder(), note: noted.note, fetcher: fetcher as unknown as typeof fetch, later: () => undefined, pingId: () => ids.shift()! });
    push.register(TOKEN, "later.dog");
    await push.send({ ...approval, kind: "done", title: "Biscuit finished", body: "Done" });
    await push.send({ ...approval, kind: "question", title: "Biscuit asks", body: "Which one?" });
    const pings = fetcher.mock.calls.map((call) => JSON.parse(String((call as unknown as [string, RequestInit])[1].body))[0].data.ping);
    const decisions = noted.entries.filter((entry) => entry.kind === "push.decision").map((entry) => entry.fields?.ping);
    expect(pings).toEqual(["first-id", "second-id"]);
    expect(decisions).toEqual(pings);
  });

  it("makes short ids that fit a journal field", () => {
    const made = new Set(Array.from({ length: 50 }, () => newPingId()));
    expect(made.size).toBe(50);
    for (const id of made) expect(id).toMatch(/^[A-Za-z0-9_-]{8}$/);
  });
});
