import { describe, expect, it } from "vitest";
import { IMAGE_BYTES, spaceFrom } from "./disk-budget.ts";
import { fitsOnHome, noRoomFor, quotaWords, roomToAdd, sizeWords, workSpaceLeft } from "./space-checks.ts";

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const homeAt = (share: number) => spaceFrom({ at: 0, disk: { totalBytes: 19.2 * GB, freeBytes: share * 19.2 * GB }, systemBytes: IMAGE_BYTES, ownBytes: 0, saveSliceBytes: 0, saveCopyBytes: 0, pendingRestoreBytes: 0 });

describe("plain sizes in what the dog and the person read", () => {
  it("says KB, MB or GB and never a negative size", () => {
    expect(sizeWords(0)).toBe("0 KB");
    expect(sizeWords(-5 * MB)).toBe("0 KB");
    expect(sizeWords(9)).toBe("1 KB");
    expect(sizeWords(3 * MB + 100)).toBe("3 MB");
    expect(sizeWords(2.25 * GB)).toBe("2.3 GB");
    expect(sizeWords(Number.NaN)).toBe("0 KB");
    expect(workSpaceLeft(homeAt(0.03))).toBe("0 KB");
    expect(quotaWords(2.5 * GB, 2 * GB)).toBe("this chat's files on the home hold 2.5 GB of its 2.0 GB");
  });
});

describe("whether something fits on the home now", () => {
  it("lets anything through when the home cannot be read", () => {
    expect(fitsOnHome(null, 50 * GB)).toBe(true);
    expect(noRoomFor(null, 50 * GB, "the session copy")).toBeNull();
    expect(roomToAdd(null, 10 * GB)).toBe(Number.POSITIVE_INFINITY);
  });

  it("measures against the work space left and names both sizes when it does not fit", () => {
    const tight = homeAt(0.08);
    expect(fitsOnHome(tight, tight.allowanceLeft)).toBe(true);
    expect(noRoomFor(tight, tight.allowanceLeft + MB, "the session copy")).toMatch(/^the session copy needs \d+ MB and the home's work space has \d+ MB left$/);
    expect(noRoomFor(homeAt(0.03), 4, "the session copy")).toBe("the session copy needs 1 KB and the home's work space has 0 KB left");
  });

  it("gives a chat the smaller of the work space left and its quota left, never below nothing", () => {
    const room = homeAt(0.4);
    expect(roomToAdd(room)).toBe(room.allowanceLeft);
    expect(roomToAdd(room, room.quotaBytes - 10 * MB)).toBe(10 * MB);
    expect(roomToAdd(room, room.quotaBytes + GB)).toBe(0);
    expect(roomToAdd(homeAt(0.03), 0)).toBe(0);
  });
});
