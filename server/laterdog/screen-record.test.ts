import { describe, expect, it } from "vitest";
import { screenRecordEnabled } from "../config.ts";
import { toolDetailPreview } from "../tool-summary.ts";
import { screenRecord, type ScreenRecordRow } from "./screen-record.ts";
import { turnResults, turnResultsSchema } from "./turn-results.ts";

const said = (text: string) => [{ type: "text", text }];
const row = (name: string, input: unknown, output: unknown = said("done"), ok: boolean | undefined = true, turnId = "t1"): ScreenRecordRow =>
  ({ kind: "activity", turnId, tool: { name, ok, input: toolDetailPreview(input), output: toolDetailPreview(output) } });
const page = (...lines: string[]) => said(["Page: Sign in (https://shop.example/account/login?next=/cart)", ...lines].join("\n"));
const record = (...rows: ScreenRecordRow[]) => screenRecord(rows, "t1");

describe("what a turn did on screen", () => {
  it("is on only when the switch is true", () => {
    expect(screenRecordEnabled({})).toBe(false);
    expect(screenRecordEnabled({ features: {} })).toBe(false);
    expect(screenRecordEnabled({ features: { screenRecord: false } })).toBe(false);
    expect(screenRecordEnabled({ features: { screenRecord: "yes" as unknown as boolean } })).toBe(false);
    expect(screenRecordEnabled({ features: { screenRecord: true } })).toBe(true);
  });

  it.each([
    ["prefixed", "mcp__computer__"],
    ["bare", ""],
  ])("keeps sites, pressed controls and counts from %s tool names", (_kind, prefix) => {
    expect(record(
      row(`${prefix}open_url`, { url: "https://www.docs.example/guide/start?ref=abc" }),
      row(`${prefix}page_open`, { url: "https://shop.example/account/login?next=/cart" }, page(
        'link "Home" [e1]', '| button "Sign in" [e2] | button "Add to cart" disabled [e3] |', 'textbox "Email" (filled) [e4]',
      )),
      row(`${prefix}page_click`, { ref: "e2" }, said("Clicked e2.")),
      row(`${prefix}click`, { x: 4, y: 9 }),
      row(`${prefix}key_press`, { key: "Return" }),
      row(`${prefix}page_press`, { key: "Tab" }),
      row(`${prefix}type_text`, { text: "velvet armchair" }),
      row(`${prefix}page_fill`, { ref: "e4", text: "another private note" }),
      row(`${prefix}fill_secure_field`, { form_id: "f1", field_id: "password", x: 1, y: 2 }),
      row(`${prefix}screenshot`, {}),
    )).toEqual({ sites: ["docs.example", "shop.example"], controls: ["Sign in"], clicks: 2, keys: 2, typing: 2, secureFills: 1 });
  });

  it("reads a tool result given as one object, as the other engine reports it", () => {
    expect(record(
      row("page_read", {}, { content: said('Page: x (https://a.example/)\nbutton "Save" [e7]') }),
      row("page_click", { ref: "e7" }, { content: said("Clicked e7.") }),
      row("page_click", { ref: "e7" }, { content: said("The page tool failed."), isError: true }),
    )).toEqual({ controls: ["Save"], clicks: 1 });
  });

  it("leaves out calls that failed or never answered", () => {
    expect(record(
      row("mcp__computer__page_open", { url: "https://refused.example/" }, said("The page did not open."), false),
      { kind: "activity", turnId: "t1", tool: { name: "mcp__computer__open_url", input: toolDetailPreview({ url: "https://pending.example/" }) } },
      row("mcp__computer__click", { x: 1, y: 1 }, said("no"), false),
      row("mcp__computer__type_text", { text: "half sent" }, said("no"), false),
    )).toBeUndefined();
  });

  it("keeps only this turn's computer tools", () => {
    expect(screenRecord([
      row("mcp__computer__click", { x: 1, y: 1 }, said("done"), true, "t0"),
      row("mcp__dog__send_message", { text: "hello there" }),
      row("Bash", { command: "ls" }),
      { kind: "text", turnId: "t1" },
      row("page_read", {}, page('button "Send" [e1]')),
    ], "t1")).toBeUndefined();
  });

  it("counts the steps of a batch and names the ones it pressed", () => {
    expect(record(
      row("mcp__computer__page_read", {}, page('button "Next" [e2]', 'button "Done" [e3]')),
      row("mcp__computer__run_actions", { steps: [
        { action: "click", x: 1, y: 2 }, { action: "type", text: "quiet words" }, { action: "key", key: "Return" },
        { action: "scroll", x: 1, y: 2, direction: "down" }, { action: "wait", ms: 5 }, { action: "page_click", ref: "e2" },
        { action: "page_fill", ref: "e9", text: "more words" }, { action: "page_select", ref: "e8", option: "Large" },
      ] }, said("Done, 8 steps.")),
      row("mcp__computer__run_actions", { steps: [{ action: "page_click", ref: "e3" }] }, said("Step 1 of 1 failed"), false),
    )).toEqual({ controls: ["Next"], clicks: 3, keys: 1, typing: 2 });
  });

  it("names a control from the change its own press reported when no reading listed it", () => {
    expect(record(row("page_click", { ref: "e5" }, said('Clicked e5. Changes:\n- button "Accept all" [e5]')))).toEqual({ controls: ["Accept all"], clicks: 1 });
  });

  it("keeps the newest name, and never takes one from a removed line", () => {
    expect(record(
      row("page_read", {}, page('- button "Follow" [e5]', '- button "Mute" [e6]')),
      row("page_click", { ref: "e5" }, said('Clicked e5. Changes:\n+ button "Following" [e5]\n- | button "Stale" [e6] |')),
      row("page_click", { ref: "e5" }, said("Clicked e5.")),
      row("page_click", { ref: "e6" }, said("Clicked e6.")),
    )).toEqual({ controls: ["Follow", "Following", "Mute"], clicks: 3 });
  });

  it.each([
    ["typed text", "Search for velvet armchair"],
    ["part of typed text", "velvet armchair"],
    ["a long run of typed text", "Draft: please refund the order I"],
    ["a value from an opened address", "Results for winter coats"],
    ["a path", "/account/settings"],
    ["a path inside words", "Open /home/pat/notes"],
    ["a query", "?session=abc123"],
    ["an address with a path", "cdn.example/u/42/avatar"],
    ["a full address", "See https://a.example"],
    ["a mail address link", "mailto:pat@example.com"],
    ["an email", "Continue as pat@example.com"],
    ["a long number", "Card 4111 1111 1111 1111"],
    ["a masked value", "Use •••"],
    ["a long opaque token", "a8f3k2m9q1z7x4c6v0b5n2j8h3"],
    ["a key", "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"],
    ["a one part path inside words", "Go to /settings"],
    ["a numbered host with a path", "Open 10.0.0.1/admin/reset"],
    ["a host with a path", "Go to intranet/payroll-2026"],
    ["a script address", "javascript:"],
  ])("does not name a control after %s", (_what, name) => {
    const screen = record(
      row("type_text", { text: "velvet armchair" }),
      row("page_fill", { ref: "e9", text: "Please refund the order I placed yesterday" }, said("no"), false),
      row("open_url", { url: "https://shop.example/s?q=winter+coats" }),
      row("page_read", {}, page(`button "${name}" [e1]`)),
      row("page_click", { ref: "e1" }, said("Clicked e1.")),
    );
    expect(screen).toEqual({ sites: ["shop.example"], clicks: 1, typing: 1 });
  });

  it.each([
    ["the chat engines", "mcp__computer__", (text: string) => ({ ok: true, result: text })],
    ["the pi engine", "computer_", (text: string) => ({ content: said(text), details: {} })],
  ])("names controls from readings as %s store them", (_engine, prefix, stored) => {
    expect(record(
      row(`${prefix}page_read`, {}, stored('Page: Shop (https://shop.example/)\nbutton "Add to cart" [e1]')),
      row(`${prefix}page_click`, { ref: "e1" }, stored("Clicked e1.")),
    )).toEqual({ controls: ["Add to cart"], clicks: 1 });
  });

  it("does not name a control with a secret in it that reached the row unhidden", () => {
    const unhidden: ScreenRecordRow = { kind: "activity", turnId: "t1", tool: { name: "page_read", ok: true, output: JSON.stringify(said('button "Reveal password: hunter2hunter2" [e1]')) } };
    expect(record(unhidden, row("page_click", { ref: "e1" }))).toEqual({ clicks: 1 });
  });

  it.each([
    ["hunter2!", "Use hunter2"],
    ["meet me at Bluebird, tomorrow", "Bluebird"],
    ["Dear Bob, I quit.", "Bob"],
    ["Alexandra Johnson", "Alexandra J"],
    ["symptoms: oncology, referral", "Remove oncology"],
    ["bob", "Message Bob"],
    ["東京のホテル", "ホテル"],
    ["東京", "東京の天気"],
  ])("after typing %j, leaves a control called %j unnamed", (text, name) => {
    expect(record(
      row("type_text", { text }),
      row("page_read", {}, page(`button "${name}" [e1]`)),
      row("page_click", { ref: "e1" }),
    )).toEqual({ clicks: 1, typing: 1 });
  });

  it("still names ordinary controls that only share letters with what was typed or opened", () => {
    const names = ["Accept all", "New message", "Address book", "All"];
    expect(record(
      row("open_url", { url: "https://shop.example/?filter=all&tab=new" }),
      row("type_text", { text: "add" }),
      row("page_read", {}, page(...names.map((name, index) => `button "${name}" [e${index}]`))),
      ...names.map((_, index) => row("page_click", { ref: `e${index}` })),
    )).toEqual({ sites: ["shop.example"], controls: ["Accept all", "New message", "Address book"], clicks: 4, typing: 1 });
  });

  it("does not name a control after something typed or opened in an earlier turn", () => {
    expect(screenRecord([
      row("mcp__computer__type_text", { text: "dinner at blue lagoon friday" }, said("done"), true, "t0"),
      row("mcp__computer__open_url", { url: "https://shop.example/s?q=winter+coats" }, said("done"), true, "t0"),
      row("page_read", {}, page('link "dinner at blue lagoon friday" [e1]', 'link "Results for winter coats" [e2]', 'button "Send" [e3]')),
      row("page_click", { ref: "e1" }), row("page_click", { ref: "e2" }), row("page_click", { ref: "e3" }),
    ], "t1")).toEqual({ controls: ["Send"], clicks: 3 });
  });

  it("does not hide common buttons for a word typed in an earlier turn or held in an address", () => {
    const names = ["Send", "Report", "Account", "Add to cart"];
    expect(screenRecord([
      row("type_text", { text: "please send the report about your account" }, said("done"), true, "t0"),
      row("open_url", { url: "https://shop.example/in?next=/cart&redirect=https://shop.example/account/home" }),
      row("page_read", {}, page(...names.map((name, index) => `button "${name}" [e${index}]`))),
      ...names.map((_, index) => row("page_click", { ref: `e${index}` })),
    ], "t1")).toEqual({ sites: ["shop.example"], controls: names, clicks: 4 });
  });

  it.each([["filled", true], ["failed to fill", false]])("once a saved detail is %s, names only controls listed before that", (_what, ok) => {
    const screen = record(
      row("page_read", {}, page('button "Sign in" [e1]')),
      row("fill_secure_field", { form_id: "f1", field_id: "username", x: 1, y: 1 }, said("done"), ok),
      row("page_click", { ref: "e1" }),
      row("page_read", {}, page('button "Continue as jsmith_99" [e2]')),
      row("page_click", { ref: "e2" }),
    );
    expect(screen).toEqual({ controls: ["Sign in"], clicks: 2, ...(ok ? { secureFills: 1 } : {}) });
  });

  it("names no control when what was typed was hidden before it was stored", () => {
    expect(record(
      row("type_text", { text: "api_key=zebra-mango-lantern" }),
      row("page_read", {}, page('button "Copy zebra-mango-lantern" [e1]', 'button "Done" [e2]')),
      row("page_click", { ref: "e1" }), row("page_click", { ref: "e2" }),
    )).toEqual({ clicks: 2, typing: 1 });
  });

  it("names no control when what was typed cannot be read back", () => {
    const cut: ScreenRecordRow = { kind: "activity", turnId: "t1", tool: { name: "type_text", ok: true, input: "{\n  \"text\": \"a long\n[… preview shortened]" } };
    expect(record(cut, row("page_read", {}, page('button "Send" [e1]')), row("page_click", { ref: "e1" })))
      .toEqual({ clicks: 1, typing: 1 });
  });

  it("copies no address path, query or typed words anywhere in the record", () => {
    const screen = record(
      row("open_url", { url: "https://user:hunter2@mail.example/inbox/thread-77?token=zzz#part" }),
      row("page_open", { url: "file:///etc/passwd" }),
      row("page_read", {}, page('link "mail.example/inbox/thread-77" [e1]', 'link "#part" [e2]')),
      row("page_click", { ref: "e1" }), row("page_click", { ref: "e2" }),
      row("type_text", { text: "correct horse battery staple" }),
    );
    expect(screen).toEqual({ sites: ["mail.example"], clicks: 2, typing: 1 });
    expect(JSON.stringify(screen)).not.toMatch(/inbox|thread-77|token|zzz|part|hunter2|horse|passwd/);
  });

  it("bounds the lists and long names, and fits the stored shape", () => {
    const names = Array.from({ length: 15 }, (_, index) => `Row ${index} ${"wide ".repeat(30)}`.trim());
    const screen = record(
      ...Array.from({ length: 11 }, (_, index) => row("open_url", { url: `https://s${index}.example/` })),
      row("page_read", {}, names.map((name, index) => said(`button "${name}" [e${index}]`)[0])),
      ...names.map((_, index) => row("page_click", { ref: `e${index}` })),
    )!;
    expect(screen.sites).toHaveLength(8);
    expect(screen.moreSites).toBe(3);
    expect(screen.controls).toHaveLength(12);
    expect(screen.moreControls).toBe(3);
    expect(screen.controls!.every((name) => name.length <= 60)).toBe(true);
    expect(turnResultsSchema.parse({ screen })).toEqual({ screen });
  });

  it("is carried by the turn's results on its own and beside changed files", () => {
    const screen = { clicks: 1 };
    expect(turnResults({ screen })).toEqual({ screen });
    expect(turnResults({ screen, commands: 2 })).toEqual({ commands: 2, screen });
    expect(turnResults({ screen: undefined })).toBeUndefined();
  });
});
