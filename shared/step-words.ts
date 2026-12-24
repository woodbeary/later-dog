import type { NativeActivity, NativeRun, NativeStepOutcome } from "./native-runs.ts";

export type ActivityKind = "thinking" | "reading" | "writing" | "editing" | "running" | "searching" | "web" | "page" | "screen" | "computer" | "team" | "working" | "replying";
export type OutcomeKind = NativeStepOutcome;
export interface StepFacts { outcome: OutcomeKind; state: "done" | "failed"; subject?: string; helperName?: string; tool?: string; onMac?: boolean }
export interface LiveStep { id: string; kind: ActivityKind; startedAt: number; lastActivityAt: number }

const OUTCOMES: Array<[RegExp, OutcomeKind]> = [
  [/^(?:run_on_computer|computer_exec|vm_exec|exec)$/, "cloud"],
  [/^(?:bash|shell|terminal|run_command|execute|exec_command|local_shell|mac_run_command|killshell|kill_shell|killbash|kill_bash|command_stop)$/, "command"],
  [/^(?:\/bin\/)?(?:ba|z)?sh -[a-z]*c\b/, "command"],
  [/^(?:bashoutput|bash_output|write_stdin|command_output|command_input|monitor|taskoutput|task_output|terminal input)$/, "check"],
  [/^(?:read|read_file|view|notebookread|open_file|tool_result_read|mac_read_file)$/, "read"],
  [/^(?:write|create_file|write_file|mac_write_file)$/, "wrote"],
  [/^(?:edit|multiedit|apply_patch|str_replace|str_replace_editor|str_replace_based_edit_tool|notebookedit|edit_file|file changes|changes)$/, "edit"],
  [/^delete_file$/, "delete"],
  [/^folder$/, "files"],
  [/^(?:ls|list_files|mac_list_files)$/, "list"],
  [/^(?:grep|glob|find|search|search_files)$/, "search"],
  [/^(?:web_?search|search_web|search_service\.web_run)$/, "web"],
  [/^(?:web_?fetch|fetch|fetch_url|read_page)$/, "page"],
  [/^(?:open_url|navigate|browser_navigate|page_open)$/, "open"],
  [/^(?:screenshot|screen_capture|computer_screenshot|browser_screenshot|zoom)$/, "screen"],
  [/^(?:click|double_click|right_click|type_text|press_key|key|key_press|hotkey|scroll|drag|move|move_cursor|computer|computer_batch|computer_use|computer_tools|computer_call|mac_computer_call|fill_secure_field|shared_computer|select_computer|list_shared_computers|get_screen_size|run_actions|page_back|page_click|page_fill|page_press|page_select|browser_.+)$/, "computer"],
  [/^(?:read_phone|add_to_phone|change_on_phone)$/, "phone"],
  [/^create_bot$/, "dog"],
  [/^(?:coordinate_bots|list_bots|list_agents|listagents|ask_bot|post_to_room|delegate_bot|list_rooms|create_room|manage_room|dog_queue)$/, "team"],
  [/^(?:memory_update|memory_log)$/, "note"],
  [/^(?:session_search|session_read)$/, "chats"],
  [/^(?:todowrite|todo_write|update_plan|set_plan)$/, "plan"],
  [/^(?:task|agent|spawn_agent|sendmessage)$/, "help"],
  [/^(?:toolsearch|tool_search|enterplanmode|native sleep)$/, "quiet"],
];

const ACTIVITIES: Partial<Record<OutcomeKind, ActivityKind>> = {
  command: "running", check: "running", cloud: "running", read: "reading", list: "searching", files: "reading", wrote: "writing", edit: "editing", delete: "editing",
  search: "searching", chats: "searching", web: "web", page: "page", open: "page", screen: "screen", computer: "computer", team: "team", quiet: "thinking",
};

const LOOKING_UP = ["Looking it up", "Reading up on it"];
const LOOKING_AT = ["Looking at the screen", "Taking a look", "Clicking around"];
const PHRASES: Record<ActivityKind, string[]> = {
  thinking: ["Thinking it over", "Working it out", "Sorting it out"],
  reading: ["Doing some reading", "Reading it through", "Going through it"],
  writing: ["Writing it up", "Putting it into words"],
  editing: ["Making changes", "Tidying it up"],
  running: ["Trying it out", "Checking the result"],
  searching: ["Looking around", "Digging through it"],
  web: LOOKING_UP,
  page: LOOKING_UP,
  screen: LOOKING_AT,
  computer: LOOKING_AT,
  team: ["Checking in with the others"],
  working: ["Working on it"],
  replying: ["Writing back", "Typing a reply"],
};

interface Told { single: string; many: string }
interface Fold { kinds: OutcomeKind[]; told: Told; quiet?: true }
const FOLDS: Fold[] = [
  { kinds: ["edit"], told: { single: "made 1 change", many: "made # changes" } },
  { kinds: ["wrote"], told: { single: "wrote 1 new thing", many: "wrote # new things" } },
  { kinds: ["delete"], told: { single: "removed 1 thing", many: "removed # things" } },
  { kinds: ["command", "cloud"], told: { single: "tried 1 thing", many: "tried # things" } },
  { kinds: ["read", "list"], told: { single: "looked at 1 thing", many: "looked at # things" } },
  { kinds: ["files"], told: { single: "worked in its folder once", many: "worked in its folder # times" } },
  { kinds: ["page", "open"], told: { single: "visited 1 page", many: "visited # pages" } },
  { kinds: ["web"], told: { single: "searched the web once", many: "searched the web # times" } },
  { kinds: ["search"], told: { single: "searched once", many: "searched # times" } },
  { kinds: ["chats"], told: { single: "looked through past chats once", many: "looked through past chats # times" } },
  { kinds: ["screen", "computer"], told: { single: "used the computer once", many: "used the computer # times" } },
  { kinds: ["team"], told: { single: "checked in with other dogs once", many: "checked in with other dogs # times" } },
  { kinds: ["phone"], told: { single: "used your iPhone once", many: "used your iPhone # times" } },
  { kinds: ["dog"], told: { single: "made 1 new dog", many: "made # new dogs" } },
  { kinds: ["note"], told: { single: "made 1 note", many: "made # notes" } },
  { kinds: ["help"], told: { single: "got help once", many: "got help # times" } },
  { kinds: ["check"], told: { single: "checked a result once", many: "checked results # times" }, quiet: true },
  { kinds: ["tool"], told: { single: "used 1 tool", many: "used # tools" }, quiet: true },
];

interface Words { one: string; several: string }
const ROW_WORDS: Readonly<Record<OutcomeKind, Words>> = {
  edit: { one: "changed a file", several: "changed # files" },
  wrote: { one: "wrote a file", several: "wrote # files" },
  delete: { one: "removed a file", several: "removed # files" },
  command: { one: "ran a command", several: "ran # commands" },
  cloud: { one: "ran a command on its computer", several: "ran # commands on its computer" },
  check: { one: "checked on a command", several: "checked on commands # times" },
  read: { one: "read a file", several: "read # files" },
  list: { one: "looked in a folder", several: "looked in # folders" },
  files: { one: "worked in its folder", several: "worked in its folder # times" },
  search: { one: "searched the files", several: "searched the files # times" },
  chats: { one: "looked back through chats", several: "looked back through chats # times" },
  web: { one: "searched the web", several: "searched the web # times" },
  page: { one: "opened a page", several: "opened # pages" },
  open: { one: "opened a page", several: "opened # pages" },
  screen: { one: "looked at the screen", several: "looked at the screen # times" },
  computer: { one: "used the computer", several: "used the computer # times" },
  team: { one: "checked in with another dog", several: "checked in with other dogs # times" },
  phone: { one: "used your iPhone", several: "used your iPhone # times" },
  dog: { one: "made a new dog", several: "made # new dogs" },
  note: { one: "made a note", several: "made # notes" },
  help: { one: "got some help", several: "got help # times" },
  plan: { one: "updated the plan", several: "updated the plan # times" },
  quiet: { one: "got ready", several: "got ready # times" },
  tool: { one: "used a tool", several: "used # tools" },
};

const TOOL_WORDS: ReadonlyMap<string, Words> = new Map(Object.entries({
  account_usage: { one: "checked usage", several: "checked usage # times" },
  add_mcp_server: { one: "added an app", several: "added # apps" },
  ask_user: { one: "asked you a question", several: "asked you # questions" },
  askuserquestion: { one: "asked you a question", several: "asked you # questions" },
  attach_file: { one: "attached a file", several: "attached # files" },
  box_share: { one: "set up its computer", several: "set up its computer # times" },
  cancel_cloud_job: { one: "stopped a cloud task", several: "stopped # cloud tasks" },
  check_helpers: { one: "checked on its helpers", several: "checked on its helpers # times" },
  collect_cloud_diff: { one: "read a cloud task's changes", several: "read cloud tasks' changes # times" },
  configure_verification_recipe: { one: "set up how work gets checked", several: "set up how work gets checked # times" },
  connect_google: { one: "connected Google", several: "connected Google # times" },
  correct_cloud_job: { one: "sent a fix to a cloud task", several: "sent # fixes to cloud tasks" },
  create_options_card: { one: "gave you some choices", several: "gave you choices # times" },
  delegate_cloud_job: { one: "started a cloud task", several: "started # cloud tasks" },
  delete_bot: { one: "removed a dog", several: "removed # dogs" },
  desktop_read: { one: "read an app window", several: "read app windows # times" },
  dog_accounts: { one: "checked the dogs' accounts", several: "checked the dogs' accounts # times" },
  email_me: { one: "emailed you", several: "emailed you # times" },
  execution_advice: { one: "looked back at past work", several: "looked back at past work # times" },
  exitplanmode: { one: "shared its plan", several: "shared its plan # times" },
  gmail_code_to_vault: { one: "saved a sign-in code to your vault", several: "saved # sign-in codes to your vault" },
  gmail_read: { one: "read an email", several: "read # emails" },
  gmail_search: { one: "searched your email", several: "searched your email # times" },
  inspect_cloud_job: { one: "checked on a cloud task", several: "checked on cloud tasks # times" },
  inspect_provider_access: { one: "checked its cloud accounts", several: "checked its cloud accounts # times" },
  laterdog_workspace: { one: "looked at its workspace", several: "looked at its workspace # times" },
  list_provider_tasks: { one: "looked at its cloud tasks", several: "looked at its cloud tasks # times" },
  list_routines: { one: "looked at its routines", several: "looked at its routines # times" },
  merge_cloud_job: { one: "merged a cloud task's work", several: "merged # cloud tasks' work" },
  "native imagegeneration": { one: "made a picture", several: "made # pictures" },
  "native imageview": { one: "looked at a picture", several: "looked at # pictures" },
  nearby_places: { one: "looked up places nearby", several: "looked up places nearby # times" },
  page_read: { one: "read a page", several: "read # pages" },
  page_text: { one: "read a page", several: "read # pages" },
  propose_model: { one: "suggested a model", several: "suggested # models" },
  propose_profile: { one: "suggested a change to itself", several: "suggested # changes to itself" },
  propose_routine: { one: "suggested a routine", several: "suggested # routines" },
  propose_routine_action: { one: "suggested a routine", several: "suggested # routines" },
  publish_cloud_job: { one: "published a cloud task's work", several: "published # cloud tasks' work" },
  react: { one: "reacted to a message", several: "reacted to # messages" },
  read_texts: { one: "read your texts", several: "read your texts # times" },
  reconcile_cloud_task: { one: "matched up a cloud task", several: "matched up # cloud tasks" },
  record_job_observation: { one: "noted how a cloud task went", several: "noted how cloud tasks went # times" },
  request_credential: { one: "asked you for a key", several: "asked you for # keys" },
  request_device_approval: { one: "asked to use a device", several: "asked to use a device # times" },
  request_secure_form: { one: "asked you to fill in a form", several: "asked you to fill in # forms" },
  request_takeover: { one: "asked you to take over", several: "asked you to take over # times" },
  restore_bot: { one: "brought a dog back", several: "brought # dogs back" },
  review_cloud_job: { one: "asked for a review of a cloud task", several: "asked for # reviews of cloud tasks" },
  schedulewakeup: { one: "planned to check back", several: "planned to check back # times" },
  secure_form_result: { one: "checked a form you filled in", several: "checked # forms you filled in" },
  send_email: { one: "sent an email", several: "sent # emails" },
  send_message: { one: "sent you a message", several: "sent you # messages" },
  send_text: { one: "sent a text", several: "sent # texts" },
  send_voice_note: { one: "sent a voice note", several: "sent # voice notes" },
  skill: { one: "used a trick", several: "used # tricks" },
  skill_manage: { one: "changed a trick", several: "changed # tricks" },
  skills_list: { one: "looked at its tricks", several: "looked at its tricks # times" },
  start_swarm: { one: "split the job across machines", several: "split jobs across machines # times" },
  start_tasks: { one: "started some tasks", several: "started tasks # times" },
  stop_all: { one: "stopped everything it started", several: "stopped everything it started # times" },
  switch_account: { one: "switched accounts", several: "switched accounts # times" },
  table_claim: { one: "took a task from the table", several: "took # tasks from the table" },
  table_create: { one: "laid out a task table", several: "laid out # task tables" },
  table_finish: { one: "reported a task", several: "reported # tasks" },
  table_show: { one: "looked at the task table", several: "looked at the task table # times" },
  cg_symbol: { one: "looked up a symbol", several: "looked up # symbols" },
  cg_callers: { one: "checked who calls something", several: "checked who calls something # times" },
  cg_impact: { one: "checked what a change reaches", several: "checked what # changes reach" },
  taskstop: { one: "stopped a side job", several: "stopped # side jobs" },
  vault_secret: { one: "used your vault", several: "used your vault # times" },
  verify_cloud_job: { one: "checked a cloud task's work", several: "checked cloud tasks' work # times" },
}));

const MAC_WORDS: Partial<Record<OutcomeKind, Words>> = {
  screen: { one: "looked at your Mac's screen", several: "looked at your Mac's screen # times" },
  computer: { one: "used your Mac", several: "used your Mac # times" },
};
const ON_THE_MAC: ReadonlySet<OutcomeKind> = new Set(["command", "check", "read", "wrote", "edit", "delete", "list", "search"]);

const FOLD_AS: Partial<Record<OutcomeKind, OutcomeKind>> = { screen: "computer", open: "page" };

const SERVICE_NAMES = new Map([["github", "GitHub"], ["googlecalendar", "Google Calendar"], ["googledrive", "Google Drive"], ["googledocs", "Google Docs"], ["googlesheets", "Google Sheets"]]);

const PAST = new Map([
  ["run", "Ran"], ["check", "Checked"], ["test", "Tested"], ["build", "Built"], ["install", "Installed"], ["start", "Started"],
  ["open", "Opened"], ["make", "Made"], ["add", "Added"], ["remove", "Removed"], ["update", "Updated"], ["fix", "Fixed"],
  ["find", "Found"], ["list", "Listed"], ["show", "Showed"], ["get", "Got"], ["look", "Looked"], ["create", "Created"],
]);

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MINUTE = 60_000;

function bareToolName(name: string): string {
  return name.trim().toLowerCase().replace(/^(?:mcp__.+?|[a-z][a-z0-9_-]{0,31})__/, "").split(":", 1)[0]!.trim();
}

function capitalised(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function lowerFirst(text: string): string {
  return text.replace(/^[A-Z](?![A-Z])/, letter => letter.toLowerCase());
}

function pastTense(text: string): string {
  const match = /^(\S+)([\s\S]*)$/.exec(text);
  const past = match ? PAST.get(match[1]!.toLowerCase()) : undefined;
  return past ? past + match![2]! : capitalised(text);
}

function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    h ^= text.charCodeAt(index);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

function duration(ms: number): string | null {
  const minutes = Math.floor(ms / MINUTE);
  if (!(minutes >= 1)) return null;
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} hr ${rest} min` : `${hours} hr`;
}

function listed(names: string[]): string {
  if (names.length === 1) return names[0]!;
  if (names.length > 3) return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]!}`;
}

function startOfDay(at: number): number {
  const day = new Date(at);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

export function outcomeKindOfTool(toolName: string): OutcomeKind {
  const bare = bareToolName(toolName);
  return OUTCOMES.find(([pattern]) => pattern.test(bare))?.[1] ?? "tool";
}

export function activityOutcome(activity: Pick<NativeActivity, "kind" | "label" | "outcome">): OutcomeKind {
  if (activity.outcome) return activity.outcome;
  const named = outcomeKindOfTool(activity.label);
  if (activity.kind !== "search" || named !== "tool") return named;
  return /^https?:\/\//i.test(activity.label.trim()) ? "page" : "web";
}

export function macTool(toolName: string): boolean {
  const bare = bareToolName(toolName);
  return bare === "shared_computer" || bare.startsWith("mac_");
}

export function activityStep(activity: Pick<NativeActivity, "kind" | "label" | "outcome" | "subject" | "state" | "onMac">): StepFacts {
  return { outcome: activityOutcome(activity), state: activity.state === "failed" ? "failed" : "done", subject: activity.subject, tool: activity.label, onMac: activity.onMac === true || macTool(activity.label) };
}

export function activityKindOfTool(toolName: string): ActivityKind {
  return ACTIVITIES[outcomeKindOfTool(toolName)] ?? "working";
}

const OWN_SERVERS = new Set(["agents", "computer", "laterdog", "browser", "dog", "shell", "team-notes", "memory"]);

function serviceWords(raw: string): string | null {
  const words = raw.replace(/[-_]+/g, " ").trim();
  if (!words) return null;
  return SERVICE_NAMES.get(words.replace(/ /g, "").toLowerCase()) ?? words.split(" ").map(word => (word === word.toUpperCase() ? word[0]! + word.slice(1).toLowerCase() : word[0]!.toUpperCase() + word.slice(1))).join(" ");
}

export function serviceOfTool(toolName: string): string | null {
  const name = toolName.trim();
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) {
    const [, server, tool] = mcp;
    if (OWN_SERVERS.has(server!)) return null;
    return serviceWords(server === "composio" ? tool!.split("_", 1)[0]! : server!.replace(/^claude_ai_/, ""));
  }
  const connector = /^([a-z][a-z0-9_]*)\.[a-z][a-z0-9_]*$/.exec(name);
  return connector && connector[1] !== "native" ? serviceWords(connector[1]!) : null;
}

export function stepPhrase(kind: ActivityKind, stepId: string): string {
  const phrases = PHRASES[kind] ?? PHRASES.working;
  return phrases[hash(stepId) % phrases.length]!;
}

export function ageWords(ms: number): string | null {
  const words = duration(ms);
  return words ? `for ${words}` : null;
}

export function lastMovedWords(ms: number): string {
  const minutes = Math.floor(ms / MINUTE);
  if (!(minutes >= 1)) return "just now";
  return minutes < 60 ? `${minutes} min ago` : `${Math.floor(minutes / 60)} hr ago`;
}

export function goingWords(ms: number): string {
  const age = ageWords(ms);
  return age ? `Going ${age}` : "Just started";
}

function counted(words: string, count: number): string {
  if (count === 2 && words.endsWith("# times")) return words.replace("# times", "twice");
  return words.replace("#", String(count));
}

function toldCount(told: Told, count: number): string {
  return count === 1 ? told.single : counted(told.many, count);
}

export function foldSentence(counts: Partial<Record<OutcomeKind, number>>): string | null {
  const groups = FOLDS
    .map((fold, order) => ({ fold, order, count: fold.kinds.reduce((sum, kind) => sum + Math.max(0, counts[kind] ?? 0), 0) }))
    .filter(group => group.count > 0);
  const loud = groups.filter(group => !group.fold.quiet);
  const shown = (loud.length ? loud : groups).sort((a, b) => b.count - a.count || a.order - b.order).slice(0, 2).sort((a, b) => a.order - b.order);
  if (!shown.length) return null;
  return capitalised(shown.map(({ fold, count }) => toldCount(fold.told, count)).join(" and "));
}

export function hiddenStep(outcome: OutcomeKind): boolean {
  return outcome === "plan" || outcome === "quiet";
}

const onYourMac = (words: string): string => words.endsWith(" # times") ? `${words.slice(0, -" # times".length)} on your Mac # times` : `${words} on your Mac`;

function wordsOf(step: Pick<StepFacts, "outcome" | "tool" | "onMac">): Words {
  if (step.onMac) {
    const mac = MAC_WORDS[step.outcome];
    if (mac) return mac;
    if (ON_THE_MAC.has(step.outcome)) return { one: onYourMac(ROW_WORDS[step.outcome].one), several: onYourMac(ROW_WORDS[step.outcome].several) };
  }
  if (step.outcome !== "tool" || !step.tool) return ROW_WORDS[step.outcome];
  const known = TOOL_WORDS.get(bareToolName(step.tool));
  if (known) return known;
  const service = serviceOfTool(step.tool);
  return service ? { one: `used ${service}`, several: `used ${service} # times` } : ROW_WORDS.tool;
}

const folding = (step: StepFacts): StepFacts => ({ ...step, outcome: FOLD_AS[step.outcome] ?? step.outcome });

const MACHINE_NAME = /^(?:[0-9a-f]{4,}[\s._-]*){3,}$/i;
const NAMED_ROWS_KEPT = 2;
const COUNTED_BY_THE_BATCH: ReadonlySet<OutcomeKind> = new Set(["read", "list", "files", "search", "chats", "web", "page", "open", "edit", "wrote", "delete"]);

export function spokenSubject(subject: string | undefined): string | undefined {
  const words = subject?.trim();
  return words && !(MACHINE_NAME.test(words) && /\d/.test(words)) ? words : undefined;
}

function foldKey(step: StepFacts): string | null {
  if (step.state !== "done" || hiddenStep(step.outcome)) return null;
  if (spokenSubject(step.subject) && !COUNTED_BY_THE_BATCH.has(step.outcome)) return null;
  return wordsOf(folding(step)).one;
}

interface Attempted<T> { tries: T[]; fact: StepFacts }
export interface FoldedSteps<T> { steps: T[]; label: string; failed: boolean }

function attempts<T>(newestFirst: readonly T[], facts: (step: T) => StepFacts): Array<Attempted<T>> {
  const rows: Array<Attempted<T>> = [];
  for (const step of newestFirst) {
    const fact = facts(step);
    const later = rows.at(-1);
    if (fact.state === "failed" && spokenSubject(fact.subject) && later?.fact.state === "done" && stepLabel(later.fact) === stepLabel(fact)) later.tries.push(step);
    else rows.push({ tries: [step], fact });
  }
  return rows;
}

const oneRow = <T>(row: Attempted<T>): FoldedSteps<T> => ({ steps: row.tries, label: stepLabel(row.fact), failed: row.fact.state === "failed" });

function foldedRun<T>(run: Array<Attempted<T>>): Array<FoldedSteps<T>> {
  const first = run[0]!.fact;
  const named = run.filter(row => spokenSubject(row.fact.subject)).length;
  const together = run.length > 1 && (named === 0 || run.length > NAMED_ROWS_KEPT);
  if (!together) return run.map(oneRow);
  return [{ steps: run.flatMap(row => row.tries), label: capitalised(counted(wordsOf(folding(first)).several, run.length)), failed: false }];
}

export function foldedSteps<T>(newestFirst: readonly T[], facts: (step: T) => StepFacts): Array<FoldedSteps<T>> {
  const runs: Array<{ key: string | null; rows: Array<Attempted<T>> }> = [];
  for (const row of attempts(newestFirst, facts)) {
    const key = foldKey(row.fact);
    const last = runs.at(-1);
    if (key !== null && last?.key === key) last.rows.push(row);
    else runs.push({ key, rows: [row] });
  }
  return runs.flatMap(run => foldedRun(run.rows));
}

export function stepLabel(step: StepFacts): string {
  const subject = spokenSubject(step.subject);
  const plain = capitalised(wordsOf(step).one);
  if (!subject || step.outcome === "screen" || step.outcome === "computer") return plain;
  const label = subjectLabel(step, subject, plain);
  return step.onMac && ON_THE_MAC.has(step.outcome) ? `${label} on your Mac` : label;
}

function subjectLabel(step: StepFacts, subject: string, plain: string): string {
  switch (step.outcome) {
    case "edit": return `Changed the ${subject}`;
    case "read": return `Read the ${subject}`;
    case "wrote": return `Wrote the ${subject}`;
    case "delete": return `Removed the ${subject}`;
    case "list": return `Looked in the ${subject} folder`;
    case "command": case "check": case "cloud": return pastTense(subject);
    case "help": return `Asked a puppy to ${lowerFirst(subject)}`;
    case "team": return step.helperName?.trim() ? `Asked ${step.helperName.trim()} to ${lowerFirst(subject)}` : plain;
    case "search": case "chats": return `Searched for “${subject}”`;
    case "web": case "page": case "open": return `Looked up ${subject}`;
    default: return plain;
  }
}

export function sideJobsWords(count: number): string {
  return `${count} side ${count === 1 ? "job" : "jobs"}`;
}

export function sideJobsStillGoing(count: number): string {
  return `${sideJobsWords(count)} still going`;
}

export function helpersLine(helpers: Array<{ name: string; state?: "queued" | "running" | "needsYou" }>): { text: string; needsYou: boolean } | null {
  const asking = helpers.filter(helper => helper.state === "needsYou").map(helper => helper.name);
  if (asking.length) return { text: `${listed(asking)} ${asking.length === 1 ? "needs" : "need"} your answer`, needsYou: true };
  const working = helpers.map(helper => helper.name);
  if (!working.length) return null;
  return { text: `${listed(working)} ${working.length === 1 ? "is" : "are"} working`, needsYou: false };
}

export function stepTime(startedAt: number, now: number): string {
  const start = new Date(startedAt);
  const clock = `${start.getHours() % 12 || 12}:${String(start.getMinutes()).padStart(2, "0")}`;
  const day = startOfDay(startedAt);
  const today = startOfDay(now);
  if (day === today) return clock;
  const weekAgo = new Date(today);
  weekAgo.setDate(weekAgo.getDate() - 6);
  if (day < today && day >= weekAgo.getTime()) return `${DAYS[start.getDay()]!} ${clock}`;
  return `${MONTHS[start.getMonth()]!} ${start.getDate()} ${clock}`;
}

export function stepNow(run: NativeRun | undefined, reported: LiveStep | null | undefined): LiveStep | null {
  return reported?.kind === "replying" ? reported : liveStep(run) ?? reported ?? null;
}

export function liveStep(run: NativeRun | undefined): LiveStep | null {
  if (!run || run.observation !== "live") return null;
  const current = run.currentActivity;
  if (!current) {
    const startedAt = run.lastActivityAt ?? run.startedAt;
    return { id: `${run.id}:thinking:${run.activityCount}`, kind: "thinking", startedAt, lastActivityAt: run.lastActivityAt ?? startedAt };
  }
  const kind: ActivityKind = current.kind === "reasoning" ? "thinking" : current.kind === "message" ? "replying" : current.kind === "search" ? (activityOutcome(current) === "page" ? "page" : "web") : current.kind === "tool" ? ACTIVITIES[activityOutcome(current)] ?? "working" : "working";
  const startedAt = current.startedAt ?? run.lastActivityAt ?? run.startedAt;
  return { id: current.id, kind, startedAt, lastActivityAt: run.lastActivityAt ?? startedAt };
}
