import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boxIsOn, startBoxDefault } from "./box-default.ts";
import { boxLeftoverCommand } from "./box-leftovers.ts";
import { readBoxScreens, setBoxScreen } from "./box-screen.ts";
import { createDogRetirement, dogFolderIds, type DogRetirementDeps } from "./dog-retirement.ts";
import { DogGone, readRetiredDogs, refuseRetiredDog, retiredDog, useRetiredDogs } from "./retired-dogs.ts";

type Head = { revision: string; parent: string | null; manifest: string | null; state: "live" | "tombstone" };
const hash = (n: number) => n.toString(16).padStart(64, "0");

function folderStore() {
  const heads = new Map<string, Head>();
  const calls: string[] = [];
  let conflicts = 0;
  let revision = 100;
  const send = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const [, , , , botId, folderId, route] = url.pathname.split("/");
    const key = `${botId}/${folderId}`;
    calls.push(`${init?.method ?? "GET"} ${folderId} ${route}`);
    if (route === "head") {
      const head = heads.get(key);
      return head ? Response.json(head) : Response.json({ error: "never_published" }, { status: 404 });
    }
    if (route === "revoke") return new Response(null, { status: 204 });
    if (route === "commit") {
      const body = JSON.parse(String(init?.body)) as { parent: string; manifest: null };
      const head = heads.get(key)!;
      if (conflicts > 0) {
        conflicts -= 1;
        heads.set(key, { ...head, parent: head.revision, revision: hash(revision++) });
        return Response.json({ error: "head_changed" }, { status: 409 });
      }
      if (body.parent !== head.revision) return Response.json({ error: "head_changed" }, { status: 409 });
      heads.set(key, { revision: hash(revision++), parent: head.revision, manifest: null, state: "tombstone" });
      return Response.json(heads.get(key), { status: 201 });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  return {
    send, calls, heads,
    live(botId: string, folderId: string) { heads.set(`${botId}/${folderId}`, { revision: hash(revision++), parent: null, manifest: hash(1), state: "live" }); },
    conflictOnce() { conflicts = 1; },
  };
}

describe("deleting a dog", () => {
  let dir = "";
  let file = "";
  let order: string[];
  let dogs: Set<string>;
  let box: Set<string>;
  let computers: Map<string, string[]>;
  let computerFails = 0;
  let store: ReturnType<typeof folderStore>;

  const deps = (): DogRetirementDeps => ({
    file,
    storage: { origin: "https://home.example.test", bootstrap: "b".repeat(43), send: store.send },
    dogExists: (id) => dogs.has(id),
    computerIds: async (id) => computers.get(id) ?? [],
    boxGuestId: (id) => `cmp_box${id.slice(0, 6)}`,
    removeComputers: async (id) => {
      order.push(`remove computer ${id}`);
      if (computerFails > 0) { computerFails -= 1; throw new Error("the computers service did not answer"); }
      const removed = computers.get(id) ?? [];
      computers.delete(id);
      return removed;
    },
    onBox: (id) => box.has(id),
    clearBox: async (id, folders) => { order.push(`clear box ${id} ${folders.join(",")}`); },
    leaveBox: (id) => { order.push(`leave box ${id}`); box.delete(id); },
    boxDogs: () => [...box],
    log: () => {},
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "laterdog-retire-"));
    file = join(dir, "dog-retirements.json");
    order = [];
    dogs = new Set();
    box = new Set();
    computers = new Map();
    computerFails = 0;
    store = folderStore();
    useRetiredDogs(file);
  });
  afterEach(() => {
    useRetiredDogs(undefined);
    rmSync(dir, { recursive: true, force: true });
  });

  it("removes its folders in storage first, never through a computer, and then deletes its computer", async () => {
    const retirement = createDogRetirement(deps());
    dogs.add("dog-a");
    computers.set("dog-a", ["cmp_a1"]);
    store.live("dog-a", "dog");
    store.live("dog-a", "task-chat1");
    retirement.claim({ id: "dog-a", threadIds: ["chat1", "chat2"] });
    expect(retiredDog("dog-a")).toBe(true);
    expect(() => refuseRetiredDog("dog-a")).toThrow(DogGone);
    dogs.delete("dog-a");
    expect(await retirement.finish("dog-a")).toBe(true);
    expect(store.calls).toEqual([
      "POST dog revoke", "POST dog revoke", "GET dog head", "POST dog commit",
      "POST task-chat1 revoke", "POST task-chat1 revoke", "GET task-chat1 head", "POST task-chat1 commit",
      "POST task-chat2 revoke", "POST task-chat2 revoke", "GET task-chat2 head",
    ]);
    expect(store.heads.get("dog-a/dog")?.state).toBe("tombstone");
    expect(store.heads.get("dog-a/task-chat1")?.state).toBe("tombstone");
    expect(order).toEqual(["remove computer dog-a"]);
    const entry = readRetiredDogs(file)["dog-a"]!;
    expect(entry.done).toBeTypeOf("number");
    expect(Object.keys(entry.steps ?? {})).toEqual(["folders", "computer"]);
    expect(retiredDog("dog-a")).toBe(true);
  });

  it("finishes a delete cut off partway from its claim, without redoing the steps already done", async () => {
    const retirement = createDogRetirement(deps());
    dogs.add("dog-b");
    computers.set("dog-b", ["cmp_b1"]);
    store.live("dog-b", "dog");
    retirement.claim({ id: "dog-b", threadIds: [] });
    dogs.delete("dog-b");
    computerFails = 1;
    expect(await retirement.finish("dog-b")).toBe(false);
    const cut = readRetiredDogs(file)["dog-b"]!;
    expect(cut.done).toBeUndefined();
    expect(cut.steps?.folders).toBeTypeOf("number");
    expect(cut.problem).toContain("did not answer");
    const commitsBefore = store.calls.filter((call) => call.endsWith("commit")).length;
    const again = createDogRetirement(deps());
    expect(await again.resume()).toEqual({ finished: 1, waiting: 0, released: 0 });
    expect(store.calls.filter((call) => call.endsWith("commit")).length).toBe(commitsBefore);
    expect(order).toEqual(["remove computer dog-b", "remove computer dog-b"]);
    expect(computers.has("dog-b")).toBe(false);
    expect(readRetiredDogs(file)["dog-b"]!.done).toBeTypeOf("number");
  });

  it("keeps a dog whose delete stopped before the dog was removed, and lets it have computers again", async () => {
    dogs.add("dog-c");
    createDogRetirement(deps()).claim({ id: "dog-c", threadIds: [] });
    expect(retiredDog("dog-c")).toBe(true);
    expect(await createDogRetirement(deps()).resume()).toEqual({ finished: 0, waiting: 0, released: 1 });
    expect(retiredDog("dog-c")).toBe(false);
    expect(order).toEqual([]);
    expect(store.calls).toEqual([]);
  });

  it("drops the claim when the delete is refused after claiming", () => {
    dogs.add("dog-d");
    const retirement = createDogRetirement(deps());
    retirement.claim({ id: "dog-d", threadIds: [] });
    retirement.release("dog-d");
    expect(retiredDog("dog-d")).toBe(false);
  });

  it("reads the folder again when it changed under the removal", async () => {
    const retirement = createDogRetirement(deps());
    dogs.add("dog-e");
    store.live("dog-e", "dog");
    retirement.claim({ id: "dog-e", threadIds: [] });
    dogs.delete("dog-e");
    store.conflictOnce();
    expect(await retirement.finish("dog-e")).toBe(true);
    expect(store.calls.filter((call) => call.startsWith("GET dog head")).length).toBe(2);
    expect(store.heads.get("dog-e/dog")?.state).toBe("tombstone");
  });

  it("clears a box dog's folders on the box and takes it off the box list before deleting its computer", async () => {
    const retirement = createDogRetirement(deps());
    dogs.add("dog-f");
    box.add("dog-f");
    retirement.claim({ id: "dog-f", threadIds: ["t1"] });
    dogs.delete("dog-f");
    expect(await retirement.finish("dog-f")).toBe(true);
    expect(order).toEqual(["clear box dog-f dog,task-t1", "leave box dog-f", "remove computer dog-f"]);
    expect(box.has("dog-f")).toBe(false);
  });

  it("clears what a dog deleted before this fix left on the box, from the box list", async () => {
    box.add("gone-dog");
    const outcome = await createDogRetirement(deps()).resume();
    expect(outcome).toEqual({ finished: 1, waiting: 0, released: 0 });
    expect(order).toEqual(["clear box gone-dog dog", "leave box gone-dog", "remove computer gone-dog"]);
    expect(box.size).toBe(0);
    expect(retiredDog("gone-dog")).toBe(true);
  });

  it("finishes a leftover named with its chats, and refuses a dog that still exists", async () => {
    dogs.add("alive");
    const retirement = createDogRetirement(deps());
    expect(retirement.leftover("alive", ["x"])).toBeNull();
    store.live("old-dog", "task-c1");
    expect(retirement.leftover("old-dog", ["c1"])?.folders).toEqual(["dog", "task-c1"]);
    expect(await retirement.finish("old-dog")).toBe(true);
    expect(store.heads.get("old-dog/task-c1")?.state).toBe("tombstone");
  });

  it("names the dog's own folder and one folder per chat", () => {
    expect(dogFolderIds({ id: "d", threadIds: ["a", "a", "b", "../x"] })).toEqual(["dog", "task-a", "task-b"]);
  });

  it("removes the box copies of the dog's folders as that dog, and only those", () => {
    const command = boxLeftoverCommand("dog-g", ["dog", "task-t1"]);
    expect(command).toContain("/workspaces/dog-g'");
    expect(command).toContain("/task-workspaces/dog-g'");
    expect(command).toContain("/task-workspaces/dog-g/t1'");
    expect(command).toMatch(/^rm -rf -- /);
    expect(command.endsWith("echo laterdog-box-clear")).toBe(true);
  });
});

describe("a new dog on a home whose box is on", () => {
  let dir = "";
  let file = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "laterdog-box-default-"));
    file = join(dir, "box-screens.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("starts on the box, while dogs already there and changes to existing dogs stay as they are", () => {
    setBoxScreen(file, "old-on-box", true);
    const defaults = startBoxDefault({ file, dogs: () => ["old-on-box", "old-own-computer"], boxCloud: () => true, log: () => {} });
    expect(defaults.notice({ type: "bot", botId: "old-own-computer" })).toBe(false);
    expect(defaults.notice({ type: "bot", botId: "new-dog" })).toBe(true);
    expect(defaults.notice({ type: "bot", botId: "new-dog" })).toBe(false);
    expect([...readBoxScreens(file)].sort()).toEqual(["new-dog", "old-on-box"]);
  });

  it("keeps new dogs off the box when no dog uses the box or the home has no Cloud computers", () => {
    const empty = startBoxDefault({ file, dogs: () => [], boxCloud: () => true, log: () => {} });
    expect(empty.notice({ type: "bot", botId: "first" })).toBe(false);
    setBoxScreen(file, "someone", true);
    expect(boxIsOn({ file, boxCloud: () => false })).toBe(false);
    const trial = startBoxDefault({ file, dogs: () => ["someone"], boxCloud: () => false, log: () => {} });
    expect(trial.notice({ type: "bot", botId: "second" })).toBe(false);
    expect([...readBoxScreens(file)]).toEqual(["someone"]);
  });
});
