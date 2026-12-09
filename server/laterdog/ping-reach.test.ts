import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createPhonePush } from "./phone-push.ts";
import { pingReach } from "./ping-reach.ts";

const LATER_DOG = "ExponentPushToken[abcdefghij0123456789]";
const UNTAGGED = "ExponentPushToken[zyxwvutsrq9876543210]";
const made: string[] = [];
afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});

function phones() {
  const dataDir = mkdtempSync(join(tmpdir(), "laterdog-ping-reach-"));
  made.push(dataDir);
  return createPhonePush({ dataDir, note: () => undefined });
}

it("counts only the phones the home pings, never a token that did not say it is the later.dog app", () => {
  const push = phones();
  expect(pingReach(push)).toEqual({ pings: { phones: 0 } });
  push.register(UNTAGGED);
  expect(push.tokens()).toEqual([UNTAGGED]);
  expect(pingReach(push)).toEqual({ pings: { phones: 0 } });
  push.register(LATER_DOG, "later.dog");
  expect(pingReach(push)).toEqual({ pings: { phones: 1 } });
  push.register(LATER_DOG, "later.dog");
  expect(pingReach(push)).toEqual({ pings: { phones: 1 } });
  push.unregister(LATER_DOG);
  expect(pingReach(push)).toEqual({ pings: { phones: 0 } });
});

it("agrees with what the home tells the phone when it registers", () => {
  const push = phones();
  push.register(LATER_DOG, "later.dog");
  expect(push.status(LATER_DOG)).toEqual({ registered: true, app: "later.dog", getsPings: true, phones: pingReach(push).pings.phones });
});
