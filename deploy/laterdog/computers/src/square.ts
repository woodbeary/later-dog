export interface SquareEnv {
  SQUARE_ACCESS_TOKEN?: string;
  SQUARE_ENVIRONMENT?: string;
  SQUARE_API_VERSION?: string;
  SQUARE_LOCATION_ID?: string;
  SQUARE_PLAN_VARIATION_ID?: string;
  PLAN_PRICE_CENTS?: string;
}

export interface PaymentLink { id: string; url: string; orderId: string }
export interface SquareSubscription { id: string; status: string; chargedThroughDate?: string; canceledDate?: string; planVariationId?: string; customerId?: string; createdAt?: string; orderTemplateIds?: string[] }
export interface Checkout { orderId: string; linkId: string; createdAt: number; returnedAt: number | null }
export interface Purchase { sub: SquareSubscription | null; paidAt: number | null }
export interface Claimed { subscriptionIds: readonly string[]; orderIds: readonly string[] }

export const squareConfigured = (env: SquareEnv) => Boolean(env.SQUARE_ACCESS_TOKEN?.trim() && env.SQUARE_LOCATION_ID?.trim() && env.SQUARE_PLAN_VARIATION_ID?.trim());

const base = (env: SquareEnv) => (env.SQUARE_ENVIRONMENT === "sandbox" ? "https://connect.squareupsandbox.com" : "https://connect.squareup.com");

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

export class SquareError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function square(env: SquareEnv, method: string, path: string, body?: unknown, fetcher: typeof fetch = fetch): Promise<Record<string, unknown>> {
  const response = await fetcher(`${base(env)}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${env.SQUARE_ACCESS_TOKEN?.trim() ?? ""}`,
      "square-version": env.SQUARE_API_VERSION?.trim() || "2026-05-20",
      "content-type": "application/json",
      accept: "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000),
  });
  const json = (await response.json().catch(() => null)) as unknown;
  if (!response.ok || !isRecord(json)) {
    const detail = isRecord(json) && Array.isArray(json.errors) ? JSON.stringify(json.errors).slice(0, 300) : String(response.status);
    throw new SquareError(`Square ${method} ${path.split("?")[0]} failed: ${detail}`, response.status);
  }
  return json;
}

export async function createPlanLink(env: SquareEnv, input: { idempotencyKey: string; redirectUrl: string }, fetcher?: typeof fetch): Promise<PaymentLink> {
  const json = await square(env, "POST", "/v2/online-checkout/payment-links", {
    idempotency_key: input.idempotencyKey,
    quick_pay: {
      name: "later.dog Cloud",
      price_money: { amount: Number(env.PLAN_PRICE_CENTS ?? "1000"), currency: "USD" },
      location_id: env.SQUARE_LOCATION_ID?.trim(),
    },
    checkout_options: { subscription_plan_id: env.SQUARE_PLAN_VARIATION_ID?.trim(), redirect_url: input.redirectUrl },
  }, fetcher);
  const link = json.payment_link;
  if (!isRecord(link) || typeof link.id !== "string" || typeof link.url !== "string" || typeof link.order_id !== "string") {
    throw new Error("Square did not return a payment link");
  }
  return { id: link.id, url: link.url, orderId: link.order_id };
}

const DAY_MS = 24 * 60 * 60 * 1000;
const textOf = (value: unknown): string | null => (typeof value === "string" && value ? value : null);
const records = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter(isRecord) : []);

const timeOf = (value: unknown): number | null => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null);

export async function checkoutOrder(env: SquareEnv, orderId: string, fetcher?: typeof fetch): Promise<{ customerIds: string[]; paid: boolean; paidAt: number | null }> {
  const json = await square(env, "GET", `/v2/orders/${encodeURIComponent(orderId)}`, undefined, fetcher).catch((error: unknown): Record<string, unknown> => {
    if (error instanceof SquareError && error.status === 404) return {};
    throw error;
  });
  const order = isRecord(json.order) ? json.order : {};
  const tenders = records(order.tenders)
    .filter((tender) => !["FAILED", "VOIDED"].includes(isRecord(tender.card_details) ? String(tender.card_details.status) : ""))
    .slice(0, 3);
  const customers: unknown[] = [order.customer_id, ...tenders.map((tender) => tender.customer_id)];
  let paid = false;
  let paidAt: number | null = null;
  for (const tender of tenders) {
    const paymentId = textOf(tender.payment_id) ?? textOf(tender.id);
    if (!paymentId) continue;
    const answer = await square(env, "GET", `/v2/payments/${encodeURIComponent(paymentId)}`, undefined, fetcher).catch(() => null);
    const payment = isRecord(answer?.payment) ? answer.payment : null;
    customers.push(payment?.customer_id);
    if (["FAILED", "CANCELED"].includes(String(payment?.status))) continue;
    paid = true;
    paidAt ??= timeOf(payment?.created_at) ?? timeOf(tender.created_at);
  }
  return { customerIds: [...new Set(customers.map(textOf).filter((id): id is string => id !== null))], paid, paidAt };
}

const subscriptionOf = (raw: unknown): SquareSubscription | null => {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.status !== "string") return null;
  const orderTemplateIds = [raw.order_template_id, ...records(raw.phases).map((phase) => phase.order_template_id)]
    .map(textOf).filter((id): id is string => id !== null);
  return {
    id: raw.id,
    status: raw.status,
    ...(typeof raw.charged_through_date === "string" ? { chargedThroughDate: raw.charged_through_date } : {}),
    ...(typeof raw.canceled_date === "string" ? { canceledDate: raw.canceled_date } : {}),
    ...(typeof raw.plan_variation_id === "string" ? { planVariationId: raw.plan_variation_id } : {}),
    ...(typeof raw.customer_id === "string" ? { customerId: raw.customer_id } : {}),
    ...(typeof raw.created_at === "string" ? { createdAt: raw.created_at } : {}),
    ...(orderTemplateIds.length ? { orderTemplateIds } : {}),
  };
};

export async function searchSubscriptions(env: SquareEnv, customerIds: string[], fetcher?: typeof fetch): Promise<SquareSubscription[]> {
  const found: SquareSubscription[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 20; page++) {
    const json: Record<string, unknown> = await square(env, "POST", "/v2/subscriptions/search", {
      ...(cursor ? { cursor } : {}),
      query: { filter: { location_ids: [env.SQUARE_LOCATION_ID?.trim()], ...(customerIds.length ? { customer_ids: customerIds } : {}) } },
    }, fetcher);
    for (const raw of records(json.subscriptions)) {
      const sub = subscriptionOf(raw);
      if (sub) found.push(sub);
    }
    cursor = textOf(json.cursor);
    if (!cursor) break;
  }
  if (cursor) console.warn("laterdog computers: Square has more subscriptions than the search reads");
  return found;
}

const createdMs = (sub: SquareSubscription) => Date.parse(sub.createdAt ?? "") || 0;

const preferred = (subs: SquareSubscription[]): SquareSubscription | null => {
  const live = subs.filter((sub) => !sub.canceledDate);
  return live.find((sub) => sub.status === "ACTIVE") ?? live.find((sub) => sub.status === "PENDING") ?? subs.find((sub) => sub.status === "ACTIVE") ?? subs[0] ?? null;
};

export async function findPurchase(env: SquareEnv, checkouts: Checkout[], claimed: Claimed, now: number, fetcher?: typeof fetch): Promise<Purchase> {
  const searches = new Map<string, SquareSubscription[]>();
  const claimedSubscriptions = new Set(claimed.subscriptionIds);
  const claimedOrders = new Set(claimed.orderIds);
  let paidAt: number | null = null;
  let ended: SquareSubscription | null = null;
  for (const [index, checkout] of checkouts.slice(0, 5).entries()) {
    const order = await checkoutOrder(env, checkout.orderId, fetcher);
    const paidHere = order.paid ? (order.paidAt ?? checkout.createdAt) : checkout.returnedAt;
    const boughtAt = paidHere ?? checkout.createdAt;
    const scope = order.customerIds.join(",");
    const subs = searches.get(scope) ?? await searchSubscriptions(env, order.customerIds, fetcher);
    searches.set(scope, subs);
    const free = subs.filter((sub) => !claimedSubscriptions.has(sub.id) && !sub.orderTemplateIds?.some((id) => claimedOrders.has(id)));
    const fromThisCheckout = free.filter((candidate) => candidate.orderTemplateIds?.includes(checkout.orderId)).sort((a, b) => createdMs(b) - createdMs(a));
    const sameBuyerThen = free.filter((candidate) => candidate.planVariationId === env.SQUARE_PLAN_VARIATION_ID?.trim()
      && order.customerIds.includes(candidate.customerId ?? "")
      && createdMs(candidate) >= boughtAt - 5 * 60 * 1000 && createdMs(candidate) <= boughtAt + DAY_MS)
      .sort((a, b) => Math.abs(createdMs(a) - boughtAt) - Math.abs(createdMs(b) - boughtAt));
    const sub = preferred(fromThisCheckout) ?? preferred(sameBuyerThen);
    if (!sub) {
      paidAt ??= paidHere;
      continue;
    }
    if (paidThrough(sub, now) !== null) return { sub, paidAt: paidHere };
    if (index === 0) ended = sub;
  }
  return { sub: ended, paidAt };
}

export async function subscription(env: SquareEnv, id: string, fetcher?: typeof fetch): Promise<SquareSubscription | null> {
  const json = await square(env, "GET", `/v2/subscriptions/${encodeURIComponent(id)}`, undefined, fetcher);
  return subscriptionOf(json.subscription);
}

export async function deletePlanLink(env: SquareEnv, linkId: string, fetcher?: typeof fetch): Promise<void> {
  await square(env, "DELETE", `/v2/online-checkout/payment-links/${encodeURIComponent(linkId)}`, undefined, fetcher);
}

export const planStatus = (sub: SquareSubscription): "active" | "canceled" => (sub.status === "CANCELED" || sub.canceledDate ? "canceled" : "active");

export async function cancelSubscription(env: SquareEnv, id: string, fetcher?: typeof fetch): Promise<SquareSubscription | null> {
  const json = await square(env, "POST", `/v2/subscriptions/${encodeURIComponent(id)}/cancel`, {}, fetcher);
  return subscriptionOf(json.subscription);
}

export function datedEnd(sub: SquareSubscription): number {
  const ends = [sub.chargedThroughDate, sub.canceledDate].map((date) => (date ? Date.parse(`${date}T00:00:00Z`) + DAY_MS : NaN)).filter(Number.isFinite);
  return ends.length ? Math.max(...ends) : NaN;
}

export function paidThrough(sub: SquareSubscription, now: number): number | null {
  if (sub.status !== "ACTIVE" && sub.status !== "PENDING" && sub.status !== "CANCELED") return null;
  const until = datedEnd(sub);
  if (until > now) return until;
  if (planStatus(sub) !== "active") return null;
  return now + (Number.isNaN(until) ? 31 : 1) * DAY_MS;
}
