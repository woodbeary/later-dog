import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PAGE_READ_MAX_CHARS } from "../../server/laterdog/page-agent.ts";
import { BENCH_TASKS, endsRight, parseTasks, replyPasses, structureHolds, TASK_NAMES, type TaskName } from "./bench-tasks.ts";
import { FIXTURE_ACCOUNT, FIXTURE_ANSWERS, startFixtureSite } from "./fixture-site.ts";
import { cuts, finish, median, parseModes, refFor, reserveRef, type ComputerMode } from "./measure.ts";

let site: Awaited<ReturnType<typeof startFixtureSite>>;
beforeAll(async () => { site = await startFixtureSite(); });
afterAll(async () => { await site.close(); });

const get = (path: string, init?: RequestInit) => fetch(`${site.origin}${path}`, { redirect: "manual", ...init });
const form = (fields: Record<string, string>) => ({ method: "POST", body: new URLSearchParams(fields), headers: { "content-type": "application/x-www-form-urlencoded" } });

describe("the browser-steps fixture site", () => {
  it("lists the kettle's price and links the shipping policy that holds the threshold", async () => {
    const shop = await (await get("/shop")).text();
    expect(shop).toContain(`<strong>Blue Kettle</strong> · ${FIXTURE_ANSWERS.find.price}`);
    expect(shop).toContain('<a href="/shipping">Shipping policy</a>');
    expect(await (await get("/shipping")).text()).toContain(`free on orders over ${FIXTURE_ANSWERS.find.threshold}`);
  });

  it("gives the reference only when all five fields are sent", async () => {
    const full = { name: "Ada", email: "a@example.test", phone: "1", topic: "billing", message: "hi" };
    expect(await (await get("/contact", form(full))).text()).toContain(FIXTURE_ANSWERS.form.reference);
    expect(await (await get("/contact", form({ ...full, phone: "" }))).text()).not.toContain(FIXTURE_ANSWERS.form.reference);
  });

  it("sends a visitor without a session to sign in, and shows the table after it", async () => {
    const wall = await get("/orders");
    expect([wall.status, wall.headers.get("location")]).toEqual([303, "/login"]);
    expect((await get("/login", form({ username: FIXTURE_ACCOUNT.username, password: "wrong" }))).status).toBe(200);
    const signedIn = await get("/login", form({ ...FIXTURE_ACCOUNT }));
    expect(signedIn.status).toBe(303);
    const cookie = signedIn.headers.get("set-cookie")!.split(";")[0]!;
    const orders = await (await get("/orders", { headers: { cookie } })).text();
    expect(orders).toContain(`<td>#${FIXTURE_ANSWERS.table.order}</td>`);
    expect(orders).toContain(`<td>${FIXTURE_ANSWERS.table.total}</td><td>${FIXTURE_ANSWERS.table.status}</td>`);
  });
});

describe("refFor", () => {
  it("finds an element's ref by role and name, with or without other attributes", () => {
    const snapshot = '- textbox "Full name" [required, ref=e16]\n- link "Shipping policy" [ref=e21]\n- heading "Contact us" [level=1, ref=e1]';
    expect(refFor(snapshot, "textbox", "Full name")).toBe("@e16");
    expect(refFor(snapshot, "link", "Shipping policy")).toBe("@e21");
    expect(() => refFor(snapshot, "button", "Send")).toThrow(/no button "Send"/);
  });
});

describe("the harder fixture pages", () => {
  const read = async (path: string) => (await get(path)).text();

  const words = (html: string) => html.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/g, "").replace(/<[^>]+>/g, "");

  it("holds the guide's warranty more than two readings of words down the page", async () => {
    const shown = words(await read("/guide"));
    expect(shown.indexOf(`element is covered for ${FIXTURE_ANSWERS.guide.warranty}`)).toBeGreaterThan(2 * PAGE_READ_MAX_CHARS);
  });

  it("keeps the gift card code out of the page until the dialog is answered", async () => {
    const card = await read("/gift-card");
    expect(card).toContain("confirm(");
    expect(card).not.toContain(FIXTURE_ANSWERS.dialog.code);
  });

  it("draws its own closed drop-down and keeps the fee out of what shows", async () => {
    const delivery = await read("/delivery");
    expect(delivery).toContain('<ul id="regions" role="listbox" aria-label="Region" hidden>');
    expect(delivery).toContain(`${FIXTURE_ANSWERS.menu.region}</li>`);
    expect(words(delivery)).toContain("Choose region");
    expect(words(delivery)).not.toContain(FIXTURE_ANSWERS.menu.fee);
  });

  it("gives the pickup code only for the wanted piece", async () => {
    const list = await read("/catalogue");
    const item = new RegExp(`<span>${FIXTURE_ANSWERS.reserve.item}</span>[^\\n]*?value="(\\d+)"`).exec(list)?.[1];
    expect(item).toBe("51");
    expect(await (await get("/reserve", form({ item: item! }))).text()).toContain(FIXTURE_ANSWERS.reserve.code);
    expect(await (await get("/reserve", form({ item: "50" }))).text()).not.toContain(FIXTURE_ANSWERS.reserve.code);
  });

  it("splits the kettle stock over two store pages", async () => {
    const { north, south, total } = FIXTURE_ANSWERS.stores;
    expect(await read("/stores/north")).toContain(`<td>Blue Kettle</td><td>${north}</td>`);
    expect(await read("/stores/south")).toContain(`<td>Blue Kettle</td><td>${south}</td>`);
    expect(north + south).toBe(total);
  });
});

describe("the bench task list", () => {
  const origin = "http://127.0.0.1:1";

  it("has each task once, with a prompt on the fixture site and a check for reply, structure and end", () => {
    expect(TASK_NAMES).toEqual(["find", "form", "table", "guide", "dialog", "menu", "reserve", "stores"]);
    for (const task of BENCH_TASKS) {
      expect(task.prompt(origin)).toContain(origin);
      expect(task.answer.length).toBeGreaterThan(0);
      expect(task.structure.length).toBeGreaterThan(0);
      expect(task.end.shows.length).toBeGreaterThan(0);
    }
  });

  it("passes a reply only when it holds every value as a whole figure", () => {
    expect(replyPasses("stores", "Together they have 43 kettles.")).toBe(true);
    expect(replyPasses("stores", "17 + 26 = 430")).toBe(false);
    expect(replyPasses("find", "$34.50, free over $600")).toBe(false);
    expect(replyPasses("guide", "It is covered for 127 months.")).toBe(false);
  });

  it("takes a figure said without its unit, and refuses a longer one", () => {
    expect(replyPasses("guide", "27.")).toBe(true);
    expect(replyPasses("guide", "The element is covered for 27 months.")).toBe(true);
    expect(replyPasses("guide", "27.5 months")).toBe(false);
    expect(replyPasses("find", "$34.50; free over $60.00")).toBe(true);
    expect(replyPasses("find", "$34.50; free over $60.50")).toBe(false);
  });

  it("reads the tasks --tasks names, spaced or not, and refuses another", () => {
    expect(parseTasks(undefined)).toEqual(TASK_NAMES);
    expect(parseTasks("all")).toEqual(TASK_NAMES);
    expect(parseTasks("form, find")).toEqual(["find", "form"]);
    expect(() => parseTasks("find,forms")).toThrow(/--tasks takes .*not "forms"/);
    expect(() => parseTasks("")).toThrow(/--tasks takes/);
  });

  it("needs both the right page and what it shows at the end", () => {
    expect(endsRight("reserve", { path: "/reserve", text: "Reserved: Walnut Stool. Your pickup code is WS-5518." })).toBe(true);
    expect(endsRight("reserve", { path: "/catalogue", text: "Walnut Stool WS-5518" })).toBe(false);
    expect(endsRight("reserve", { path: "/reserve", text: "Reserved: Oak Shelf." })).toBe(false);
  });

  it("needs the returned structure to hold the answer", () => {
    expect(structureHolds("table", "| #1042 | 2026-10-15 | 3 items | $218.40 | Shipped |")).toBe(true);
    expect(structureHolds("table", "| #1042 | $40.00 | Delivered |\n| #1043 | $218.40 | Shipped |")).toBe(false);
    expect(structureHolds("stores", "Page: North store stock\n| Blue Kettle | 17 |")).toBe(false);
  });
});

describe("the measure script's sums", () => {
  const runOf = (task: TaskName, mode: ComputerMode, tokens: number, correct = true) => ({ ...finish(task, mode, [{ turn: 1, tool: "screenshot", argBytes: 2, textBytes: 0, imageBytes: 0, imageTokens: 0, tokens, seconds: 1 }], "", correct), repeat: 1 });

  it("gives a times-fewer verdict from the median of each task and path", () => {
    const [cut] = cuts([runOf("find", "screen capped", 3000), runOf("find", "page", 500), runOf("form", "screen capped", 800), runOf("form", "page", 400)]);
    expect(cut!.tasks.map((row) => [row.task, row.added])).toEqual([["find", 6], ["form", 2]]);
    expect(cut!.added).toBeCloseTo(3800 / 900);
    expect([cut!.tasksMet, cut!.met]).toEqual([1, false]);
  });

  it("gives no verdict for a task with a failed run", () => {
    const [cut] = cuts([runOf("find", "screen capped", 3000), runOf("find", "page", 500), runOf("find", "page", 10, false)]);
    expect([cut!.tasks[0]!.added, cut!.added, cut!.met]).toEqual([null, null, false]);
  });

  it("reads the modes --only names and refuses another", () => {
    expect(parseModes("screen")).toEqual(["screen"]);
    expect(parseModes("page,page+run,screen-capped,screen-capped+run")).toEqual(["page", "page + run", "screen capped", "screen capped + run"]);
    expect(() => parseModes("pages")).toThrow(/--only takes/);
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
  });

  it("finds the button that follows the wanted piece in a reading", () => {
    expect(reserveRef('- Oak Stool button "Reserve" [e4]\n- Walnut Stool button "Reserve" [e5]')).toBe("e5");
    expect(() => reserveRef("- Walnut Stool")).toThrow(/no Reserve button/);
  });
});
