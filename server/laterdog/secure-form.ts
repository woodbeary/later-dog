import {
  asksForDetails,
  isOpenSecureForm,
  isSharedHost,
  normalizeSecureHost,
  SECURE_FIELD_DETAILS,
  SECURE_FIELD_ID,
  SECURE_FIELD_TYPES,
  SECURE_FORM_MAX_FIELDS,
  SECURE_FORM_RESULTS,
  SECURE_SITE_SAID_CHARS,
  SECURE_VALUE_CHARS,
  type SecureFormCardData,
  type SecureFormField,
  type SecureFormResult,
  type SecureFormSetAside,
  type SecureFormStatus,
  type SecureFormTry,
  type SecureFormVaultState,
} from "../../shared/secure-form.ts";
import { onScreen, pointerTo, scaled } from "./screen-scale.ts";
import { secureFieldPageShell } from "./secure-field-page.ts";
import { TAKEOVER_TOOL_WORDS } from "./takeover.ts";
import { fitsOnOneLine } from "../../shared/bot-profile.ts";
import { detailsFromForm, fullAccount, savesAsLogin, vaultFieldPlan, vaultSite, type VaultDetails, type VaultFieldPlan, type VaultLogin } from "../../shared/vault.ts";

export const SECURE_FORM_TTL_MS = 10 * 60_000;
export const SECURE_FORM_AFTER_FILLED_MS = 2 * 60_000;
export const SECURE_FIELD_MAX_TYPINGS = 3;
export const SECURE_TOOLBAR_PX = 100;
const TITLE_CHARS = 80;
const LABEL_CHARS = 40;
const coordinate = { type: "integer", minimum: 0, maximum: 32767 };
const fieldId = { type: "string", pattern: SECURE_FIELD_ID.source };
const fieldIdOrLabel = { type: "string", minLength: 1, maxLength: LABEL_CHARS, description: "The field's id in the form, or its label." };

export const SECURE_FORM_TOOLS = [
  {
    name: "request_secure_form",
    description:
      "Ask for sign-in details only the person knows (an email or username, a password, a one-time code) in a sealed Secure Form on this cloud computer. Open the sign-in page first; site is its address-bar host, such as accounts.google.com. Ask for the username and password together, even on separate pages. Values stay ready for ten minutes: type the username, continue, then the password from that form. Ask again only for details not known up front, such as a later one-time code. When the page already shows the account and wants only the password, pass that email or username as account, so the login can still be saved. Give a plain title, such as \"Sign in to iCloud\". If rejected, call secure_form_result instead of asking again: the same form comes back. The values are never given to you. End your turn after calling; later.dog wakes you on Continue, then type each value with fill_secure_field. For checkout, booking or sign-up contact details, ask one field per page box with its autocomplete name (name, given-name, family-name, email, tel, organization, street-address, address-line1, address-line2, address-level2 for the city, address-level1 for the state or region, postal-code, country-name) to fill from saved vault details, and optional: true where the page does not require it.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", minLength: 1, maxLength: TITLE_CHARS },
        site: { type: "string", minLength: 3, maxLength: 253 },
        account: { type: "string", maxLength: 254, description: "Only for a form asking the password alone: the email or username the page already shows." },
        tried: { type: "string", maxLength: 240, description: "Only after a sign-in form came back with a connected app to try first: what you tried there and why it falls short." },
        fields: {
          type: "array",
          minItems: 1,
          maxItems: SECURE_FORM_MAX_FIELDS,
          items: {
            type: "object",
            properties: {
              id: fieldId,
              label: { type: "string", minLength: 1, maxLength: LABEL_CHARS },
              type: { type: "string", enum: [...SECURE_FIELD_TYPES] },
              autocomplete: { type: "string", enum: [...SECURE_FIELD_DETAILS] },
              optional: { type: "boolean" },
            },
            required: ["id", "label", "type"],
            additionalProperties: false,
          },
        },
      },
      required: ["title", "site", "fields"],
      additionalProperties: false,
    },
  },
  {
    name: "fill_secure_field",
    description:
      "Type one value from a filled Secure Form into the field at x, y of the browser page, or choose it in a drop-down list there. later.dog checks the browser is on the form's site over HTTPS, clicks the field, types or chooses the value and then looks at what the box holds; the value is never given to you, so do not read it off the page or repeat it, and card numbers and security codes show as dots afterwards. For a card-type list, give the card number's field and later.dog picks the type. Set submit to press Enter once the value is seen to have landed, then take a screenshot to check the page and tell later.dog what the site did with secure_form_result.",
    inputSchema: {
      type: "object",
      properties: {
        form_id: { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" },
        field_id: fieldIdOrLabel,
        x: coordinate,
        y: coordinate,
        submit: { type: "boolean" },
      },
      required: ["form_id", "field_id", "x", "y"],
      additionalProperties: false,
    },
  },
  {
    name: "secure_form_result",
    description:
      "Tell later.dog how the site answered a Secure Form, once you typed its last field and checked the page with a screenshot: signed_in when the site let you in, next_step when it took the details and asks for more (a code, another page), rejected when it said they were wrong. later.dog saves a login to the person's vault only after signed_in or next_step, and only if they asked it to. On rejected, put the site's own words in site_said: the person gets the same form back with them, so don't ask again with request_secure_form, and end your turn.",
    inputSchema: {
      type: "object",
      properties: {
        form_id: { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" },
        result: { type: "string", enum: [...SECURE_FORM_RESULTS] },
        site_said: { type: "string", maxLength: SECURE_SITE_SAID_CHARS },
      },
      required: ["form_id", "result"],
      additionalProperties: false,
    },
  },
];

export const SECURE_FORM_PROMPT =
  " Its browser stays signed in to the sites you sign in to, so you can come back later still signed in.";

export interface SecureFormInput {
  account?: string;
  title: string;
  host: string;
  fields: SecureFormField[];
}

const clean = (value: unknown, max: number) =>
  typeof value === "string" ? [...value].map((char) => (fitsOnOneLine(char) ? char : " ")).join("").replace(/\s+/g, " ").trim().slice(0, max).trim() : "";

const RETRY_MARK = /\s*[([](?:re-?try(?:ing)?|again|try again|another try|new try|(?:second|third|2nd|3rd|next) (?:try|attempt)|attempt \d+|take \d+)[)\]]\s*$/i;

export function parseSecureFormInput(raw: Record<string, unknown>): SecureFormInput | { error: string } {
  const title = clean(raw.title, TITLE_CHARS).replace(RETRY_MARK, "").trim();
  if (!title) return { error: "request_secure_form needs a short title, for example \"Sign in to iCloud\"." };
  const host = normalizeSecureHost(raw.site);
  if (!host) return { error: "Name the site's own address as shown in the browser's address bar, for example icloud.com." };
  if (isSharedHost(host)) return { error: `${host} is shared by many sites. Name the full address shown in the browser's address bar.` };
  const list = Array.isArray(raw.fields) ? raw.fields : [];
  if (!list.length || list.length > SECURE_FORM_MAX_FIELDS) return { error: `Ask for 1 to ${SECURE_FORM_MAX_FIELDS} fields.` };
  const fields: SecureFormField[] = [];
  for (const entry of list) {
    const field = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
    const id = typeof field.id === "string" ? field.id : "";
    const label = clean(field.label, LABEL_CHARS);
    const type = SECURE_FIELD_TYPES.find((candidate) => candidate === field.type);
    if (!SECURE_FIELD_ID.test(id) || !label || !type) {
      return { error: "Each field needs an id (lowercase letters, digits and _), a label, and a type: text, email, password or code." };
    }
    if (fields.some((existing) => existing.id === id)) return { error: `Field ids must be unique; ${id} appears twice.` };
    const autocomplete = field.autocomplete === undefined ? undefined : SECURE_FIELD_DETAILS.find((candidate) => candidate === field.autocomplete);
    if (field.autocomplete !== undefined && (!autocomplete || (type !== "text" && type !== "email"))) {
      return { error: `autocomplete goes on text or email fields, and is one of ${SECURE_FIELD_DETAILS.join(", ")}.` };
    }
    if (field.optional === true && type !== "text" && type !== "email") return { error: "Only text and email fields can be optional." };
    fields.push({ id, label, type, ...(autocomplete ? { autocomplete } : {}), ...(field.optional === true ? { optional: true } : {}) });
  }
  const plan = vaultFieldPlan(fields);
  const account = plan?.password && !plan.username ? clean(raw.account, 254) : "";
  if (account && !fullAccount(account)) return { error: "Use the full email or username, not a masked account. Omit account to reuse what the person entered, or ask for the username and password together." };
  return { title, host, fields, ...(account ? { account } : {}) };
}

export function parseSecureValues(fields: readonly SecureFormField[], raw: unknown): Map<string, string> | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "Fill in every field." };
  const entries = raw as Record<string, unknown>;
  if (Object.keys(entries).some((key) => !fields.some((field) => field.id === key))) {
    return { error: "This form changed. Close it and open it again." };
  }
  const values = new Map<string, string>();
  for (const field of fields) {
    const value = Object.hasOwn(entries, field.id) ? entries[field.id] : undefined;
    if (typeof value !== "string") return { error: "Fill in every field." };
    const typed = field.type === "password" ? value : value.trim();
    if (!typed && field.optional) continue;
    if (!typed) return { error: "Fill in every field." };
    if (typed.length > SECURE_VALUE_CHARS) return { error: `${field.label} is too long.` };
    if (!fitsOnOneLine(typed)) return { error: `${field.label} has characters that cannot be typed.` };
    values.set(field.id, typed);
  }
  return values;
}

interface VaultEntry {
  values: Map<string, string>;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

export class SecureFormVault {
  private readonly entries = new Map<string, VaultEntry>();
  private readonly onExpire: (key: string) => void;

  constructor(onExpire: (key: string) => void) {
    this.onExpire = onExpire;
  }

  hold(key: string, values: Map<string, string>, ttlMs: number): void {
    this.forget(key);
    this.entries.set(key, { values, expiresAt: Date.now() + ttlMs, timer: this.timer(key, ttlMs) });
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  value(key: string, field: string): string | undefined {
    return this.entries.get(key)?.values.get(field);
  }

  shorten(key: string, ttlMs: number): void {
    const entry = this.entries.get(key);
    if (!entry || entry.expiresAt <= Date.now() + ttlMs) return;
    clearTimeout(entry.timer);
    entry.expiresAt = Date.now() + ttlMs;
    entry.timer = this.timer(key, ttlMs);
  }

  forget(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.values.clear();
    this.entries.delete(key);
  }

  private timer(key: string, ttlMs: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.forget(key);
      this.onExpire(key);
    }, ttlMs);
    timer.unref?.();
    return timer;
  }
}

const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
const ADDRESS_BAR_MAX_BYTES = 65536;

export function secureFillCommand(input: { host: string; x: number; y: number; value: string; submit: boolean; fullSize?: boolean; label?: string; secret?: boolean }): string {
  const { host, x, y } = input;
  if (!Number.isInteger(x) || !Number.isInteger(y) || !/^[a-z0-9.-]+$/.test(host)) throw new RangeError("invalid secure fill target");
  const encoded = Buffer.from(input.value, "utf8").toString("base64");
  return scaled([
    `SX=${onScreen(x)}`,
    `SY=${onScreen(y)}`,
    "w=$(xdotool getactivewindow 2>/dev/null) || exit 3",
    'front() { [ "$(xdotool getactivewindow 2>/dev/null)" = "$w" ]; }',
    "c=$(xprop -id \"$w\" WM_CLASS 2>/dev/null | head -n 1)",
    "printf '%s\\n' \"$c\" | grep -qiE '\"(chromium|chromium-browser|google-chrome|chrome|firefox|firefox-esr|navigator)\"' || exit 4",
    "eval \"$(xdotool getwindowgeometry --shell \"$w\" 2>/dev/null | grep -E '^(X|Y|WIDTH|HEIGHT)=-?[0-9]+$')\"",
    `[ -n "$WIDTH" ] && [ "$SX" -ge "$X" ] && [ "$SX" -lt $((X + WIDTH)) ] && [ "$SY" -ge $((Y + ${SECURE_TOOLBAR_PX})) ] && [ "$SY" -lt $((Y + HEIGHT)) ] || exit 8`,
    "printf '' | xclip -selection clipboard",
    "xdotool key --clearmodifiers ctrl+l",
    "sleep 0.3",
    "xdotool key --clearmodifiers ctrl+c",
    "sleep 0.3",
    `u=$(xclip -o -selection clipboard 2>/dev/null | head -c ${ADDRESS_BAR_MAX_BYTES} | tr -d '\\r\\n')`,
    "printf '' | xclip -selection clipboard",
    "xdotool key --clearmodifiers Escape",
    "case \"$u\" in https://*) ;; http://*) exit 6;; *) exit 5;; esac",
    "h=${u#https://}; h=${h%%[/?#]*}; h=${h##*@}; h=${h%%:*}; h=$(printf %s \"$h\" | tr 'A-Z' 'a-z'); h=${h%.}",
    `case "$h" in ${quote(host)}|*.${quote(host)}) ;; *) printf 'HOST=%s\\n' "$h"; exit 7;; esac`,
    `{ ${pointerTo(x, y)}; } && xdotool click 1 || exit 9`,
    "sleep 0.2",
    "front || exit 10",
    ...secureFieldPageShell({ host, label: input.label ?? "", secret: input.secret === true }),
    "f=$(page look </dev/null)",
    "front || exit 10",
    'case "$f" in',
    "none) exit 13 ;;",
    "list)",
    "xdotool key --clearmodifiers Escape",
    `f=$(printf %s ${quote(encoded)} | page choose)`,
    'case "$f" in no-match) exit 14 ;; ambiguous) exit 15 ;; mismatch) f=list-mismatch ;; unchecked) f=list-unchecked ;; esac',
    ";;",
    "*)",
    "xdotool key --clearmodifiers ctrl+a",
    `printf %s ${quote(encoded)} | base64 -d | xclip -selection clipboard || exit 11`,
    "i=0",
    `until [ "$(xclip -o -selection clipboard 2>/dev/null | base64 | tr -d '\\n')" = ${quote(encoded)} ]; do i=$((i + 1)); [ "$i" -lt 5 ] || { printf '' | xclip -selection clipboard; exit 12; }; sleep 0.1; done`,
    "front || { printf '' | xclip -selection clipboard; exit 10; }",
    "xdotool key --clearmodifiers ctrl+v",
    "s=$?",
    "sleep 0.5",
    "printf '' | xclip -selection clipboard",
    "[ \"$s\" = 0 ] || exit 11",
    `if [ "$f" = box ]; then f=$(printf %s ${quote(encoded)} | page check); else f=unchecked; fi`,
    ";;",
    "esac",
    "printf 'FIELD=%s\\n' \"$f\"",
    ...(input.submit ? ['case "$f" in held|held-masked|chosen) sleep 0.2; if front; then xdotool key --clearmodifiers Return; else echo ENTER=withheld; fi ;; esac'] : []),
    "exit 0",
  ].join("\n"), input.fullSize);
}

const NOT_CONFIRMED = "Typing did not finish, so the field may be empty or partly filled. Take a screenshot to check the page.";
const NOTHING_TYPED: ReadonlySet<number> = new Set([3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15]);
const ASK_TAKEOVER = `ask with ${TAKEOVER_TOOL_WORDS}`;

export function secureFillProblem(exitCode: number | null, stdout: string, formHost: string, label = "the value"): string {
  switch (exitCode) {
    case 3:
      return "No window is active on the cloud computer, so nothing was typed. Take a screenshot and bring the browser to the front.";
    case 4:
      return "The active window is not the web browser, so nothing was typed. Bring the browser with the sign-in page to the front, then try again.";
    case 5:
      return `later.dog could not read the browser's address, so nothing was typed. If the sign-in is in a popup or an app window, ${ASK_TAKEOVER} instead.`;
    case 6:
      return "The page is not using HTTPS, so nothing was typed.";
    case 7: {
      const page = /^HOST=([a-z0-9.-]{1,253})$/m.exec(stdout)?.[1];
      return page
        ? `The browser is on ${page}, not ${formHost}, so nothing was typed. Go back to the sign-in page on ${formHost}; if ${page} is the right site, ask again with request_secure_form.`
        : `The browser is not on ${formHost}, so nothing was typed. Go back to the sign-in page on ${formHost}.`;
    }
    case 8:
      return "That point is not on the page area of the browser window, below its address bar, so nothing was typed. Take a screenshot and use the field's position.";
    case 9:
      return "The click on the field did not go through, so nothing was typed. Take a screenshot and try again.";
    case 10:
      return "Another window took focus after the click, so nothing was typed. Take a screenshot and try again.";
    case 12:
      return "The cloud computer's clipboard did not take the value, so nothing was typed. Call fill_secure_field again.";
    case 13:
      return `That point is not a box to type in or a list to choose from, so nothing was typed. Take a screenshot and use the box's own position. If the page draws its own drop-down, ${ASK_TAKEOVER}.`;
    case 14:
      return `The list at that point has no choice that matches ${label}, so nothing was typed or chosen. Check it is the right list; if it is, ${ASK_TAKEOVER}.`;
    case 15:
      return `More than one choice in the list at that point matches ${label}, so nothing was typed or chosen. To have the person pick it, ${ASK_TAKEOVER}.`;
    default:
      return NOT_CONFIRMED;
  }
}

export interface SecureFormDesk {
  open(input: SecureFormInput): { formId: string } | { error: string };
  field(formId: string, fieldId: string): { ok: true; id?: string; host: string; label: string; value: string; secret?: boolean } | { ok: false; text: string };
  typed(formId: string, fieldId: string, landed: boolean): { last: boolean };
  result(formId: string, result: SecureFormResult, said?: string): { ok: boolean; text: string };
}

export type SecureFillRun = (command: string) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; refused?: boolean; screenAttached?: boolean }>;

interface FieldSeen {
  landed: boolean;
  text(field: { label: string; host: string; submit: boolean }): string;
}

const pressed = (submit: boolean) => (submit ? " and pressed Enter" : "");
const unsent = (submit: boolean) => (submit ? " Enter was not pressed." : "");
const SUBMIT_YOURSELF = "press Enter or the page's button yourself";
const FOCUS_LOST_BEFORE_ENTER = `Another window took focus, so Enter was not pressed: bring the browser back to the front, check the page, then ${SUBMIT_YOURSELF}.`;
const MASKED_NOW = "That box now shows dots in place of what it holds.";
const boxHolds = (masked: boolean): FieldSeen => ({
  landed: true,
  text: ({ label, host, submit }) => `Typed ${label} into the page on ${host}${pressed(submit)}. The value was not given to you: do not read it off the page or repeat it.${masked ? ` ${MASKED_NOW}` : ""}`,
});
const boxDiffers = (masked: boolean): FieldSeen => ({
  landed: false,
  text: ({ label, host, submit }) => [
    `Pasted ${label} into the page on ${host}, but the box does not hold it as entered: the page may have cut or changed it, or that point is not a plain box. It is not marked as typed.${unsent(submit)}`,
    masked ? MASKED_NOW : "",
    "Take a screenshot and check the position.",
    masked ? "" : "If the page only rewrote its layout, carry on and report what the site does with secure_form_result.",
    `If the box cannot take it, ${ASK_TAKEOVER}.`,
  ].filter(Boolean).join(" "),
});
const UNCHECKED: FieldSeen = {
  landed: false,
  text: ({ label, host, submit }) => `Pasted ${label} into the page on ${host}, but later.dog could not check the box, so it may not be there.${unsent(submit)} Take a screenshot; if the box looks filled, ${submit ? `${SUBMIT_YOURSELF}, then` : "carry on and"} report what the site does with secure_form_result. If it is empty or wrong, try again or ${ASK_TAKEOVER}.`,
};
const FIELD_SEEN = new Map<string, FieldSeen>([
  ["held", boxHolds(false)],
  ["held-masked", boxHolds(true)],
  ["mismatch", boxDiffers(false)],
  ["mismatch-masked", boxDiffers(true)],
  ["chosen", { landed: true, text: ({ label, host, submit }) => `Chose ${label} in the list on ${host}${pressed(submit)}. The value was not given to you: do not read it off the page or repeat it.` }],
  ["list-mismatch", { landed: false, text: ({ label, host, submit }) => `The list on ${host} did not keep the choice for ${label}.${unsent(submit)} Take a screenshot; if it stays that way, ${ASK_TAKEOVER}.` }],
  ["list-unchecked", { landed: false, text: ({ label, host, submit }) => `later.dog tried to choose ${label} in the list on ${host} but could not check it.${unsent(submit)} Take a screenshot; ${submit ? `if the list shows the right choice, ${SUBMIT_YOURSELF}, then report what the site does with secure_form_result. If it is wrong` : "if the list is wrong"}, ${ASK_TAKEOVER}.` }],
]);

export async function fillSecureField(args: Record<string, unknown>, desk: SecureFormDesk, run: SecureFillRun, fullSize = false): Promise<{ ok: boolean; text: string }> {
  const formId = String(args.form_id ?? "");
  const field = String(args.field_id ?? "");
  const x = Number(args.x);
  const y = Number(args.y);
  if (!Number.isInteger(x) || !Number.isInteger(y)) return { ok: false, text: "x and y must be whole pixel positions on the screenshot." };
  const submit = args.submit === true;
  const slot = desk.field(formId, field);
  if (!slot.ok) return { ok: false, text: slot.text };
  const id = slot.id ?? field;
  let result: Awaited<ReturnType<SecureFillRun>>;
  try {
    result = await run(secureFillCommand({ host: slot.host, x, y, value: slot.value, submit, fullSize, label: slot.label, secret: slot.secret }));
  } catch {
    desk.typed(formId, id, false);
    return { ok: false, text: NOT_CONFIRMED };
  }
  if (!result.ok || result.exitCode !== 0) {
    if (!result.refused && !NOTHING_TYPED.has(result.exitCode ?? -1)) desk.typed(formId, id, false);
    return { ok: false, text: secureFillProblem(result.exitCode, result.stdout, slot.host, slot.label) };
  }
  const word = /^FIELD=([a-z-]+)$/m.exec(result.stdout)?.[1] ?? "";
  if (word === "chosen-type") {
    return { ok: true, text: `Chose the card type that matches ${slot.label} in the list on ${slot.host}. Only the list changed: type the number into its own box.${unsent(submit)}` };
  }
  const seen = FIELD_SEEN.get(word) ?? UNCHECKED;
  const { last } = desk.typed(formId, id, seen.landed);
  const withheld = /^ENTER=withheld$/m.test(result.stdout);
  const report = result.screenAttached ? "When you know what the site did, tell later.dog with secure_form_result." : "Take a screenshot to check the page, then tell later.dog what the site did with secure_form_result.";
  const next = !seen.landed ? "" : last ? `Every field in this form is now typed. ${report}` : result.screenAttached ? "" : "Take a screenshot to check the page.";
  const said = seen.text({ label: slot.label, host: slot.host, submit: submit && !withheld });
  return { ok: seen.landed, text: [said, withheld ? FOCUS_LOST_BEFORE_ENTER : "", next].filter(Boolean).join(" ") };
}

export function secureFormRequestedText(formId: string): string {
  return [
    `The person now sees a Secure Form card (form_id ${JSON.stringify(formId)}).`,
    "End this turn now with one short, friendly line, for example: \"Tap Open, fill in your details, then tap Continue.\"",
    "Never ask for passwords or codes in chat.",
    "later.dog wakes you when they press Continue; then type each value with fill_secure_field.",
  ].join(" ");
}

export function secureFormResumePrompt(card: SecureFormCardData, formId: string, again = false): string {
  const fields = card.fields.filter((field) => !field.filled).map((field) => `${field.id} (${field.label})`).join(", ");
  const empty = card.fields.filter((field) => field.filled).map((field) => field.label);
  return [
    `later.dog secure form update: the person filled in ${JSON.stringify(card.title)} for ${card.host}${again ? " again, after the site turned down the last try" : ""}.`,
    `Take a screenshot, then call fill_secure_field with form_id ${JSON.stringify(formId)} for each field: ${fields}.`,
    empty.length ? `They left ${empty.join(", ")} empty: leave ${empty.length === 1 ? "that box" : "those boxes"} on the page as ${empty.length === 1 ? "it is" : "they are"}.` : "",
    "Give the x, y of each field on the page, drop-down lists included; later.dog checks the site, clicks there, types or chooses the value and looks at what landed. The values are never given to you: do not read them off the page or repeat them.",
    "Set submit to true on the last field of each step, then take a screenshot to check the result.",
    `Then call secure_form_result with form_id ${JSON.stringify(formId)}: signed_in, next_step, or rejected with what the site said.`,
    "If the site then asks for something new, such as a verification code, ask with request_secure_form again. Never ask for these details in chat.",
  ].filter(Boolean).join(" ");
}

export function secureFormNotNowPrompt(card: Pick<SecureFormCardData, "title" | "host">): string {
  return [
    `later.dog secure form update: the person tapped Not now on ${JSON.stringify(card.title)} for ${card.host}, so that form is closed.`,
    "Carry on with whatever doesn't need it, and say in one short line what waits on it.",
    "Don't ask for it again unless they bring it up.",
  ].join(" ");
}

export function secureFormClosedText(status: SecureFormSetAside): string {
  return status === "dismissed"
    ? "The person tapped Not now on this form, so it is closed and there is nothing to type. Don't ask again unless they bring it up."
    : "The person answered in chat instead of filling this form, so it is closed. Go by what they said; ask again with request_secure_form only if it is still needed.";
}

const isSetAside = (status: SecureFormStatus): status is SecureFormSetAside => status === "dismissed" || status === "replied";

function closedError(status: SecureFormStatus): string {
  if (status === "superseded") return "A newer form replaced this one.";
  if (isSetAside(status)) return "This form was closed. Ask your dog for a new one.";
  return "This form was already sent.";
}

export function secureFormMessageText(card: Pick<SecureFormCardData, "title" | "host">): string {
  return `Secure Form: ${card.title} (${card.host})`;
}

export function secureFormRetryText(card: Pick<SecureFormCardData, "title" | "host">): string {
  return `That sign-in didn't work: ${card.title} (${card.host})`;
}

export interface SecureFormMessage {
  id: string;
  kind: string;
  from?: { botId?: string };
  secureForm?: SecureFormCardData;
}

export interface SecureFormSavedLogins {
  matching(host: string): readonly VaultLogin[];
  credentials(id: string): { site: string; username: string; password: string } | null;
  addDetails?(details: VaultDetails): void;
  save(input: { site: string; username: string; password: string }, options?: { worked?: boolean }): void;
  worked?(id: string): void;
}

export interface SecureFormHost {
  inThread(botId: string, threadId: string): { group: boolean } | null;
  messages(threadId: string): readonly SecureFormMessage[];
  append(botId: string, threadId: string, card: SecureFormCardData, options?: { quiet?: boolean }): string;
  patch(threadId: string, messageId: string, card: SecureFormCardData): void;
  resume(entry: { botId: string; threadId: string; messageId: string; prompt: string }): void;
  alert?(botId: string, threadId: string, card: SecureFormCardData): void;
  savedLogins?: SecureFormSavedLogins;
}

export type SecureFormSubmit =
  | { ok: true; card: SecureFormCardData; saved?: boolean }
  | { ok: false; status: 400 | 404 | 409; error: string };

interface LoginToSave {
  site: string;
  username: string;
  password: string;
}

interface Attempt {
  botId: string;
  threadId: string;
  messageId: string;
  site: string | null;
  username?: string;
  usernameFromPerson?: true;
  login?: string;
  saveChoice?: boolean;
  save?: LoginToSave;
  timer: ReturnType<typeof setTimeout>;
}

const formKey = (threadId: string, messageId: string) => `${threadId}:${messageId}`;

function fieldNamed(fields: readonly SecureFormField[], asked: string): SecureFormField | undefined {
  const byId = fields.find((field) => field.id === asked);
  if (byId) return byId;
  const spoken = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();
  const labelled = fields.filter((field) => spoken(field.label) === spoken(asked));
  return labelled.length === 1 ? labelled[0] : undefined;
}
export const asksForPassword = (fields: readonly Pick<SecureFormField, "type">[]) => fields.some((field) => field.type === "password");
const bareField = (field: SecureFormField): SecureFormField => ({
  id: field.id,
  label: field.label,
  type: field.type,
  ...(field.autocomplete ? { autocomplete: field.autocomplete } : {}),
  ...(field.optional ? { optional: true } : {}),
});

function loginValues(plan: VaultFieldPlan, login: { username: string; password: string }): Map<string, string> | null {
  const values = new Map<string, string>();
  if (plan.username) {
    if (!login.username) return null;
    values.set(plan.username, login.username);
  }
  if (plan.password) values.set(plan.password, login.password);
  return values;
}

export class SecureForms {
  private readonly vault = new SecureFormVault((key) => this.expire(key));
  private readonly sent = new Map<string, { botId: string; threadId: string; messageId: string }>();
  private readonly typings = new Map<string, Map<string, number>>();
  private readonly attempts = new Map<string, Attempt>();
  private readonly host: SecureFormHost;
  private readonly now: () => number;

  constructor(host: SecureFormHost, now: () => number = Date.now) {
    this.host = host;
    this.now = now;
  }

  desk(botId: string, threadId: string): SecureFormDesk {
    return {
      open: (input) => this.open(botId, threadId, input),
      field: (formId, field) => this.field(botId, threadId, formId, field),
      typed: (formId, field, landed) => this.typed(botId, threadId, formId, field, landed),
      result: (formId, result, said) => this.result(botId, threadId, formId, result, said),
    };
  }

  submit(botId: string, threadId: string, messageId: string, raw: unknown, options: { save?: boolean; saveChoice?: boolean } = {}): SecureFormSubmit {
    const card = this.openCard(botId, threadId, messageId);
    if ("error" in card) return card;
    const values = parseSecureValues(card.fields, raw);
    if (!(values instanceof Map)) return { ok: false, status: 400, error: values.error };
    if (asksForDetails(card.fields)) {
      const saved = options.save ? this.saveDetails(card, values) : undefined;
      return { ok: true, card: this.send(botId, threadId, messageId, card, values), ...(saved === undefined ? {} : { saved }) };
    }
    const canSave = savesAsLogin(card.fields, card.account);
    const saveChoice = canSave && typeof options.saveChoice === "boolean" ? options.saveChoice : undefined;
    const wantsSave = saveChoice !== undefined ? saveChoice : options.save === true;
    const save = wantsSave ? this.loginToSave(card, values) : null;
    return { ok: true, card: this.send(botId, threadId, messageId, card, values, undefined, save, saveChoice), ...(wantsSave && !save ? { saved: false } : {}) };
  }

  useSaved(botId: string, threadId: string, messageId: string, choice: { login: string; always?: boolean }): SecureFormSubmit {
    const card = this.openCard(botId, threadId, messageId);
    if ("error" in card) return card;
    const vault = this.host.savedLogins;
    const plan = vaultFieldPlan(card.fields);
    if (!vault || !plan) return { ok: false, status: 400, error: "A saved login can't fill this form." };
    if (!vault.matching(card.host).some((login) => login.id === choice.login)) {
      return { ok: false, status: 404, error: `That login isn't saved for ${card.host}.` };
    }
    const login = vault.credentials(choice.login);
    if (!login || vaultSite(card.host) !== login.site) return { ok: false, status: 404, error: "That login is no longer in your vault." };
    const values = loginValues(plan, login);
    if (!values) return { ok: false, status: 400, error: "That saved login has no username to type here." };
    return { ok: true, card: this.send(botId, threadId, messageId, card, values, { username: login.username, login: choice.login }) };
  }

  dismiss(botId: string, threadId: string, messageId: string): SecureFormSubmit {
    const card = this.find(botId, threadId, messageId);
    if (!card) return { ok: false, status: 404, error: "This form is no longer available." };
    if (card.status === "dismissed") return { ok: true, card };
    if (card.status !== "open") return { ok: false, status: 409, error: closedError(card.status) };
    const next = this.setAside(threadId, messageId, card, "dismissed");
    this.host.resume({ botId, threadId, messageId, prompt: secureFormNotNowPrompt(card) });
    return { ok: true, card: next };
  }

  answeredInChat(botId: string, threadId: string): number {
    const owner = this.host.inThread(botId, threadId);
    if (!owner) return 0;
    let closed = 0;
    for (const message of this.host.messages(threadId)) {
      const card = message.kind === "secret" ? message.secureForm : undefined;
      if (card?.status !== "open" || (owner.group && message.from?.botId !== botId)) continue;
      this.setAside(threadId, message.id, card, "replied");
      closed += 1;
    }
    return closed;
  }

  answeredEarlier(botId: string, threadId: string, messageIds: readonly string[]): number {
    const owner = this.host.inThread(botId, threadId);
    if (!owner || owner.group) return 0;
    let closed = 0;
    for (const messageId of messageIds) {
      const card = this.find(botId, threadId, messageId);
      if (card?.status !== "open") continue;
      this.setAside(threadId, messageId, card, "replied");
      closed += 1;
    }
    return closed;
  }

  private setAside(threadId: string, messageId: string, card: SecureFormCardData, status: SecureFormSetAside): SecureFormCardData {
    const key = formKey(threadId, messageId);
    this.drop(key);
    this.forgetAttempt(key);
    const saveChoice = card.saveChoice ?? (card.tried?.save === false ? false : undefined);
    const next: SecureFormCardData = {
      title: card.title,
      host: card.host,
      ...(card.account ? { account: card.account } : {}),
      fields: card.fields.map(bareField),
      status,
      ...(saveChoice !== undefined ? { saveChoice } : {}),
      ...(card.tried ? { tried: card.tried } : {}),
    };
    this.host.patch(threadId, messageId, next);
    return next;
  }

  private openCard(botId: string, threadId: string, messageId: string): SecureFormCardData | { ok: false; status: 404 | 409; error: string } {
    const card = this.find(botId, threadId, messageId);
    if (!card) return { ok: false, status: 404, error: "This form is no longer available." };
    if (card.status !== "open") return { ok: false, status: 409, error: closedError(card.status) };
    return card;
  }

  private send(botId: string, threadId: string, messageId: string, card: SecureFormCardData, values: Map<string, string>, saved?: { username: string; login: string }, save?: LoginToSave | null, saveChoice?: boolean): SecureFormCardData {
    this.hold(botId, threadId, messageId, values);
    const plan = vaultFieldPlan(card.fields);
    const typed = plan?.username ? values.get(plan.username) : undefined;
    const kept = card.tried?.usernameFromPerson ? card.tried.username : undefined;
    const username = saved?.username ?? typed ?? kept ?? (plan?.password ? card.account : undefined);
    const usernameFromPerson = Boolean(fullAccount(username) && (saved || typed || kept || (save && saveChoice === true)));
    const explicit = saveChoice ?? card.saveChoice ?? (card.tried?.save === false ? false : undefined);
    const choice = explicit === true && !usernameFromPerson ? undefined : explicit;
    this.remember({ botId, threadId, messageId, site: vaultSite(card.host), ...(username ? { username } : {}), ...(usernameFromPerson ? { usernameFromPerson: true } : {}), ...(saved ? { login: saved.login } : {}), ...(choice !== undefined ? { saveChoice: choice } : {}), ...(save ? { save } : {}) });
    const next = this.sending(card.account && username ? { ...card, account: username } : card, saved, values, Boolean(save), choice);
    this.host.patch(threadId, messageId, next);
    this.host.resume({ botId, threadId, messageId, prompt: secureFormResumePrompt(next, messageId, card.tried?.rejected === true) });
    return next;
  }

  private remember(attempt: Omit<Attempt, "timer">): void {
    const key = formKey(attempt.threadId, attempt.messageId);
    this.forgetAttempt(key);
    const timer = setTimeout(() => this.attemptLapsed(key), SECURE_FORM_TTL_MS);
    timer.unref?.();
    this.attempts.set(key, { ...attempt, timer });
  }

  private forgetAttempt(key: string): Attempt | undefined {
    const attempt = this.attempts.get(key);
    if (!attempt) return undefined;
    clearTimeout(attempt.timer);
    this.attempts.delete(key);
    return attempt;
  }

  private attemptLapsed(key: string): void {
    const attempt = this.forgetAttempt(key);
    if (!attempt?.save) return;
    const card = this.find(attempt.botId, attempt.threadId, attempt.messageId);
    if (card?.vault === "pending") this.host.patch(attempt.threadId, attempt.messageId, { ...card, vault: "unsure" });
  }

  private loginToSave(card: SecureFormCardData, values: Map<string, string>): LoginToSave | null {
    const plan = vaultFieldPlan(card.fields);
    if (!this.host.savedLogins || !plan?.password || !savesAsLogin(card.fields, card.account)) return null;
    const username = fullAccount((plan.username ? values.get(plan.username) : undefined) ?? (card.tried?.usernameFromPerson ? card.tried.username : undefined) ?? card.account);
    const password = values.get(plan.password);
    return username && password ? { site: card.host, username, password } : null;
  }

  private result(botId: string, threadId: string, formId: string, result: SecureFormResult, said?: string): { ok: boolean; text: string } {
    const card = this.find(botId, threadId, formId);
    if (!card) return { ok: false, text: "There is no Secure Form with that form_id in this conversation. Use the form_id from request_secure_form." };
    if (card.status === "superseded") return { ok: false, text: "A newer Secure Form replaced this one. Use the newest form_id." };
    if (isSetAside(card.status)) return { ok: false, text: secureFormClosedText(card.status) };
    if (card.status === "open") {
      return { ok: false, text: card.tried?.rejected ? "The person already has this form again. End your turn; later.dog wakes you when they press Continue." : "The person has not filled in this form yet. End your turn; later.dog wakes you when they press Continue." };
    }
    if (result === "rejected") return this.reopen(botId, threadId, formId, card, clean(said, SECURE_SITE_SAID_CHARS));
    const kept = this.confirm(botId, threadId, vaultSite(card.host), result === "signed_in");
    for (const [messageId, state] of kept) {
      if (messageId === formId) continue;
      const other = this.find(botId, threadId, messageId);
      if (other) this.host.patch(threadId, messageId, { ...other, vault: state });
    }
    const vault = kept.get(formId) ?? (card.vault === "pending" ? "unsure" : card.vault);
    const key = formKey(threadId, formId);
    const tries = this.typings.get(key);
    const settled = card.status === "sending" && card.fields.every((field) => field.filled || tries?.has(field.id));
    if (settled) this.vault.shorten(key, SECURE_FORM_AFTER_FILLED_MS);
    this.host.patch(threadId, formId, {
      ...card,
      ...(settled ? { status: "filled" as const, fields: card.fields.map((field) => ({ ...field, filled: true })) } : {}),
      outcome: result === "signed_in" ? "signed-in" : "next-step",
      ...(vault ? { vault } : {}),
    });
    const savedNote = [...kept.values()].includes("saved") ? " The login is now saved in the person's vault." : "";
    return {
      ok: true,
      text: result === "signed_in"
        ? `Noted: signed in on ${card.host}.${savedNote} Carry on with the task.`
        : `Noted: ${card.host} took the details.${savedNote} If it asks for a code or another step, ask for only that with request_secure_form.`,
    };
  }

  private confirm(botId: string, threadId: string, site: string | null, final: boolean): Map<string, SecureFormVaultState> {
    const kept = new Map<string, SecureFormVaultState>();
    const vault = this.host.savedLogins;
    for (const [key, attempt] of this.attempts) {
      if (attempt.threadId !== threadId || attempt.botId !== botId || attempt.site !== site) continue;
      if (final || (!attempt.username && attempt.saveChoice === undefined)) this.forgetAttempt(key);
      if (attempt.login) {
        try {
          vault?.worked?.(attempt.login);
        } catch {}
      }
      delete attempt.login;
      const save = attempt.save;
      delete attempt.save;
      if (!save) continue;
      try {
        if (!vault) throw new Error("no vault");
        vault.save(save, { worked: true });
        kept.set(attempt.messageId, "saved");
      } catch {
        kept.set(attempt.messageId, "unsure");
      }
    }
    return kept;
  }

  private reopen(botId: string, threadId: string, formId: string, card: SecureFormCardData, said: string): { ok: boolean; text: string } {
    const key = formKey(threadId, formId);
    const attempt = this.forgetAttempt(key);
    this.drop(key);
    const username = attempt?.username ?? card.saved?.username ?? card.account;
    const login = attempt?.login ?? card.saved?.login;
    const saveChoice = attempt?.saveChoice ?? card.saveChoice;
    const triedSave = saveChoice !== undefined
      ? saveChoice
      : card.tried?.save !== undefined
        ? card.tried.save
        : attempt?.save || card.vault === "pending"
          ? true
          : undefined;
    const tried: SecureFormTry = {
      ...(username ? { username } : {}),
      ...(attempt?.usernameFromPerson || card.tried?.usernameFromPerson ? { usernameFromPerson: true } : {}),
      ...(login ? { login } : {}),
      ...(triedSave !== undefined ? { save: triedSave } : {}),
      rejected: true,
      ...(said ? { said } : {}),
    };
    const next: SecureFormCardData = { title: card.title, host: card.host, ...(card.account ? { account: card.account } : {}), fields: card.fields.map(bareField), status: "open", ...(card.until !== undefined ? { until: card.until } : {}), ...(saveChoice !== undefined ? { saveChoice } : {}), tried };
    this.host.patch(threadId, formId, next);
    this.host.alert?.(botId, threadId, next);
    return {
      ok: true,
      text: "The person gets this form back, with what the site said and the username kept. Nothing was saved to their vault. End your turn now with one short, friendly line, for example: \"That didn't work. Check the password and tap Try again.\" later.dog wakes you when they send it again; then type each value again with fill_secure_field.",
    };
  }

  private hold(botId: string, threadId: string, messageId: string, values: Map<string, string>): void {
    const key = formKey(threadId, messageId);
    this.vault.hold(key, values, SECURE_FORM_TTL_MS);
    this.sent.set(key, { botId, threadId, messageId });
    this.typings.delete(key);
  }

  private sending(card: SecureFormCardData, saved?: { username: string; login: string }, values?: ReadonlyMap<string, string>, saving = false, saveChoice?: boolean): SecureFormCardData {
    const fields = card.fields.map((field) => (values && field.optional && !values.has(field.id) ? { ...bareField(field), filled: true } : bareField(field)));
    return { title: card.title, host: card.host, ...(card.account ? { account: card.account } : {}), fields, status: "sending", until: this.now() + SECURE_FORM_TTL_MS, ...(saved ? { saved } : {}), ...(saving ? { vault: "pending" as const } : {}), ...(saveChoice !== undefined ? { saveChoice } : {}) };
  }

  private saveDetails(card: SecureFormCardData, values: Map<string, string>): boolean {
    const details = detailsFromForm(card.fields, values);
    if (!this.host.savedLogins?.addDetails || !Object.keys(details).length) return false;
    try {
      this.host.savedLogins.addDetails(details);
      return true;
    } catch {
      return false;
    }
  }

  private find(botId: string, threadId: string, messageId: string): SecureFormCardData | null {
    const owner = this.host.inThread(botId, threadId);
    if (!owner) return null;
    const message = this.host.messages(threadId).find((candidate) => candidate.id === messageId);
    if (message?.kind !== "secret" || !message.secureForm) return null;
    if (owner.group && message.from?.botId !== botId) return null;
    return message.secureForm;
  }

  private drop(key: string): void {
    this.vault.forget(key);
    this.sent.delete(key);
    this.typings.delete(key);
  }

  private open(botId: string, threadId: string, input: SecureFormInput): { formId: string } | { error: string } {
    const owner = this.host.inThread(botId, threadId);
    if (!owner) return { error: "This conversation is not available for a Secure Form." };
    const plan = vaultFieldPlan(input.fields);
    const tried = plan?.password ? this.carryOver(botId, threadId, vaultSite(input.host)) : undefined;
    const account = plan?.password && !plan.username
      ? (tried?.usernameFromPerson ? fullAccount(tried.username) ?? fullAccount(input.account) : fullAccount(input.account)) ?? undefined
      : undefined;
    for (const message of this.host.messages(threadId)) {
      const card = message.kind === "secret" ? message.secureForm : undefined;
      if (!card || !isOpenSecureForm(card.status) || (owner.group && message.from?.botId !== botId)) continue;
      const key = formKey(threadId, message.id);
      this.drop(key);
      this.forgetAttempt(key);
      this.host.patch(threadId, message.id, { ...card, status: "superseded", ...(card.vault === "pending" ? { vault: "unsure" as const } : {}) });
    }
    const card: SecureFormCardData = { title: input.title, host: input.host, ...(account ? { account } : {}), fields: input.fields.map(bareField), status: "open", ...(tried ? { tried } : {}) };
    return { formId: this.host.append(botId, threadId, card) };
  }

  private carryOver(botId: string, threadId: string, site: string | null): SecureFormTry | undefined {
    const latestChoice = [...this.host.messages(threadId)].reverse().find((message) => {
      const card = message.kind === "secret" ? message.secureForm : undefined;
      return (!message.from?.botId || message.from.botId === botId) && card?.saveChoice !== undefined && vaultSite(card.host) === site;
    });
    let tried: SecureFormTry | undefined = latestChoice?.secureForm?.saveChoice === false ? { save: false } : undefined;
    for (const [key, attempt] of this.attempts) {
      if (attempt.threadId !== threadId || attempt.botId !== botId || attempt.site !== site) continue;
      this.forgetAttempt(key);
      this.drop(key);
      const save = attempt.saveChoice !== undefined ? attempt.saveChoice : attempt.save ? true : tried?.save;
      if (attempt.username || attempt.login || save !== undefined) {
        const person = attempt.usernameFromPerson || !tried?.usernameFromPerson ? attempt : tried;
        tried = { ...(person?.username ? { username: person.username } : {}), ...(person?.usernameFromPerson ? { usernameFromPerson: true } : {}), ...(attempt.login ? { login: attempt.login } : {}), ...(save !== undefined ? { save } : {}) };
      }
      const card = this.find(attempt.botId, attempt.threadId, attempt.messageId);
      if (card?.vault === "pending") {
        const rest = { ...card };
        delete rest.vault;
        this.host.patch(threadId, attempt.messageId, rest);
      }
    }
    return tried && Object.keys(tried).length ? tried : undefined;
  }

  private field(botId: string, threadId: string, formId: string, asked: string): ReturnType<SecureFormDesk["field"]> {
    const card = this.find(botId, threadId, formId);
    if (!card) return { ok: false, text: "There is no Secure Form with that form_id in this conversation. Use the form_id from request_secure_form." };
    if (card.status === "open") return { ok: false, text: "The person has not filled in this form yet. End your turn; later.dog wakes you when they press Continue." };
    if (card.status === "superseded") return { ok: false, text: "A newer Secure Form replaced this one. Use the newest form_id." };
    if (isSetAside(card.status)) return { ok: false, text: secureFormClosedText(card.status) };
    const entry = fieldNamed(card.fields, asked);
    if (!entry) return { ok: false, text: `This form has no field ${JSON.stringify(asked)}. Its fields are ${card.fields.map((candidate) => candidate.id).join(", ")}.` };
    const key = formKey(threadId, formId);
    const value = this.vault.value(key, entry.id);
    if (value === undefined && entry.optional && entry.filled && this.vault.has(key)) {
      return { ok: false, text: `${entry.label} was left empty, so there is nothing to type: leave that box on the page as it is.` };
    }
    if (value === undefined) {
      if (card.status === "sending") this.host.patch(threadId, formId, { ...card, status: "expired" });
      return { ok: false, text: "The details from this form were cleared. If they are still needed, ask again with request_secure_form." };
    }
    if ((this.typings.get(key)?.get(entry.id) ?? 0) >= SECURE_FIELD_MAX_TYPINGS) {
      return { ok: false, text: `${entry.label} was already tried ${SECURE_FIELD_MAX_TYPINGS} times. If it is still needed, ask again with request_secure_form.` };
    }
    return { ok: true, id: entry.id, host: card.host, label: entry.label, value, secret: entry.type === "password" };
  }

  private typed(botId: string, threadId: string, formId: string, field: string, landed: boolean): { last: boolean } {
    const key = formKey(threadId, formId);
    const counts = this.typings.get(key) ?? new Map<string, number>();
    counts.set(field, (counts.get(field) ?? 0) + 1);
    this.typings.set(key, counts);
    const card = this.find(botId, threadId, formId);
    if (!card || card.status !== "sending") return { last: false };
    const fields = card.fields.map((candidate) => (candidate.id !== field ? candidate : landed ? { ...candidate, filled: true } : bareField(candidate)));
    const last = fields.every((candidate) => candidate.filled);
    if (last) this.vault.shorten(key, SECURE_FORM_AFTER_FILLED_MS);
    this.host.patch(threadId, formId, { ...card, fields, status: last ? "filled" : "sending" });
    return { last };
  }

  private expire(key: string): void {
    const owner = this.sent.get(key);
    this.sent.delete(key);
    this.typings.delete(key);
    if (!owner) return;
    const card = this.find(owner.botId, owner.threadId, owner.messageId);
    if (card?.status === "sending") this.host.patch(owner.threadId, owner.messageId, { ...card, status: "expired" });
  }
}
