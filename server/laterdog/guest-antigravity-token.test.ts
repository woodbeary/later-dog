import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const home = mkdtempSync(join(tmpdir(), "laterdog-guest-ag-"));
const ID = "antigravity-5b0c1f9e-2d4a-4e7b-9c3f-8a1d6e2b7c40";
const ACCESS_ONLY_ID = "antigravity-9f0c1f9e-2d4a-4e7b-9c3f-8a1d6e2b7c41";
const NOW = Date.parse("2026-11-28T05:00:00Z");

let guestCliCredentials: typeof import("./guest-cli-credentials.ts").guestCliCredentials;

beforeAll(async () => {
  vi.stubEnv("LATERDOG_HOME", home);
  vi.resetModules();
  ({ guestCliCredentials } = await import("./guest-cli-credentials.ts"));
  const { antigravityProfileDirectory, antigravityTokenPath } = await import("../drivers/antigravity-acp.ts");
  const fullPath = antigravityTokenPath(antigravityProfileDirectory(ID));
  mkdirSync(join(antigravityProfileDirectory(ID), "antigravity-cli"), { recursive: true });
  writeFileSync(fullPath, JSON.stringify({
    token: { access_token: "fixture-access", token_type: "Bearer", refresh_token: "fixture-refresh", expiry: "2026-11-28T05:43:00Z", expires_in: 3599 },
    auth_method: "consumer",
    id_token_email: "owner@example.test",
  }));

  const accessOnlyPath = antigravityTokenPath(antigravityProfileDirectory(ACCESS_ONLY_ID));
  mkdirSync(join(antigravityProfileDirectory(ACCESS_ONLY_ID), "antigravity-cli"), { recursive: true });
  writeFileSync(accessOnlyPath, JSON.stringify({
    token: { access_token: "fixture-access-only", token_type: "Bearer", expiry: "2026-11-28T05:43:00Z", expires_in: 3599 },
    auth_method: "consumer",
    id_token_email: "owner@example.test",
  }));
});

afterAll(() => { vi.unstubAllEnvs(); });

describe("a handed-over Antigravity sign-in on a dog's computer", () => {
  it("lends the engine's saved sign-in whole with refresh_token so the computer's engine renews expired access tokens", async () => {
    const out = await guestCliCredentials("antigravityAgent", ID, {}, Date.parse("2026-11-28T06:00:00Z"));
    const lent = JSON.parse(out.files.antigravity!);
    expect(lent.token.access_token).toBe("fixture-access");
    expect(lent.token.refresh_token).toBe("fixture-refresh");
    expect(lent.auth_method).toBe("consumer");
  });

  it("reads a legacy acp_token.json fallback when the new token file is not yet written", async () => {
    const { antigravityProfileDirectory } = await import("../drivers/antigravity-acp.ts");
    const id = "antigravity-0a7e3c11-9b2d-4f60-8c5e-1d2f3a4b5c6d";
    const dir = join(antigravityProfileDirectory(id), "antigravity-acp");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "acp_token.json"), JSON.stringify({
      token: { access_token: "legacy-access", token_type: "Bearer", refresh_token: "legacy-refresh", expiry: "2026-11-28T05:43:00Z", expires_in: 3599 },
      auth_method: "consumer",
      id_token_email: "owner@example.test",
    }));
    const lent = JSON.parse((await guestCliCredentials("antigravityAgent", id, {}, NOW)).files.antigravity!);
    expect(lent.token.refresh_token).toBe("legacy-refresh");
  });

  it("lends an access-only token when fresh and refuses it when expired", async () => {
    const out = await guestCliCredentials("antigravityAgent", ACCESS_ONLY_ID, {}, NOW);
    const lent = JSON.parse(out.files.antigravity!);
    expect(lent.token.access_token).toBe("fixture-access-only");
    expect(lent.token.expiry).toBe("2026-11-28T05:43:00Z");
    await expect(guestCliCredentials("antigravityAgent", ACCESS_ONLY_ID, {}, Date.parse("2026-11-28T06:00:00Z"))).rejects.toThrow("current access token");
  });
});
