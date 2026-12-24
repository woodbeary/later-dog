import { generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { cloudHomeChildEnvironments } from "../cloud-home-start.ts";
import type { CloudHomeConfig } from "../cloud-home.ts";
import { cloudHomeSecrets, withoutCloudSecrets } from "../cloud-secrets.ts";
import { apnsAuth, apnsLiveSender, readApnsKey, APNS_PRODUCTION, APNS_SANDBOX, type ApnsKey, type ApnsPost } from "./live-status-apns.ts";

const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
const env = {
  LATERDOG_APNS_KEY: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString().replaceAll("\n", "\\n"),
  LATERDOG_APNS_KEY_ID: "TESTKEYID1",
  LATERDOG_APNS_TEAM_ID: "TESTTEAM01",
};

function key(): ApnsKey {
  const read = readApnsKey(env);
  if (!("key" in read)) throw new Error(read.problem);
  return read.key;
}

function recorded(answers: (origin: string) => { status: number; body: string }) {
  const calls: { origin: string; headers: Record<string, string>; body: string }[] = [];
  const post: ApnsPost = async (origin, headers, body) => {
    calls.push({ origin, headers, body });
    return answers(origin);
  };
  return { calls, post };
}

const push = { token: "c".repeat(64), priority: 10 as const, aps: { event: "update" } };

describe("the Apple push key", () => {
  it("is missing unless all three parts are set", () => {
    expect(readApnsKey({})).toEqual({ problem: "no-key" });
    for (const name of Object.keys(env)) expect(readApnsKey({ ...env, [name]: "" })).toEqual({ problem: "no-key" });
  });

  it("signs a token Apple can check", () => {
    const [head, claims, signature] = apnsAuth(key(), 1_800_000_000_000).split(".") as [string, string, string];
    expect(JSON.parse(Buffer.from(head, "base64url").toString())).toEqual({ alg: "ES256", kid: "TESTKEYID1" });
    expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toEqual({ iss: "TESTTEAM01", iat: 1_800_000_000 });
    expect(verify("sha256", Buffer.from(`${head}.${claims}`), { key: pair.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"))).toBe(true);
  });

  it("reaches a Cloud home's server apart from the environment its engines see", () => {
    const given = { PATH: "/usr/bin", LATERDOG_APNS_KEY: "test-push-key" };
    expect(cloudHomeSecrets(given)).toEqual({ LATERDOG_APNS_KEY: "test-push-key" });
    expect(withoutCloudSecrets(given)).toEqual({ PATH: "/usr/bin" });
  });

  it("reaches a Cloud home's server whole, with its key ID and team ID", () => {
    const config = { publicOrigin: "https://home.example.com" } as CloudHomeConfig;
    const { server, secrets } = cloudHomeChildEnvironments(config, env, "/data");
    expect(readApnsKey({ ...server, ...secrets })).toHaveProperty("key");
    expect(server.LATERDOG_APNS_KEY).toBeUndefined();
  });
});

describe("sending a live status push", () => {
  it("names the live activity push type and topic, and keeps one signed token for a while", async () => {
    let clock = 1_800_000_000_000;
    const { calls, post } = recorded(() => ({ status: 200, body: "" }));
    const send = apnsLiveSender(key(), { post, now: () => clock });
    expect(await send(push)).toEqual({ ok: true, gone: false });
    clock += 39 * 60_000;
    await send(push);
    clock += 2 * 60_000;
    await send(push);
    expect(calls[0]!.origin).toBe(APNS_PRODUCTION);
    expect(calls[0]!.headers).toMatchObject({ ":path": `/3/device/${push.token}`, "apns-push-type": "liveactivity", "apns-topic": "dog.later.phone.push-type.liveactivity", "apns-priority": "10" });
    expect(JSON.parse(calls[0]!.body)).toEqual({ aps: { event: "update" } });
    expect(calls[1]!.headers.authorization).toBe(calls[0]!.headers.authorization);
    expect(calls[2]!.headers.authorization).not.toBe(calls[0]!.headers.authorization);
  });

  it("falls back to the development push host for a development build's token and stays there", async () => {
    const { calls, post } = recorded((origin) => origin === APNS_SANDBOX ? { status: 200, body: "" } : { status: 400, body: '{"reason":"BadDeviceToken"}' });
    const send = apnsLiveSender(key(), { post });
    expect((await send(push)).ok).toBe(true);
    await send(push);
    expect(calls.map((call) => call.origin)).toEqual([APNS_PRODUCTION, APNS_SANDBOX, APNS_SANDBOX]);
  });

  it("reports a token as gone only when Apple says so", async () => {
    const gone = apnsLiveSender(key(), { post: recorded(() => ({ status: 410, body: '{"reason":"Unregistered"}' })).post });
    expect(await gone(push)).toEqual({ ok: false, gone: true, reason: "Unregistered" });
    const busy = apnsLiveSender(key(), { post: recorded(() => ({ status: 429, body: '{"reason":"TooManyRequests"}' })).post });
    expect(await busy(push)).toEqual({ ok: false, gone: false, reason: "TooManyRequests" });
    const nowhere = apnsLiveSender(key(), { post: async () => { throw new Error("offline"); } });
    expect(await nowhere(push)).toEqual({ ok: false, gone: false, reason: "offline" });
  });
});
