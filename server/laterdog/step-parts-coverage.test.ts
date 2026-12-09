import { describe, expect, it } from "vitest";
import { toolDetailPreview } from "../tool-summary.ts";
import { stepInputPart, stepOutputPart, stepPartShown, type StepPart } from "../../shared/step-parts.ts";
import { stepOutcome } from "./step-subject.ts";

const CALLS: Array<[tool: string, input: Record<string, unknown>]> = [
  ["Bash", { command: "pnpm test -- OrderForm", description: "Run the order form tests", timeout: 120_000 }],
  ["Read", { file_path: "/work/src/OrderForm.tsx", offset: 10, limit: 40 }],
  ["Edit", { file_path: "/work/src/OrderForm.tsx", old_string: "const total = subtotal;", new_string: "const total = subtotal + tax;", replace_all: false }],
  ["Write", { file_path: "/work/notes.md", content: "Line one\nLine two" }],
  ["Grep", { pattern: "subtotal", path: "src", glob: "*.tsx", output_mode: "content", "-n": true, head_limit: 20 }],
  ["Glob", { pattern: "src/**/*.tsx", path: "/work" }],
  ["WebFetch", { url: "https://example.com/pricing", prompt: "What does the team plan cost?" }],
  ["WebSearch", { query: "order form tax rules", mode: "auto" }],
  ["Agent", { description: "Review the order form", prompt: "Read src and list risks", subagent_type: "general-purpose", run_in_background: true }],
  ["SendMessage", { to: "Taffy", summary: "Form fixed", message: "The order form is fixed" }],
  ["mcp__agents__folder", { action: "read", path: "src/OrderForm.tsx" }],
  ["mcp__agents__folder", { action: "edit", path: "src/OrderForm.tsx", old_text: "a + b", new_text: "a + b + tax" }],
  ["mcp__agents__run_on_computer", { command: "pnpm build", outputs: "remote" }],
  ["mcp__agents__attach_file", { path: "out/order-form-report.pdf" }],
  ["mcp__agents__session_search", { query: "tax", since: "2026-12-01", bot: "Pepper", limit: 5 }],
  ["mcp__computer__exec", { command: "curl -s https://example.com | head -3" }],
  ["mcp__computer__click", { x: 120, y: 300 }],
  ["mcp__computer__zoom", { x: 0, y: 0, width: 640, height: 400 }],
  ["mcp__computer__open_url", { url: "https://example.com" }],
  ["mcp__computer__request_secure_form", { title: "Sign in to the shop", site: "shop.example", fields: [{ name: "email", label: "Email" }] }],
  ["mcp__dog__ask_user", { question: "Ship it?", choices: ["Yes", "Not now"] }],
  ["mcp__github__create_issue", { owner: "pepper-shop", repo: "order-form", title: "Total skips tax", body: "Steps:\n1. Add an item", labels: ["bug"] }],
  ["mcp__composio__GMAIL_SEND_EMAIL", { recipient_email: "sam@example.com", subject: "Report", body: "Attached", is_html: false }],
  ["shared_computer", { action: "read_file", path: "notes/today.md" }],
];
const SAYS_NOTHING: Array<[tool: string, input: Record<string, unknown>]> = [
  ["mcp__agents__session_read", { thread_id: "t-1", message_id: "m-1" }],
  ["mcp__computer__screenshot", {}],
];
const CODEX_INPUTS = [
  JSON.stringify({ type: "search", query: "order form tax rules" }),
  JSON.stringify({ type: "openPage", url: "https://example.com/tax" }),
  JSON.stringify({ owner: "pepper-shop", repo: "order-form", issue_number: 42 }),
];

const page = (part: StepPart) => [part.text, ...part.facts.flatMap(fact => [fact.name, fact.value])].join("\n");
const rawKeys = (input: Record<string, unknown>) => Object.keys(input).filter(key => /_|[a-z][A-Z]/.test(key));

function expectPlain(part: StepPart, input: Record<string, unknown>) {
  const text = page(part);
  expect(text).not.toMatch(/[{}"]/);
  for (const key of rawKeys(input)) expect(text).not.toContain(key);
}

describe("every recorded step reads without braces, quotes or key names", () => {
  it.each(CALLS)("%s says what it was given in plain words", (_tool, input) => {
    const part = stepInputPart(toolDetailPreview(input));
    expect(stepPartShown(part)).toBe(true);
    expectPlain(part, input);
    expectPlain(stepInputPart(JSON.stringify(input)), input);
  });

  it.each(SAYS_NOTHING)("%s shows no input when nothing in it means anything to a person", (_tool, input) => {
    expect(stepPartShown(stepInputPart(toolDetailPreview(input)))).toBe(false);
  });

  it.each(CODEX_INPUTS)("a Codex step given %s reads in plain words", raw => {
    expectPlain(stepInputPart(raw), JSON.parse(raw) as Record<string, unknown>);
  });

  it.each(CALLS)("%s says what came back in plain words", (tool, input) => {
    const outcome = stepOutcome(tool, input);
    const answer = { status: "ok", item_count: 3, html_url: "https://example.com/42", request_id: "r-9" };
    const content = outcome === "command" ? "built in 4.1s" : JSON.stringify(answer);
    const part = stepOutputPart(toolDetailPreview([{ type: "text", text: content }, { type: "image", data: "aGk=", mimeType: "image/png" }]), outcome);
    expect(stepPartShown(part)).toBe(true);
    expectPlain(part, answer);
  });
});
