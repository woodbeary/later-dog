import { beforeEach, describe, expect, it } from "vitest";
import { PLACE_HEADER } from "../../../../shared/placement.ts";
import { forgetHomePlaces, homePlace, newHomePlace, placedFetcher } from "../src/home-place.ts";

const evidence = (formers: unknown[], saved: boolean, colo: string | null) => ({
  formerIdentities: Promise.resolve(formers),
  savedFiles: async () => saved,
  colo: async () => colo,
});

beforeEach(() => forgetHomePlaces());

describe("a new home names the city its pieces are kept in", () => {
  it("takes its own city when nothing of the home existed before", async () => {
    expect(await newHomePlace(evidence([null, null], false, "LAX"))).toBe("LAX");
  });

  it("takes no city for a home that a former object held, so its existing dogs and chats are found where they are", async () => {
    expect(await newHomePlace(evidence([null, { machineId: "h1" }], false, "LAX"))).toBeUndefined();
  });

  it("takes no city for a home with saved files", async () => {
    expect(await newHomePlace(evidence([null], true, "LAX"))).toBeUndefined();
  });

  it("takes no city when it cannot read its own", async () => {
    expect(await newHomePlace(evidence([], false, null))).toBeUndefined();
  });
});

describe("the home's address tells its coordinator the home's city", () => {
  it("asks the home once and then keeps the answer", async () => {
    let asked = 0;
    const ask = async () => {
      asked += 1;
      return "SJC";
    };
    expect(await homePlace("h1", ask)).toBe("SJC");
    expect(await homePlace("h1", ask)).toBe("SJC");
    expect(asked).toBe(1);
  });

  it("asks again after ten minutes when the home had no city", async () => {
    let asked = 0;
    const ask = async () => {
      asked += 1;
      return null;
    };
    await homePlace("h2", ask, 0);
    await homePlace("h2", ask, 60_000);
    await homePlace("h2", ask, 11 * 60_000);
    expect(asked).toBe(2);
  });

  it("sets the city on every coordinator request and drops one a caller sent", async () => {
    const seen: Array<string | null> = [];
    const coordinator = { fetch: async (request: Request) => (seen.push(request.headers.get(PLACE_HEADER)), new Response("ok")) };
    await placedFetcher(coordinator as never, async () => "LAX").fetch(new Request("https://coordinator/x", { headers: { [PLACE_HEADER]: "DFW" } }));
    await placedFetcher(coordinator as never, async () => null).fetch(new Request("https://coordinator/x", { headers: { [PLACE_HEADER]: "DFW" } }));
    expect(seen).toEqual(["LAX", null]);
  });
});
