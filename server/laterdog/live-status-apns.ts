import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { connect, type ClientHttp2Session } from "node:http2";

export const LIVE_STATUS_TOPIC = "dog.later.phone.push-type.liveactivity";
export const APNS_PRODUCTION = "https://api.push.apple.com";
export const APNS_SANDBOX = "https://api.sandbox.push.apple.com";
const AUTH_LASTS_MS = 40 * 60_000;
const ANSWER_WITHIN_MS = 10_000;

export interface ApnsKey {
  key: KeyObject;
  keyId: string;
  teamId: string;
}

export interface LivePush {
  token: string;
  priority: 5 | 10;
  aps: Record<string, unknown>;
}

export interface LiveSendAnswer {
  ok: boolean;
  gone: boolean;
  reason?: string;
}

export type LiveSender = (push: LivePush) => Promise<LiveSendAnswer>;

export type ApnsPost = (origin: string, headers: Record<string, string>, body: string) => Promise<{ status: number; body: string }>;

export type ApnsKeyRead = { key: ApnsKey } | { problem: "no-key" | "bad-key" };

export function readApnsKey(env: Record<string, string | undefined>): ApnsKeyRead {
  const pem = env.LATERDOG_APNS_KEY?.replaceAll("\\n", "\n").trim();
  const keyId = env.LATERDOG_APNS_KEY_ID?.trim();
  const teamId = env.LATERDOG_APNS_TEAM_ID?.trim();
  if (!pem || !keyId || !teamId) return { problem: "no-key" };
  try {
    const key = createPrivateKey(pem);
    return key.asymmetricKeyType === "ec" ? { key: { key, keyId, teamId } } : { problem: "bad-key" };
  } catch {
    return { problem: "bad-key" };
  }
}

export function apnsAuth({ key, keyId, teamId }: ApnsKey, nowMs: number): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${part({ alg: "ES256", kid: keyId })}.${part({ iss: teamId, iat: Math.floor(nowMs / 1000) })}`;
  return `${unsigned}.${sign("sha256", Buffer.from(unsigned), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

export function http2Post(): ApnsPost {
  const sessions = new Map<string, ClientHttp2Session>();
  const sessionFor = (origin: string): ClientHttp2Session => {
    const open = sessions.get(origin);
    if (open && !open.closed && !open.destroyed) return open;
    const session = connect(origin);
    const drop = () => {
      if (sessions.get(origin) === session) sessions.delete(origin);
      session.destroy();
    };
    session.on("error", drop);
    session.on("goaway", drop);
    session.on("close", drop);
    session.unref();
    sessions.set(origin, session);
    return session;
  };
  return (origin, headers, body) =>
    new Promise((resolve, reject) => {
      const request = sessionFor(origin).request(headers);
      let status = 0;
      let answer = "";
      request.setEncoding("utf8");
      request.setTimeout(ANSWER_WITHIN_MS, () => {
        request.close();
        reject(new Error("Apple's push service did not answer in 10 seconds"));
      });
      request.on("response", (received) => { status = Number(received[":status"]); });
      request.on("data", (chunk: string) => { answer += chunk; });
      request.on("error", reject);
      request.on("end", () => resolve({ status, body: answer }));
      request.end(body);
    });
}

function reasonOf(body: string): string | undefined {
  try {
    const reason = (JSON.parse(body) as { reason?: unknown }).reason;
    return typeof reason === "string" ? reason : undefined;
  } catch {
    return undefined;
  }
}

export function apnsLiveSender(apns: ApnsKey, options: { post?: ApnsPost; now?: () => number } = {}): LiveSender {
  const post = options.post ?? http2Post();
  const now = options.now ?? Date.now;
  const sandboxTokens = new Set<string>();
  let auth: { value: string; madeAt: number } | null = null;
  const bearer = () => {
    if (!auth || now() - auth.madeAt >= AUTH_LASTS_MS) auth = { value: apnsAuth(apns, now()), madeAt: now() };
    return auth.value;
  };
  return async ({ token, priority, aps }) => {
    const headers = {
      ":method": "POST",
      ":path": `/3/device/${token}`,
      authorization: `bearer ${bearer()}`,
      "apns-topic": LIVE_STATUS_TOPIC,
      "apns-push-type": "liveactivity",
      "apns-priority": String(priority),
    };
    const body = JSON.stringify({ aps });
    const hosts = sandboxTokens.has(token) ? [APNS_SANDBOX] : [APNS_PRODUCTION, APNS_SANDBOX];
    let answer: LiveSendAnswer = { ok: false, gone: false };
    for (const host of hosts) {
      try {
        const sent = await post(host, headers, body);
        if (sent.status === 200) {
          if (host === APNS_SANDBOX) sandboxTokens.add(token);
          return { ok: true, gone: false };
        }
        const reason = reasonOf(sent.body) ?? `status ${sent.status}`;
        if (reason === "ExpiredProviderToken") auth = null;
        answer = { ok: false, gone: sent.status === 410 || reason === "BadDeviceToken", reason };
        if (reason !== "BadDeviceToken") return answer;
      } catch (error) {
        return { ok: false, gone: false, reason: error instanceof Error ? error.message : String(error) };
      }
    }
    return answer;
  };
}
