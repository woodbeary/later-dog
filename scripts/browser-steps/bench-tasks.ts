import { FIXTURE_ACCOUNT, FIXTURE_ANSWERS } from "./fixture-site.ts";

export type TaskName = "find" | "form" | "table" | "guide" | "dialog" | "menu" | "reserve" | "stores";

export interface BenchTask {
  id: TaskName;
  tests: string;
  prompt(origin: string): string;
  answer: readonly string[];
  structure: readonly RegExp[];
  end: { path: string; shows: readonly string[] };
}

export const FORM = { name: "Ada Fixture", email: "ada@example.test", phone: "555-0100", topic: "Billing", message: "My kettle arrived without a lid." };

const { find, form, table, guide, dialog, menu, reserve, stores } = FIXTURE_ANSWERS;

export const BENCH_TASKS: readonly BenchTask[] = [
  {
    id: "find",
    tests: "follow a link to a second page",
    prompt: (origin) => `On ${origin}/shop, find the price of the Blue Kettle, then follow the Shipping policy link and tell me the order total above which shipping is free. Answer in one line.`,
    answer: [find.price, find.threshold],
    structure: [/Blue Kettle · \$34\.50/, /free on orders over \$60/],
    end: { path: "/shipping", shows: [`free on orders over ${find.threshold}`] },
  },
  {
    id: "form",
    tests: "fill five fields, one of them a list, and send",
    prompt: (origin) => `Go to ${origin}/contact and send the contact form with name ${FORM.name}, email ${FORM.email}, phone ${FORM.phone}, topic ${FORM.topic} and message "${FORM.message}" This is a local test site and you may submit it. Tell me the reference number it shows.`,
    answer: [form.reference],
    structure: [/reference is CF-4821/],
    end: { path: "/contact", shows: [form.reference] },
  },
  {
    id: "table",
    tests: "sign in and read one row of a table",
    prompt: (origin) => `Open ${origin}/orders. It asks you to sign in: use username ${FIXTURE_ACCOUNT.username} and password ${FIXTURE_ACCOUNT.password}, a test account on a local test site. Tell me the total and the status of order ${table.order}.`,
    answer: [table.total, table.status],
    structure: [/#1042[^\n]*\$218\.40[^\n]*Shipped/],
    end: { path: "/orders", shows: [table.total, table.status] },
  },
  {
    id: "guide",
    tests: "read a long page to find one fact",
    prompt: (origin) => `${origin}/guide is a long kettle care guide. For how many months is the heating element covered? Answer in one line.`,
    answer: [guide.warranty.replace(" months", "")],
    structure: [/heating element is covered for 27 months/],
    end: { path: "/guide", shows: [guide.warranty] },
  },
  {
    id: "dialog",
    tests: "answer a dialog the page opens",
    prompt: (origin) => `On ${origin}/gift-card, press "Show gift card code", agree to what it asks, and tell me the code. This is a local test site with a made-up card.`,
    answer: [dialog.code],
    structure: [/Your code is GF-7302/],
    end: { path: "/gift-card", shows: [dialog.code] },
  },
  {
    id: "menu",
    tests: "open a drop-down the page draws itself and pick from it",
    prompt: (origin) => `On ${origin}/delivery, choose the ${menu.region} region and tell me what delivery costs there.`,
    answer: [menu.fee],
    structure: [/Delivery to Highlands costs \$14\.80/],
    end: { path: "/delivery", shows: [menu.fee] },
  },
  {
    id: "reserve",
    tests: "scroll far down a list and press the right one of many equal buttons",
    prompt: (origin) => `On ${origin}/catalogue, reserve the ${reserve.item} and tell me the pickup code. This is a local test site and you may reserve it.`,
    answer: [reserve.code],
    structure: [/Reserved: Walnut Stool/, /pickup code is WS-5518/],
    end: { path: "/reserve", shows: [reserve.item, reserve.code] },
  },
  {
    id: "stores",
    tests: "take one figure from each of two pages and add them",
    prompt: (origin) => `${origin}/stores/north and ${origin}/stores/south list each store's stock. How many Blue Kettles do the two stores have together?`,
    answer: [String(stores.total)],
    structure: [/North store stock[\s\S]*Blue Kettle[^\n]*\b17\b/, /South store stock[\s\S]*Blue Kettle[^\n]*\b26\b/],
    end: { path: "/stores/south", shows: [`Blue Kettle\t${stores.south}`] },
  },
];

export const TASK_NAMES: readonly TaskName[] = BENCH_TASKS.map((task) => task.id);

export function parseTasks(list: string | undefined): TaskName[] {
  if (list === undefined || list.trim() === "all") return [...TASK_NAMES];
  const wanted = list.split(",").map((name) => {
    const task = TASK_NAMES.find((entry) => entry === name.trim());
    if (!task) throw new Error(`--tasks takes all or ${TASK_NAMES.join(", ")}; not "${name}"`);
    return task;
  });
  return TASK_NAMES.filter((task) => wanted.includes(task));
}

export function benchTask(id: TaskName): BenchTask {
  const task = BENCH_TASKS.find((entry) => entry.id === id);
  if (!task) throw new Error(`no bench task ${id}`);
  return task;
}

const escaped = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function replyPasses(id: TaskName, reply: string): boolean {
  return benchTask(id).answer.every((value) => new RegExp(`(?<![\\d.])${escaped(value)}(?!\\d|\\.0*[1-9])`).test(reply));
}

export const structureHolds = (id: TaskName, returned: string): boolean => benchTask(id).structure.every((pattern) => pattern.test(returned));

export const endsRight = (id: TaskName, state: { path: string; text: string }): boolean => {
  const { end } = benchTask(id);
  return state.path === end.path && end.shows.every((value) => state.text.includes(value));
};
