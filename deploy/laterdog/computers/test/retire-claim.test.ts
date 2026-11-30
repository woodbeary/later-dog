import { describe, expect, it } from "vitest";
import { signDesktopToken, verifyDesktopToken } from "../src/desktop-token";
import { claimLine, claimRetire } from "../src/retire-claim";

describe("retiring a computer", () => {
  it("claims the retirement first and revokes the desktop links it had handed out", async () => {
    const record = { id: "cmp_1", generation: 7 };
    const link = await signDesktopToken("secret", "cmp_1", record.generation, Math.floor(Date.now() / 1000) + 600);
    const { claim, resumed } = claimRetire(record, 1000);
    expect(resumed).toBe(false);
    expect(record).toMatchObject({ generation: 8, retiring: { at: 1000, generation: 8 } });
    expect(await verifyDesktopToken("secret", "cmp_1", record.generation, link, Math.floor(Date.now() / 1000))).toBe("invalid");
    expect(claimLine("cmp_1", claim, resumed)).toBe("laterdog computers: cmp_1 retire claimed; desktop links and routes revoked (generation 8)");
  });

  it("resumes a claim left by a stop partway through without claiming again", () => {
    const record = { id: "cmp_1", generation: 8, retiring: { at: 1000, generation: 8 } };
    const { resumed, claim } = claimRetire(record, 5000);
    expect(resumed).toBe(true);
    expect(record.generation).toBe(8);
    expect(claimLine("cmp_1", claim, resumed)).toMatch(/resuming its retirement claimed at 1970-01-01T00:00:01.000Z/);
  });
});
