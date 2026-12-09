import { expect, it, vi } from "vitest";
import type { SignInStatus } from "./account-keeper.ts";
import { keeperSaw, type SignInRests } from "./sign-in-rests.ts";

const status = (extra: Partial<SignInStatus>): SignInStatus => ({
  instanceId: "a", kind: "codex", state: "fresh", expiresAt: null, checkedAt: 0, renewedAt: null, failures: 0, handedOver: false, setAside: false, ...extra,
});

function rests(asideNow = false) {
  const kept = { signedInAgain: vi.fn((_id: string, _via?: string) => true), setAside: vi.fn((_id: string, _failures: number) => undefined), setAsideNow: vi.fn((_id: string) => asideNow) };
  return kept satisfies SignInRests;
}

it("sets an account aside once the keeper gives up on it", () => {
  const kept = rests();
  keeperSaw(kept, status({ state: "signed-out", failures: 3, setAside: true }));
  expect(kept.setAside).toHaveBeenCalledWith("a", 3);
  expect(kept.signedInAgain).not.toHaveBeenCalled();
});

it("clears a rest after a renewal that came back good", () => {
  const kept = rests();
  keeperSaw(kept, status({ state: "renewed" }));
  expect(kept.signedInAgain).toHaveBeenCalledWith("a", "account-keeper");
});

it("leaves a rest from a failed turn alone when the keeper only read a saved sign-in", () => {
  const kept = rests(false);
  keeperSaw(kept, status({ state: "fresh" }));
  expect(kept.signedInAgain).not.toHaveBeenCalled();
});

it("clears a set-aside account once a valid sign-in is saved for it again", () => {
  const kept = rests(true);
  keeperSaw(kept, status({ state: "fresh" }));
  expect(kept.signedInAgain).toHaveBeenCalledWith("a", "account-keeper");
});

it("does nothing for a failing check or an unknown account", () => {
  const kept = rests(true);
  keeperSaw(kept, status({ state: "failing", failures: 1 }));
  keeperSaw(kept, status({ state: "signed-out", failures: 2 }));
  keeperSaw(kept, undefined);
  expect(kept.signedInAgain).not.toHaveBeenCalled();
  expect(kept.setAside).not.toHaveBeenCalled();
});
