import {
  closeAroundFrontScript, closeTabsScript, forgetTabs, forgetUsers, listTabsScript, loadTabLedger, MAX_TABS_PER_COMPUTER, noteBrowserDown, parseTargets, recordTabs, saveTabLedger,
  tabsAfterTurn, tabsLeftBehind, tabsOverCap, tabsToClose, tabToReuse, TURN_TIDY_TOOLS, type Opened, type Owner, type RecordOptions, type TabChoice, type TabCloseReason, type TabLedger, type Target,
} from "./cloud-tabs.ts";
import { readUpkeepReport, UPKEEP_REPORT } from "./computer-upkeep.ts";
import type { ThreadState } from "./process-reaper.ts";

export interface KeeperExec { ok: boolean; stdout: string }
export interface PersonAtScreen { held: boolean; epoch: number; helpOpen?: boolean; using?: boolean }
export interface DogScreen { dog: string; working: boolean }
export type ScreenMoment = "opened" | "joined" | "left";

export interface TabKeeperDeps {
  file: string;
  run(boxId: string, command: string): Promise<KeeperExec | null>;
  thread(botId: string, threadId: string): ThreadState;
  control(botId: string): PersonAtScreen;
  screen?(boxId: string): DogScreen | null;
  gone?(boxId: string): boolean;
  openScreens?(): Promise<string[]>;
  upkeep?(boxId: string): string | null;
  log?(line: string): void;
  now?(): number;
  cap?: number;
  settleMs?: number;
  leaveMs?: number;
}

type Epochs = Record<string, number>;
interface Asked { epochs: Epochs; pressed: boolean }

const SETTLE_MS = 60_000;
const SETTLE_POLL_MS = 250;
const LEAVE_MS = 10_000;
const TIDY_ROUNDS = 3;

export interface TabListing { before: Target[] | null; after: Target[] | null }

export interface TabWatch {
  choose(): TabChoice;
  seen(listing: TabListing, opened?: Opened | null): string[];
  closed(after: Target[] | null): void;
}

export interface AfterTurn { closed: number; freedBytes: number; stopped: number }

export class TabKeeper {
  readonly ledger: TabLedger;
  readonly #deps: TabKeeperDeps;
  readonly #queues = new Map<string, Promise<unknown>>();
  readonly #touched = new Map<string, Map<string, Owner>>();
  readonly #stuck = new Map<string, Set<string>>();
  readonly #leaving = new Set<string>();
  #sweeping = false;
  #lookedAround = false;

  constructor(deps: TabKeeperDeps) {
    this.#deps = deps;
    this.ledger = loadTabLedger(deps.file);
  }

  get #cap(): number { return this.#deps.cap ?? MAX_TABS_PER_COMPUTER; }
  #now(): number { return this.#deps.now?.() ?? Date.now(); }
  #save(): void { saveTabLedger(this.#deps.file, this.ledger); }

  #screen(boxId: string): DogScreen | null { return this.#deps.screen?.(boxId) ?? null; }

  #bots(boxId: string, also?: Owner): string[] {
    const users = Object.values(this.ledger[boxId]?.users ?? {}).map((user) => user.botId);
    const dog = this.#screen(boxId)?.dog;
    return [...new Set([...users, ...(dog ? [dog] : []), ...(also ? [also.botId] : [])])];
  }

  #person(boxId: string, also?: Owner): Omit<Required<PersonAtScreen>, "epoch"> {
    const seen = this.#bots(boxId, also).map((botId) => this.#deps.control(botId));
    return { held: seen.some((one) => one.held), helpOpen: seen.some((one) => one.helpOpen), using: seen.some((one) => one.using) };
  }

  #personThere(boxId: string, also?: Owner): boolean {
    const person = this.#person(boxId, also);
    return person.held || person.using;
  }

  #ask(boxId: string, also?: Owner): Asked {
    return { epochs: this.#epochs(boxId, also), pressed: this.ledger[boxId]?.pressed === true };
  }

  #epochs(boxId: string, also?: Owner): Epochs {
    return Object.fromEntries(this.#bots(boxId, also).map((botId) => [botId, this.#deps.control(botId).epoch]));
  }

  #record(boxId: string, owner: Owner | null, after: readonly Target[], options: RecordOptions = {}, asked: Asked = this.#ask(boxId, owner ?? undefined)): void {
    const shared = this.#screen(boxId) !== null;
    const person = options.person ?? (shared ? asked.pressed : epochsDiffer(this.ledger[boxId]?.control, asked.epochs));
    recordTabs(this.ledger, boxId, owner, after, this.#now(), { ...options, person });
    const box = this.ledger[boxId]!;
    if (!shared) box.control = asked.epochs;
    else if (!this.#personThere(boxId) && !epochsDiffer(asked.epochs, this.#epochs(boxId))) delete box.pressed;
  }

  async #look(boxId: string, asked: Asked, justOpened = false): Promise<boolean> {
    const listed = await this.#deps.run(boxId, listTabsScript).catch(() => null);
    if (!listed?.ok) return false;
    const targets = parseTargets(listed.stdout);
    if (targets) this.#record(boxId, null, targets, justOpened ? { adopt: null, person: false } : { adopt: null }, asked);
    else noteBrowserDown(this.ledger, boxId);
    this.#save();
    return targets !== null;
  }

  #leftBehind(boxId: string, justOpened = false): string[] {
    const box = this.ledger[boxId];
    const screen = this.#screen(boxId);
    if (!box || box.browserDown || !screen) return [];
    return tabsLeftBehind(box, this.#deps.thread, this.#now(), { helpOpen: this.#person(boxId).helpOpen, foundTabs: screen.working && !justOpened });
  }

  #queue<T>(boxId: string, task: () => Promise<T>): Promise<T> {
    const prior = this.#queues.get(boxId) ?? Promise.resolve();
    const next = prior.then(task, task);
    const settled = next.then(() => undefined, () => undefined);
    this.#queues.set(boxId, settled);
    void settled.then(() => { if (this.#queues.get(boxId) === settled) this.#queues.delete(boxId); });
    return next;
  }

  pressed(boxId: string): void {
    const box = (this.ledger[boxId] ??= { tabs: {}, users: {} });
    if (box.pressed) return;
    box.pressed = true;
    this.#save();
  }

  used(owner: Owner, boxId: string): void {
    const boxes = this.#touched.get(owner.threadId) ?? new Map<string, Owner>();
    boxes.set(boxId, owner);
    this.#touched.set(owner.threadId, boxes);
  }

  watch(owner: Owner, boxId: string, tool?: string): TabWatch {
    if (tool === undefined || TURN_TIDY_TOOLS.has(tool)) this.used(owner, boxId);
    const asked = this.#ask(boxId, owner);
    return {
      choose: () => tabToReuse(this.ledger[boxId], owner, this.#deps.thread, this.#person(boxId, owner).using),
      seen: ({ before, after }, opened) => {
        if (!after) {
          noteBrowserDown(this.ledger, boxId);
          this.#save();
          return [];
        }
        const personMeanwhile = this.#screen(boxId) !== null && epochsDiffer(asked.epochs, this.#epochs(boxId, owner));
        this.#record(boxId, owner, after, { before, opened, personMeanwhile }, asked);
        this.#stuck.delete(boxId);
        this.#save();
        const box = this.ledger[boxId];
        return box && !this.#person(boxId).held ? tabsOverCap(box, this.#cap) : [];
      },
      closed: (after) => {
        if (after) this.#record(boxId, null, after, { adopt: null });
        else noteBrowserDown(this.ledger, boxId);
        this.#save();
      },
    };
  }

  async turnEnded(threadId: string): Promise<AfterTurn> {
    const boxes = this.#touched.get(threadId);
    const total: AfterTurn = { closed: 0, freedBytes: 0, stopped: 0 };
    if (!boxes) return total;
    this.#touched.delete(threadId);
    for (const [boxId, owner] of boxes) {
      await this.#settled(owner);
      const done = await this.#queue(boxId, () => this.#afterTurn(boxId, owner));
      if (!done) {
        const pending = this.#touched.get(threadId) ?? new Map<string, Owner>();
        if (!pending.has(boxId)) pending.set(boxId, owner);
        this.#touched.set(threadId, pending);
        continue;
      }
      total.closed += done.closed;
      total.freedBytes += done.freedBytes;
      total.stopped += done.stopped;
    }
    return total;
  }

  async #settled(owner: Owner): Promise<void> {
    const deadline = Date.now() + (this.#deps.settleMs ?? SETTLE_MS);
    while (this.#deps.thread(owner.botId, owner.threadId).busy && Date.now() < deadline) {
      await new Promise<void>((settle) => setTimeout(settle, SETTLE_POLL_MS).unref());
    }
  }

  async #afterTurn(boxId: string, owner: Owner): Promise<AfterTurn | null> {
    if (this.#deps.thread(owner.botId, owner.threadId).busy || this.#personThere(boxId, owner)) return null;
    const upkeep = this.#deps.upkeep?.(boxId) ?? null;
    const asked = this.#ask(boxId, owner);
    const command = upkeep ? `${listTabsScript}; printf '\\n%s\\n' '${UPKEEP_REPORT}-start'\n${upkeep}` : listTabsScript;
    const listed = await this.#deps.run(boxId, command).catch(() => null);
    if (!listed || (!listed.ok && !listed.stdout.trim())) return null;
    const cut = listed.stdout.indexOf(`\n${UPKEEP_REPORT}-start\n`);
    const report = readUpkeepReport(cut === -1 ? "" : listed.stdout.slice(cut));
    const done: AfterTurn = { closed: 0, freedBytes: report?.freedBytes ?? 0, stopped: report?.stopped ?? 0 };
    const targets = parseTargets(cut === -1 ? listed.stdout : listed.stdout.slice(0, cut));
    if (!targets) {
      noteBrowserDown(this.ledger, boxId);
      this.#save();
      return done;
    }
    if (this.#deps.thread(owner.botId, owner.threadId).busy || this.#personThere(boxId, owner)) return done;
    this.#record(boxId, null, targets, { adopt: owner }, asked);
    const box = this.ledger[boxId];
    if (!box) return done;
    const finished = this.#screen(boxId) ? this.#leftBehind(boxId) : tabsAfterTurn(box, owner);
    const doomed = [...finished, ...tabsOverCap(box, this.#cap, finished)];
    if (!doomed.length) {
      this.#save();
      return done;
    }
    done.closed = await this.#close(boxId, doomed);
    if (done.closed) this.#deps.log?.(`[tabs] closed ${done.closed} tab(s) a finished turn left open on cloud computer ${boxId}`);
    return done;
  }

  async tidy(boxId: string, moment: ScreenMoment): Promise<number> {
    if (moment === "left" && !(await this.#leftAlone(boxId))) return 0;
    const justOpened = moment === "opened";
    const inHand = !justOpened && this.#person(boxId).using;
    const asked = this.#ask(boxId);
    return this.#queue(boxId, async () => {
      if (!(await this.#look(boxId, asked, justOpened)) || inHand) return 0;
      let closed = 0;
      for (let round = 0; round < TIDY_ROUNDS; round++) {
        const doomed = this.#leftBehind(boxId, justOpened);
        const shut = doomed.length ? await this.#close(boxId, doomed) : 0;
        if (!shut) break;
        closed += shut;
      }
      if (closed) this.#deps.log?.(`[tabs] closed ${closed} tab(s) left behind on cloud computer ${boxId} (${moment})`);
      return closed;
    });
  }

  async #leftAlone(boxId: string): Promise<boolean> {
    if (this.#leaving.has(boxId)) return false;
    this.#leaving.add(boxId);
    await new Promise<void>((settle) => setTimeout(settle, this.#deps.leaveMs ?? LEAVE_MS).unref());
    this.#leaving.delete(boxId);
    return !this.#personThere(boxId);
  }

  async #close(boxId: string, ids: string[]): Promise<number> {
    const asked = this.#ask(boxId);
    const result = await this.#deps.run(boxId, this.#screen(boxId) ? closeAroundFrontScript(ids) : closeTabsScript(ids)).catch(() => null);
    if (!result?.ok) {
      this.#save();
      return 0;
    }
    const after = parseTargets(result.stdout);
    if (!after) {
      forgetTabs(this.ledger, boxId, ids);
      noteBrowserDown(this.ledger, boxId);
      this.#save();
      return 0;
    }
    this.#record(boxId, null, after, { adopt: null }, asked);
    const left = new Set(after.map((target) => target.id));
    const stuck = ids.filter((id) => left.has(id));
    if (stuck.length) this.#stuck.set(boxId, new Set(stuck));
    this.#save();
    return ids.length - stuck.length;
  }

  async sweep(): Promise<number> {
    if (this.#sweeping) return 0;
    this.#sweeping = true;
    let closed = 0;
    try {
      forgetUsers(this.ledger, (user) => this.#deps.thread(user.botId, user.threadId).exists);
      for (const boxId of Object.keys(this.ledger)) if (this.#deps.gone?.(boxId)) delete this.ledger[boxId];
      for (const boxId of Object.keys(this.ledger)) {
        closed += await this.#queue(boxId, async () => {
          if (this.#screen(boxId)) return this.#sweepScreen(boxId);
          const box = this.ledger[boxId];
          if (!box || box.browserDown || this.#personThere(boxId)) return 0;
          const stuck = this.#stuck.get(boxId);
          const doomed = tabsToClose(box, this.#deps.thread, this.#now(), this.#cap).filter((tab) => !stuck?.has(tab.id));
          if (!doomed.length) return 0;
          const shut = await this.#close(boxId, doomed.map((tab) => tab.id));
          if (shut) this.#deps.log?.(`[janitor] closed ${shut} cloud computer tab(s): ${reasons(doomed)}`);
          return shut;
        });
      }
      for (const [boxId, box] of Object.entries(this.ledger)) {
        if (!Object.keys(box.tabs).length && !Object.keys(box.users).length) delete this.ledger[boxId];
      }
      this.#save();
    } finally {
      this.#sweeping = false;
    }
    return closed;
  }

  async lookAround(): Promise<number> {
    if (this.#lookedAround || !this.#deps.openScreens) return 0;
    const open = await this.#deps.openScreens().catch(() => null);
    if (!open || this.#lookedAround) return 0;
    this.#lookedAround = true;
    let closed = 0;
    for (const boxId of open) closed += await this.tidy(boxId, "joined");
    return closed;
  }

  async #sweepScreen(boxId: string): Promise<number> {
    const due = () => this.#personThere(boxId) ? [] : this.#leftBehind(boxId).filter((id) => !this.#stuck.get(boxId)?.has(id));
    if (!due().length || !(await this.#look(boxId, this.#ask(boxId)))) return 0;
    const doomed = due();
    const shut = doomed.length ? await this.#close(boxId, doomed) : 0;
    if (shut) this.#deps.log?.(`[tabs] closed ${shut} tab(s) left behind on cloud computer ${boxId} (sweep)`);
    return shut;
  }

  idle(): Promise<void> {
    return Promise.all(this.#queues.values()).then(() => undefined);
  }
}

function epochsDiffer(before: Epochs | undefined, now: Epochs): boolean {
  return before !== undefined && Object.entries(now).some(([botId, epoch]) => before[botId] !== undefined && before[botId] !== epoch);
}

function reasons(tabs: Array<{ reason: TabCloseReason }>): string {
  return [...new Set(tabs.map((tab) => tab.reason))].join(", ");
}
