import { describe, expect, it } from "vitest";
import { candidateName, DURABLE_OBJECT_REGION, judgePlace, MOST_PLACE_TRIES, placedBeside, placeFrom, placeOfPiece, resolvePlaced, type VerdictStorage } from "./placement.ts";

function memory(): VerdictStorage & { values: Map<string, unknown> } {
  const values = new Map<string, unknown>();
  return {
    values,
    get: async <T>(key: string) => values.get(key) as T | undefined,
    put: async <T>(key: string, value: T) => void values.set(key, value),
  };
}

class Piece {
  readonly storage = memory();
  claims = 0;
  calls = 0;
  constructor(readonly name: string, readonly colo: string) {}
  async claimPlace(place: string | null, last: boolean): Promise<boolean> {
    this.claims += 1;
    return judgePlace(this.storage, place, last, async () => this.colo);
  }
  async work(): Promise<string> {
    this.calls += 1;
    return this.name;
  }
}

class World {
  readonly pieces = new Map<string, Piece>();
  readonly hints = new Map<string, string | null>();
  constructor(private readonly cityOf: (name: string, hint: string | null) => string) {}
  readonly namespace = {
    idFromName: (name: string) => name,
    idFromString: (id: string) => id,
    get: (id: string, options?: { locationHint?: typeof DURABLE_OBJECT_REGION }) => {
      let piece = this.pieces.get(id);
      if (!piece) {
        const hint = options?.locationHint ?? null;
        piece = new Piece(id, this.cityOf(id, hint));
        this.pieces.set(id, piece);
        this.hints.set(id, hint);
      }
      return piece;
    },
  };
}

const here = async () => "LAX";

describe("pieces of a home are kept only where the home is", () => {
  it("reads a place only as a three-letter city", () => {
    expect(placeFrom(" lax ")).toBe("LAX");
    expect(placeFrom("los angeles")).toBeNull();
    expect(placeFrom(undefined)).toBeNull();
  });

  it("keeps a new object that reports the home's city and records the verdict once", async () => {
    const storage = memory();
    expect(await judgePlace(storage, "LAX", false, async () => "LAX")).toBe(true);
    expect(await judgePlace(storage, "SJC", false, async () => "LAX")).toBe(true);
    expect(await placeOfPiece(storage)).toBe("LAX");
  });

  it("refuses a new object elsewhere for good, so a retry or a second creator gets the same answer", async () => {
    const storage = memory();
    expect(await judgePlace(storage, "LAX", false, async () => "SJC")).toBe(false);
    expect(await judgePlace(storage, "LAX", false, async () => "LAX")).toBe(false);
    expect(await judgePlace(storage, null, false, async () => "SJC")).toBe(false);
    expect(await placeOfPiece(storage)).toBeNull();
  });

  it("lets a caller without a place use an object nobody judged, and never writes a verdict for it", async () => {
    const storage = memory();
    expect(await judgePlace(storage, null, false, async () => "DFW")).toBe(true);
    expect(storage.values.size).toBe(0);
  });

  it("walks to the next name until an object lands in the home's city, creating it without the hint from that city", async () => {
    const world = new World((name) => (name.endsWith("~2") ? "LAX" : "SJC"));
    const { stub, attempt } = await resolvePlaced(world.namespace, "box:p1", "LAX", "LAX");
    expect(attempt).toBe(2);
    expect(stub.name).toBe(candidateName("box:p1", 2));
    expect(world.hints.get("box:p1~2")).toBeNull();
  });

  it("finds the same object for a caller that has no place, and for a second creator", async () => {
    const world = new World((name) => (name.endsWith("~1") ? "LAX" : "SJC"));
    await resolvePlaced(world.namespace, "pool-line:h1", "LAX", "LAX");
    const second = new World(() => "unused");
    second.pieces.clear();
    for (const [name, piece] of world.pieces) second.pieces.set(name, piece);
    expect((await resolvePlaced(second.namespace, "pool-line:h1", null, "DFW")).stub.name).toBe("pool-line:h1~1");
    const third = new World(() => "unused");
    for (const [name, piece] of world.pieces) third.pieces.set(name, piece);
    expect((await resolvePlaced(third.namespace, "pool-line:h1", "LAX", "LAX")).stub.name).toBe("pool-line:h1~1");
  });

  it("keeps the last name it tries, so a home whose city takes no new objects still gets its pieces", async () => {
    const world = new World(() => "LAX");
    const { attempt } = await resolvePlaced(world.namespace, "chat:h1/c1", "SEA", "SEA");
    expect(attempt).toBe(MOST_PLACE_TRIES - 1);
  });

  it("uses the hint when the caller is not in the home's city", async () => {
    const world = new World(() => "LAX");
    await resolvePlaced(world.namespace, "box:p2", "LAX", "DFW");
    expect(world.hints.get("box:p2")).toBe(DURABLE_OBJECT_REGION);
  });

  it("answers an object that existed before places from its own name, as before", async () => {
    const world = new World(() => "DFW");
    const { stub, attempt } = await resolvePlaced(world.namespace, "h9/dog", null, "LAX");
    expect(attempt).toBe(0);
    expect(stub.storage.values.size).toBe(0);
    expect(world.hints.get("h9/dog")).toBe(DURABLE_OBJECT_REGION);
  });

  it("resolves once per name, then calls the kept object directly", async () => {
    const world = new World((name) => (name.endsWith("~1") ? "LAX" : "SJC"));
    const stub = placedBeside(world.namespace, "h2/dog", "LAX", here);
    expect(await stub.work()).toBe("h2/dog~1");
    expect(await stub.work()).toBe("h2/dog~1");
    const again = placedBeside(world.namespace, "h2/dog", "LAX", here);
    expect(await again.work()).toBe("h2/dog~1");
    expect(world.pieces.get("h2/dog~1")!.claims).toBe(1);
    expect(world.pieces.get("h2/dog~1")!.calls).toBe(3);
  });
});
