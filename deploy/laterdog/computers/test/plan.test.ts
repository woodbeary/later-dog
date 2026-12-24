import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/auth";
import { MINUTE } from "../src/idle";
import { DAY } from "../src/trial";
import { ORIGIN, T0, apiRequest, body, siteverify, startTrial, trialKey, world } from "./fakes";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
  WorkerEntrypoint: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const endOf = (ms: number) => new Date(Date.parse(`${day(ms)}T00:00:00Z`) + DAY).toISOString();
const VARIATION = "H7QYVJZLBX4NCKAP6LT7HQDA";
const SHAPES = ["paid-order", "template-with-customer", "template-without-customer"] as const;
type Shape = (typeof SHAPES)[number];

interface Sub {
  id: string;
  status: string;
  customer_id: string;
  plan_variation_id: string;
  created_at: string;
  charged_through_date: string;
  canceled_date?: string;
  phases?: { order_template_id: string }[];
}

function square(shape: Shape) {
  const state = {
    links: [] as { id: string; order: string; redirect: string; deleted: boolean }[],
    orders: new Map<string, Record<string, unknown>>(),
    payments: new Map<string, Record<string, unknown>>(),
    subs: [] as Sub[],
    cancelled: [] as string[],
    page: 100,
  };
  const calls: Array<{ method: string; path: string; body: any; headers: Headers }> = [];
  const fetcher = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const call = { method: init.method ?? "GET", path: url.pathname, body: init.body ? JSON.parse(String(init.body)) : undefined, headers: new Headers(init.headers) };
    calls.push(call);
    const [, , resource, id, action] = call.path.split("/");
    if (call.path === "/v2/online-checkout/payment-links") {
      const n = state.links.length + 1;
      state.links.push({ id: `LINK${n}`, order: `ORDER${n}`, redirect: call.body.checkout_options.redirect_url, deleted: false });
      state.orders.set(`ORDER${n}`, { id: `ORDER${n}`, state: "DRAFT" });
      return Response.json({ payment_link: { id: `LINK${n}`, url: `https://square.link/u/${n}`, order_id: `ORDER${n}` } });
    }
    if (call.path.startsWith("/v2/online-checkout/payment-links/") && call.method === "DELETE") {
      const link = state.links.find((candidate) => candidate.id === call.path.split("/").at(-1));
      if (link) link.deleted = true;
      return Response.json({ id: link?.id });
    }
    if (resource === "orders" && state.orders.has(id!)) return Response.json({ order: state.orders.get(id!) });
    if (resource === "payments" && state.payments.has(id!)) return Response.json({ payment: state.payments.get(id!) });
    if (call.path === "/v2/subscriptions/search") {
      const wanted: string[] | undefined = call.body.query.filter.customer_ids;
      const all = state.subs.filter((sub) => !wanted || wanted.includes(sub.customer_id));
      const from = Number(call.body.cursor ?? 0);
      const next = from + state.page;
      return Response.json({ subscriptions: all.slice(from, next), ...(next < all.length ? { cursor: String(next) } : {}) });
    }
    if (resource === "subscriptions") {
      const sub = state.subs.find((candidate) => candidate.id === id);
      if (sub && action === "cancel") {
        state.cancelled.push(sub.id);
        sub.canceled_date = sub.charged_through_date;
      }
      if (sub) return Response.json({ subscription: sub });
    }
    return new Response("{}", { status: 404 });
  });
  vi.stubGlobal("fetch", fetcher);

  const subscribe = (order: string, options: Partial<Sub> = {}) => {
    const sub: Sub = {
      id: `SUB${state.subs.length + 1}`,
      status: "ACTIVE",
      customer_id: "CUST1",
      plan_variation_id: VARIATION,
      created_at: new Date(Date.now()).toISOString(),
      charged_through_date: day(Date.now() + 30 * DAY),
      ...(shape === "paid-order" ? {} : { phases: [{ order_template_id: order }] }),
      ...options,
    };
    state.subs.push(sub);
    return sub;
  };

  const buy = (link: number, options: { subscription?: boolean; declined?: boolean } & Partial<Sub> = {}) => {
    const { subscription = true, declined = false, ...overrides } = options;
    const order = state.links[link - 1]!.order;
    const customer = overrides.customer_id ?? "CUST1";
    if (shape === "paid-order") {
      const payment = `PAY${link}`;
      const at = new Date(Date.now()).toISOString();
      state.orders.set(order, { id: order, state: "OPEN", tenders: [{ id: payment, payment_id: payment, created_at: at, card_details: { status: declined ? "FAILED" : "CAPTURED" } }] });
      state.payments.set(payment, { id: payment, status: declined ? "FAILED" : "COMPLETED", customer_id: customer, created_at: at });
    } else if (shape === "template-with-customer" && !declined) {
      state.orders.set(order, { id: order, state: "DRAFT", customer_id: customer });
    }
    return subscription && !declined ? subscribe(order, overrides) : undefined;
  };

  return { state, calls, buy, subscribe };
}

const SQUARE_VARS = { SQUARE_LOCATION_ID: "L7GC619QNDQ55", SQUARE_PLAN_VARIATION_ID: VARIATION, PLAN_PRICE_CENTS: "1000", PLAN_HOURS: "40", PLAN_GRACE_DAYS: "3" };

async function paid(shape: Shape = "paid-order", vars: Record<string, string> = { SQUARE_ACCESS_TOKEN: "sq-test" }) {
  const w = await world({ ...SQUARE_VARS, ...vars });
  const key = trialKey("p");
  const sq = square(shape);
  return { w, key, sq };
}

type World = Awaited<ReturnType<typeof world>>;
const checkout = async (w: World, key: string) => w.fetch(apiRequest("POST", "/v1/plan/checkout", key));
const done = async (w: World, redirect: string) => w.fetch(new Request(`${ORIGIN}/plan/done?ref=${new URL(redirect).searchParams.get("ref")}`));
const trial = async (w: World, key: string) => w.fetch(apiRequest("GET", "/v1/trial", key));
const cancel = async (w: World, key: string) => w.fetch(apiRequest("DELETE", "/v1/plan", key));
const plan = async (w: World, key: string) => (await body(await w.fetch(apiRequest("GET", "/v1/plan", key)))).plan;

async function bought(w: World, key: string, sq: ReturnType<typeof square>, options: Parameters<ReturnType<typeof square>["buy"]>[1] = {}) {
  expect((await checkout(w, key)).status).toBe(201);
  const link = sq.state.links.length;
  const sub = sq.buy(link, options);
  expect((await done(w, sq.state.links[link - 1]!.redirect)).status).toBe(200);
  return sub!;
}

function withTurnstile() {
  const square = globalThis.fetch;
  const verify = siteverify();
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
    String(input).includes("turnstile") ? verify(String(input), init) : square(input, init)));
}

describe("later.dog Cloud through Square", () => {
  it("is closed until Square is set up, without calling Square", async () => {
    const { w, key, sq } = await paid("paid-order", {});
    expect((await checkout(w, key)).status).toBe(503);
    expect(await plan(w, key)).toEqual({ status: "none" });
    expect((await body(await w.fetch(new Request(`${ORIGIN}/v1/trials`)))).planOffered).toBeUndefined();
    expect(sq.calls).toEqual([]);
  });

  it.each(SHAPES)("links a %s checkout to its subscription and does not sell it twice", async (shape) => {
    const { w, key, sq } = await paid(shape);
    const started = await checkout(w, key);
    expect(started.status).toBe(201);
    expect((await body(started)).url).toBe("https://square.link/u/1");
    const create = sq.calls[0]!;
    expect(create.headers.get("authorization")).toBe("Bearer sq-test");
    expect(create.body).toMatchObject({
      quick_pay: { name: "later.dog Cloud", price_money: { amount: 1000, currency: "USD" }, location_id: "L7GC619QNDQ55" },
      checkout_options: { subscription_plan_id: VARIATION },
    });
    expect(sq.state.links[0]!.redirect).toMatch(/^https:\/\/computers\.example\/plan\/done\?ref=[a-f0-9]{32}$/);

    sq.buy(1);
    const page = await done(w, sq.state.links[0]!.redirect);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("You&#39;re on later.dog Cloud");
    const status = await body(await trial(w, key));
    expect(status.trial).toMatchObject({ state: "active", minutes: 2400, minutesLeft: 2400 });
    expect(status.planOffered).toBe(true);
    expect(status.plan).toEqual({ status: "active", periodEnd: endOf(T0 + 30 * DAY) });
    expect((await w.fetch(apiRequest("DELETE", "/v1/trial", key))).status).toBe(409);
    expect((await checkout(w, key)).status).toBe(200);
    expect(sq.state.links).toHaveLength(1);
  });

  it("waits on the checkout page until Square shows the purchase, and settles when the app polls", async () => {
    const { w, key, sq } = await paid("template-without-customer");
    expect((await checkout(w, key)).status).toBe(201);
    const redirect = sq.state.links[0]!.redirect;
    const page = await done(w, redirect);
    expect(page.status).toBe(202);
    expect(await page.text()).toContain("location.reload()");
    expect((await trial(w, key)).status).toBe(401);
    expect((await w.fetch(new Request(`${ORIGIN}/plan/done?ref=${"0".repeat(32)}`))).status).toBe(404);

    sq.buy(1);
    const settled = await trial(w, key);
    expect(settled.status).toBe(200);
    expect(await body(settled)).toMatchObject({ trial: { state: "active", minutes: 2400 }, plan: { status: "active" } });
  });

  it("settles a pending upgrade for an active trial when the app polls", async () => {
    const { w, key, sq } = await paid();
    withTurnstile();
    expect((await startTrial(w, key)).status).toBe(200);
    expect((await checkout(w, key)).status).toBe(201);
    const pending = await body(await trial(w, key));
    expect(pending.trial.minutes).toBe(30);
    expect(pending.plan).toEqual({ status: "pending" });

    sq.buy(1);
    const upgraded = await body(await trial(w, key));
    expect(upgraded.trial.minutes).toBe(2400);
    expect(upgraded.plan.status).toBe("active");
  });

  it("holds a second sale while a completed payment waits for its subscription, then links it", async () => {
    const { w, key, sq } = await paid();
    expect((await checkout(w, key)).status).toBe(201);
    sq.buy(1, { subscription: false });
    const again = await checkout(w, key);
    expect(again.status).toBe(409);
    expect((await body(again)).error.code).toBe("plan_processing");
    expect(sq.state.links).toHaveLength(1);

    sq.subscribe("ORDER1");
    const linked = await checkout(w, key);
    expect(linked.status).toBe(200);
    expect((await body(linked)).plan.status).toBe("active");
    expect(sq.state.links).toHaveLength(1);
  });

  it("sells again a day after a payment that never became a plan", async () => {
    const { w, key, sq } = await paid();
    expect((await checkout(w, key)).status).toBe(201);
    sq.buy(1, { subscription: false });
    await w.advance(25 * 60 * 60 * 1000);
    expect((await checkout(w, key)).status).toBe(201);
    expect(w.warnings.mock.calls.join("\n")).toContain("check Square for a refund");
  });

  it("does not count a declined card as paid, and closes the old link before opening another", async () => {
    const { w, key, sq } = await paid();
    expect((await checkout(w, key)).status).toBe(201);
    sq.buy(1, { declined: true });
    expect((await checkout(w, key)).status).toBe(201);
    expect(sq.state.links.map((link) => link.deleted)).toEqual([true, false]);
  });

  it("links a buyer who pays an earlier checkout after opening another", async () => {
    const { w, key, sq } = await paid("template-without-customer");
    expect((await checkout(w, key)).status).toBe(201);
    expect((await checkout(w, key)).status).toBe(201);
    sq.buy(1);
    expect((await body(await trial(w, key))).plan.status).toBe("active");
    expect((await done(w, sq.state.links[0]!.redirect)).status).toBe(200);
  });

  it.each(SHAPES)("gives two installations of one buyer their own %s subscriptions", async (shape) => {
    const { w, key, sq } = await paid(shape);
    await bought(w, key, sq);
    const other = trialKey("q");
    await bought(w, other, sq);
    expect((await cancel(w, other)).status).toBe(200);
    expect(sq.state.cancelled).toEqual(["SUB2"]);
    expect((await plan(w, key)).status).toBe("active");
  });

  it("gives each installation its own subscription when both pay before either app looks", async () => {
    const { w, key, sq } = await paid();
    const other = trialKey("q");
    expect((await checkout(w, key)).status).toBe(201);
    expect((await checkout(w, other)).status).toBe(201);
    sq.buy(1);
    await w.advance(60_000);
    sq.buy(2);
    expect((await done(w, sq.state.links[0]!.redirect)).status).toBe(200);
    expect((await done(w, sq.state.links[1]!.redirect)).status).toBe(200);
    expect((await cancel(w, other)).status).toBe(200);
    expect(sq.state.cancelled).toEqual(["SUB2"]);
  });

  it("counts a payment it cannot read as paid rather than sell twice", async () => {
    const { w, key, sq } = await paid();
    expect((await checkout(w, key)).status).toBe(201);
    sq.buy(1, { subscription: false });
    sq.state.payments.clear();
    expect((await checkout(w, key)).status).toBe(409);
    expect(sq.state.links).toHaveLength(1);
  });

  it("never hands one installation another's new plan because of its own old payment", async () => {
    const { w, key, sq } = await paid();
    await bought(w, key, sq);
    await cancel(w, key);
    await w.advance(40 * DAY);
    sq.state.subs[0]!.status = "CANCELED";
    expect((await plan(w, key)).status).toBe("ended");
    expect((await checkout(w, key)).status).toBe(201);
    const other = trialKey("q");
    expect((await checkout(w, other)).status).toBe(201);
    sq.buy(3);
    expect((await trial(w, key)).status).toBe(401);
    expect((await plan(w, key)).status).toBe("pending");
    expect((await done(w, sq.state.links[2]!.redirect)).status).toBe(200);
    expect((await plan(w, other)).status).toBe("active");
  });

  it("matches each installation to its own payment when the second one opened pays first", async () => {
    const { w, key, sq } = await paid();
    const other = trialKey("q");
    expect((await checkout(w, key)).status).toBe(201);
    expect((await checkout(w, other)).status).toBe(201);
    await w.advance(60_000);
    sq.buy(2);
    await w.advance(2 * 60_000);
    sq.buy(1);
    expect((await done(w, sq.state.links[0]!.redirect)).status).toBe(200);
    expect((await done(w, sq.state.links[1]!.redirect)).status).toBe(200);
    expect((await cancel(w, key)).status).toBe(200);
    expect(sq.state.cancelled).toEqual(["SUB2"]);
  });

  it("times the hold from the payment, not from when the link was opened", async () => {
    const { w, key, sq } = await paid();
    expect((await checkout(w, key)).status).toBe(201);
    await w.advance(25 * 60 * 60 * 1000);
    sq.buy(1, { subscription: false });
    expect((await checkout(w, key)).status).toBe(409);
    expect(sq.state.links).toHaveLength(1);
  });

  it.each(SHAPES)("holds a second %s sale once the buyer is back from Square", async (shape) => {
    const { w, key, sq } = await paid(shape);
    expect((await checkout(w, key)).status).toBe(201);
    sq.buy(1, { subscription: false });
    expect((await done(w, sq.state.links[0]!.redirect)).status).toBe(202);
    expect((await checkout(w, key)).status).toBe(409);
    expect(sq.state.links).toHaveLength(1);
  });

  it("keeps a paused plan's computer when it resumes within the grace days", async () => {
    const { w, key, sq } = await paid();
    const sub = await bought(w, key, sq);
    await w.advance(31 * DAY);
    sub.status = "DEACTIVATED";
    expect((await body(await trial(w, key))).plan.status).toBe("active");
    await w.advance(7 * 60 * 60 * 1000);
    expect((await plan(w, key)).status).toBe("active");
    sub.status = "ACTIVE";
    sub.charged_through_date = day(T0 + 61 * DAY);
    await w.advance(5 * DAY);
    expect((await body(await trial(w, key))).plan.status).toBe("active");
  });

  it("does not sell an ended plan again while its old subscription is live", async () => {
    const { w, key, sq } = await paid();
    const sub = await bought(w, key, sq);
    await w.advance(31 * DAY);
    sub.status = "PAUSED";
    await w.advance(5 * DAY);
    expect((await plan(w, key)).status).toBe("ended");
    sub.status = "ACTIVE";
    sub.charged_through_date = day(T0 + 91 * DAY);
    const again = await checkout(w, key);
    expect(again.status).toBe(200);
    expect((await body(again)).plan.status).toBe("active");
    expect(sq.state.links).toHaveLength(1);
  });

  it("does not call an old, linked payment unresolved when buying again", async () => {
    const { w, key, sq } = await paid();
    await bought(w, key, sq);
    await cancel(w, key);
    await w.advance(40 * DAY);
    sq.state.subs[0]!.status = "CANCELED";
    expect((await plan(w, key)).status).toBe("ended");
    expect((await checkout(w, key)).status).toBe(201);
    expect((await checkout(w, key)).status).toBe(201);
    expect(w.warnings.mock.calls.join("\n")).not.toContain("check Square for a refund");
  });

  it("still sells when Square no longer has an earlier checkout's order", async () => {
    const { w, key, sq } = await paid();
    expect((await checkout(w, key)).status).toBe(201);
    sq.state.orders.delete("ORDER1");
    expect((await checkout(w, key)).status).toBe(201);
  });

  it("keeps used hours when a plan's date is first read as ending a day later", async () => {
    const { w, key, sq } = await paid();
    await bought(w, key, sq);
    const registry = w.trials.named("trials");
    const [row] = (await registry.claimedByOthers("none")).subscriptionIds;
    const stored = (await registry.planFor(await sha256Hex(key)))!;
    await registry.applyPlan({ keySha256: stored.key_sha256, customerId: "CUST1", subscriptionId: row!, status: "active", periodEnd: stored.period_end! - DAY, limitMs: 40 * 60 * MINUTE, graceMs: 3 * DAY });
    await registry.charge((await registry.find(stored.key_sha256))!.id, 10 * MINUTE);
    await registry.applyPlan({ keySha256: stored.key_sha256, customerId: "CUST1", subscriptionId: row!, status: "active", periodEnd: stored.period_end!, limitMs: 40 * 60 * MINUTE, graceMs: 3 * DAY });
    expect((await body(await trial(w, key))).trial.minutesLeft).toBe(2390);
  });

  it("never takes a subscription that names another installation's checkout", async () => {
    const { w, key, sq } = await paid("template-with-customer");
    const other = trialKey("q");
    expect((await checkout(w, key)).status).toBe(201);
    expect((await checkout(w, other)).status).toBe(201);
    sq.buy(1);
    sq.buy(2, { subscription: false });
    expect((await done(w, sq.state.links[1]!.redirect)).status).toBe(202);
    expect((await done(w, sq.state.links[0]!.redirect)).status).toBe(200);
  });

  it("carries a plan Square has not re-dated a day at a time, so it ends soon after Square stops it", async () => {
    const { w, key, sq } = await paid();
    const sub = await bought(w, key, sq);
    await w.advance(32 * DAY);
    expect((await plan(w, key)).status).toBe("active");
    sub.status = "DEACTIVATED";
    await w.advance(5 * DAY);
    expect((await plan(w, key)).status).toBe("ended");
  });

  it("starts the next month's hours when Square shows the new date, not when the old one passes", async () => {
    const { w, key, sq } = await paid();
    const sub = await bought(w, key, sq);
    const registry = w.trials.named("trials");
    await registry.charge((await registry.find(await sha256Hex(key)))!.id, 10 * MINUTE);
    await w.advance(31 * DAY + 60 * 60 * 1000);
    expect((await plan(w, key)).status).toBe("active");
    expect((await body(await trial(w, key))).trial.minutesLeft).toBe(2390);
    sub.charged_through_date = day(T0 + 61 * DAY);
    await w.advance(7 * 60 * 60 * 1000);
    expect((await plan(w, key)).status).toBe("active");
    expect((await body(await trial(w, key))).trial.minutesLeft).toBe(2400);
  });

  it("does not let a payment that never became a plan take a later purchase", async () => {
    const { w, key, sq } = await paid();
    const other = trialKey("q");
    expect((await checkout(w, key)).status).toBe(201);
    sq.buy(1, { subscription: false });
    await w.advance(3 * DAY);
    expect((await checkout(w, other)).status).toBe(201);
    sq.buy(2);
    expect((await plan(w, key)).status).toBe("pending");
    expect((await done(w, sq.state.links[1]!.redirect)).status).toBe(200);
  });

  it("releases a trial computer a month after a payment that never linked", async () => {
    const { w, key, sq } = await paid();
    withTurnstile();
    expect((await startTrial(w, key)).status).toBe(200);
    expect((await checkout(w, key)).status).toBe(201);
    sq.buy(1, { subscription: false });
    await w.advance(40 * DAY);
    expect((await trial(w, key)).status).toBe(401);
  });

  it("never links a subscription the buyer already had before this checkout", async () => {
    const { w, key, sq } = await paid();
    sq.subscribe("ORDER0", { created_at: new Date(T0 - 10 * DAY).toISOString() });
    expect((await checkout(w, key)).status).toBe(201);
    sq.buy(1, { subscription: false });
    expect((await done(w, sq.state.links[0]!.redirect)).status).toBe(202);
  });

  it("follows every page of Square's subscription search", async () => {
    const { w, key, sq } = await paid("template-without-customer");
    sq.state.page = 1;
    sq.subscribe("ORDER8", { customer_id: "CUST8" });
    sq.subscribe("ORDER9", { customer_id: "CUST9" });
    await bought(w, key, sq);
    expect((await plan(w, key)).status).toBe("active");
  });

  it("keeps a paid computer through renewals, and ends it only after a cancelled plan runs out", async () => {
    const { w, key, sq } = await paid();
    const sub = await bought(w, key, sq);
    sub.charged_through_date = day(T0 + 61 * DAY);
    await w.advance(34 * DAY);
    expect((await plan(w, key)).status).toBe("active");

    expect((await body(await cancel(w, key))).plan.status).toBe("canceled");
    expect(sq.state.cancelled).toEqual([sub.id]);
    await w.advance(7 * 60 * 60 * 1000);
    expect((await plan(w, key)).status).toBe("canceled");
    expect((await checkout(w, key)).status).toBe(200);
    expect((await trial(w, key)).status).toBe(200);
    await w.advance(40 * DAY);
    expect((await trial(w, key)).status).toBe(401);
  });

  it("keeps the computer through the last paid day when cancelled right after a renewal", async () => {
    const { w, key, sq } = await paid();
    const sub = await bought(w, key, sq);
    await w.advance(31 * DAY);
    sub.charged_through_date = day(T0 + 61 * DAY);
    expect((await body(await cancel(w, key))).plan).toEqual({ status: "canceled", periodEnd: endOf(T0 + 61 * DAY) });
    await w.advance(Date.parse(`${day(T0 + 61 * DAY)}T23:00:00Z`) - w.clock.now);
    expect((await body(await trial(w, key))).plan.status).toBe("canceled");
    await w.advance(2 * DAY);
    expect((await trial(w, key)).status).toBe(200);
    await w.advance(3 * DAY);
    expect((await trial(w, key)).status).toBe(401);
  });

  it("moves a subscriber into the new month when the app polls after the old one ends", async () => {
    const { w, key, sq } = await paid();
    const sub = await bought(w, key, sq);
    await w.advance(31 * DAY);
    sub.charged_through_date = day(T0 + 61 * DAY);
    expect((await body(await trial(w, key))).plan).toEqual({ status: "active", periodEnd: endOf(T0 + 61 * DAY) });
  });

  it("links a plan bought again after a cancelled one ended to its new subscription", async () => {
    const { w, key, sq } = await paid();
    await bought(w, key, sq);
    await cancel(w, key);
    await w.advance(40 * DAY);
    sq.state.subs[0]!.status = "CANCELED";
    expect((await plan(w, key)).status).toBe("ended");

    const second = await bought(w, key, sq);
    expect(await plan(w, key)).toEqual({ status: "active", periodEnd: endOf(w.clock.now + 30 * DAY) });
    await cancel(w, key);
    expect(sq.state.cancelled.at(-1)).toBe(second.id);
  });

  it("keeps a trial's computer while its paid order is not linked yet", async () => {
    const { w, key, sq } = await paid();
    withTurnstile();
    expect((await startTrial(w, key)).status).toBe(200);
    expect((await checkout(w, key)).status).toBe(201);
    sq.buy(1, { subscription: false });
    await w.advance(9 * DAY);
    expect((await body(await trial(w, key))).plan).toEqual({ status: "pending" });
    sq.subscribe("ORDER1", { created_at: new Date(T0).toISOString() });
    expect((await body(await trial(w, key))).plan.status).toBe("active");
  });
});
