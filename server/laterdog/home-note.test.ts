import { describe, expect, it } from "vitest";
import { createBoxCopies, type WentBack } from "./box-copies.ts";
import { HOME_NOTE_PREAMBLE, heldHomeNote, wentBackNote } from "./home-note.ts";
import { FYI_PREAMBLE, FYI_WAITING_LIMIT, fyiBusy, fyiWaiting, heldFyi, unreadFyis, withFyis } from "./inbox-digest.ts";

const DAY = { kind: "day" as const, name: "2026-12-17" };
const WENT: WentBack = { went: true, copy: DAY, savedAt: "2026-12-17T20:47:56.921Z", before: "2026-12-19T18:09:29.005Z" };

describe("the note a dog reads after its cloud computer went back to a saved copy", () => {
  it("says which copy, what is gone, and where the state from before is kept", () => {
    const note = wentBackNote(WENT)!;
    expect(note.title).toBe("This dog's cloud computer went back to its copy saved 2026-12-17 20:47 UTC");
    expect(note.text).toContain("has gone back to the copy saved 2026-12-17 20:47 UTC");
    expect(note.text).toContain("files, installs and running programs from after that moment are not on it");
    expect(note.text).toContain("kept as the saved copy named 2026-12-19T18:09:29.005Z");
    expect(note.text).toContain("check what is on the computer before you build on it");
  });

  it("says so when the return waits for the computer to open, and leaves out a state from before that was not kept", () => {
    const note = wentBackNote({ went: "at next use", copy: DAY, savedAt: "2026-12-17T20:47:56.921Z" })!;
    expect(note.title).toBe("This dog's cloud computer goes back to its copy saved 2026-12-17 20:47 UTC when it next opens");
    expect(note.text).toContain("goes back, the next time it opens, to the copy saved");
    expect(note.text).not.toContain("kept as the saved copy");
  });

  it("writes nothing for a return that did not happen", () => {
    expect(wentBackNote({ went: false, why: "changed", stopped: true })).toBeNull();
  });

  it("reaches the dog's next turn under later.dog's own heading, apart from what teammates left", () => {
    const pip = { id: "pip", name: "Pip", color: "#123456" };
    const home = { id: "h", ...heldHomeNote(wentBackNote(WENT)!) };
    expect(home).toMatchObject({ role: "bot", kind: "activity", fyi: { home: true }, tool: { ok: true } });
    expect("from" in home).toBe(false);
    const path = [{ id: "a", ...heldFyi(pip, "the build is green") }, home, { id: "u", role: "user", kind: "text" }];
    const unread = unreadFyis(path);
    expect(unread.map((note) => note.id)).toEqual(["a", "h"]);
    const text = withFyis(unread, (name, said) => `[${name}] ${said}`, "Carry on.");
    expect(text).toBe(`${HOME_NOTE_PREAMBLE}\n- ${home.fyi.text}\n\n${FYI_PREAMBLE}\n- [Pip] the build is green\n\nCarry on.`);
    expect(withFyis([home], () => "never a teammate", "Carry on.")).toBe(`${HOME_NOTE_PREAMBLE}\n- ${home.fyi.text}\n\nCarry on.`);
  });

  it("does not use up the room teammates have for their notes", () => {
    const notes = Array.from({ length: FYI_WAITING_LIMIT }, () => heldHomeNote(wentBackNote(WENT)!));
    expect(fyiWaiting(notes, "pip")).toEqual({ waiting: 0, fromSender: 0 });
    expect(fyiBusy("Quill", notes, "pip")).toBeNull();
  });

  it("is written when the computers service answers that the return happened, and not when it refused", async () => {
    const told: Array<{ dog: string; title: string | undefined }> = [];
    const answers: unknown[] = [{ went: WENT }, { went: { went: false, why: "changed" } }];
    const copies = createBoxCopies({
      onBox: () => true,
      working: () => false,
      box: () => ({ api: "http://box.test/v1", key: "k" }),
      send: (async () => new Response(JSON.stringify(answers.shift()))) as typeof fetch,
      wentBack: (dog, went) => told.push({ dog, title: wentBackNote(went)?.title }),
    });
    expect(copies.goBack("dog-a", { copy: DAY }).status).toBe(202);
    await copies.settled("dog-a");
    expect(copies.goBack("dog-a", { copy: DAY }).status).toBe(202);
    await copies.settled("dog-a");
    expect(told).toEqual([
      { dog: "dog-a", title: "This dog's cloud computer went back to its copy saved 2026-12-17 20:47 UTC" },
      { dog: "dog-a", title: undefined },
    ]);
  });
});
