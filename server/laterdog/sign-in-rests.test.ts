import { expect, it, vi } from "vitest";
import type { SignInStatus } from "./account-keeper.ts";
import { keeperSaw, type SignInRests } from "./sign-in-rests.ts";

const status = (extra: Partial<SignInStatus>): SignInStatus => ({
  instanceId: "a", kind: "codex", state: "fresh", expiresAt: null, checkedAt: 0, renewedAt: null, failures: 0, handedOver: false, setAside: false, ...extra,
});

function rests() {
  const kept = { signedInAgain: vi.fn((_id: string, _via?: string) => true) };
  return kept satisfies SignInRests;
}

it("clears a rest after a renewal that came back good", () => {
  const kept = rests();
  keeperSaw(kept, status({ state: "renewed" }));
  expect(kept.signedInAgain).toHaveBeenCalledWith("a", "account-keeper");
});

it("leaves a rest from a failed turn alone when the keeper only read a saved sign-in, or found it failing or signed out", () => {
  const kept = rests();
  keeperSaw(kept, status({ state: "fresh" }));
  keeperSaw(kept, status({ state: "failing", failures: 1 }));
  keeperSaw(kept, status({ state: "signed-out", failures: 2, setAside: true }));
  keeperSaw(kept, undefined);
  expect(kept.signedInAgain).not.toHaveBeenCalled();
});
