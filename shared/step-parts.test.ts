import { describe, expect, it } from "vitest";
import { stepInputPart, stepOutputPart, stepPartCopy, stepPartShown, type StepPart } from "./step-parts.ts";

const pretty = (value: unknown) => JSON.stringify(value, null, 2);
const shown = (part: StepPart) => [part.text, ...part.facts.map(fact => `${fact.name}: ${fact.value}`)].filter(Boolean);

describe("a step's input reads as a person would type it", () => {
  it("puts the command line in the block and leaves out what says nothing", () => {
    expect(stepInputPart(pretty({ command: "pnpm build", outputs: "remote" }))).toEqual({ text: "pnpm build", facts: [], shortened: false });
    expect(shown(stepInputPart(pretty({ command: "pnpm test", description: "Run the tests", timeout: 120000, run_in_background: false })))).toEqual(["pnpm test"]);
  });

  it("names the rest in plain words under the line", () => {
    expect(shown(stepInputPart(pretty({ action: "edit", path: "src/a.ts", old_text: "a", new_text: "b" })))).toEqual(["src/a.ts", "Find: a", "Replace with: b"]);
    expect(shown(stepInputPart(pretty({ pattern: "TODO", path: "src", glob: "*.ts", output_mode: "content", "-n": true })))).toEqual(["TODO", "In: src", "Files: *.ts"]);
    expect(shown(stepInputPart(pretty({ file_path: "notes.md", offset: 40, limit: 20 })))).toEqual(["notes.md", "From line: 40", "At most: 20"]);
    expect(shown(stepInputPart(pretty({ file_path: "notes.md", offset: 1, limit: 40 })))).toEqual(["notes.md", "At most: 40"]);
    expect(shown(stepInputPart(pretty({ url: "https://example.com", prompt: "What is the price?" })))).toEqual(["https://example.com", "Asked: What is the price?"]);
  });

  it("keeps a long value as its own block", () => {
    const part = stepInputPart(pretty({ file_path: "a.ts", old_string: "one\ntwo", new_string: "one\nthree", replace_all: false }));
    expect(part.text).toBe("a.ts");
    expect(part.facts).toEqual([{ name: "Find", value: "one\ntwo", long: true }, { name: "Replace with", value: "one\nthree", long: true }]);
  });

  it("words a tool of another service by its own fields", () => {
    const part = stepInputPart(JSON.stringify({ owner: "pepper-shop", repo: "order-form", title: "Total skips tax", body: "Steps:\n1. Add an item", labels: ["bug", "ui"], dryRun: false }));
    expect(part.text).toBe("");
    expect(shown(part)).toEqual(["Owner: pepper-shop", "Repo: order-form", "Title: Total skips tax", "Body: Steps:\n1. Add an item", "Labels: bug, ui"]);
  });

  it("leaves out ids and switches that are off", () => {
    expect(stepPartShown(stepInputPart(pretty({ thread_id: "t-1", message_id: "m-1" })))).toBe(false);
    expect(shown(stepInputPart(pretty({ title: "Sign in", site: "shop.example", fields: [{ name: "email", label: "Email" }, { name: "code", label: "Code" }] })))).toEqual(["Title: Sign in", "Site: shop.example", "Fields: Email, Code"]);
    expect(shown(stepInputPart(pretty({ question: "Ship it?", choices: ["Yes", "Not now"] })))).toEqual(["Ship it?", "Choices: Yes, Not now"]);
  });

  it("reads a preview the home cut short, keeping what it holds", () => {
    const full = pretty({ file_path: "long.md", content: `${"word ".repeat(1_500)}end` });
    const part = stepInputPart(`${full.slice(0, 6_000)}\n[… preview shortened]`);
    expect(part.text).toBe("long.md");
    expect(part.facts[0]).toMatchObject({ name: "Text", long: true });
    expect(part.facts[0]!.value.startsWith("word word")).toBe(true);
    expect(part.shortened).toBe(true);
    expect(shown(stepInputPart("{\n  \"file_path\": \"a.md\",\n  \"con"))).toEqual(["a.md"]);
    expect(shown(stepInputPart("{\"command\":\"ls\",\"limit\":"))).toEqual(["ls"]);
  });

  it("leaves plain text as it is", () => {
    expect(stepInputPart("ls -la | head -3")).toEqual({ text: "ls -la | head -3", facts: [], shortened: false });
    expect(stepInputPart("{ echo a; } | cat").text).toBe("{ echo a; } | cat");
    expect(stepInputPart("[ -f x ] && echo yes").text).toBe("[ -f x ] && echo yes");
  });

  it("copies the line itself, or the plain lines when there is none", () => {
    expect(stepPartCopy(stepInputPart(pretty({ command: "pnpm build", outputs: "remote" })))).toBe("pnpm build");
    expect(stepPartCopy(stepInputPart(pretty({ owner: "a", repo: "b" })))).toBe("Owner: a\nRepo: b");
  });
});

describe("what came back reads as words", () => {
  it("unwraps a tool's answer from its wrapping", () => {
    expect(stepOutputPart(pretty([{ type: "text", text: "built in 4.1s" }]), "tool").text).toBe("built in 4.1s");
    expect(stepOutputPart(pretty([{ type: "image", data: "[binary content omitted]", mimeType: "image/png" }, { type: "text", text: "Screen 1280 x 800" }]), "screen").text).toBe("A picture\n\nScreen 1280 x 800");
    expect(stepOutputPart(JSON.stringify({ content: [{ type: "text", text: "done" }], structuredContent: { ok: true } }), "tool").text).toBe("done");
  });

  it("words a service's answer by its fields", () => {
    const part = stepOutputPart(pretty([{ type: "text", text: { number: 42, html_url: "https://example.com/issues/42", state: "open", id: 991 } }]), "tool");
    expect(shown(part)).toEqual(["Number: 42", "Link: https://example.com/issues/42", "State: open"]);
    expect(shown(stepOutputPart(pretty({ success: true, message: "Sent to Pepper" }), "team"))).toEqual(["Sent to Pepper", "Success: yes"]);
  });

  it("keeps a command's output as the terminal printed it", () => {
    expect(stepOutputPart(pretty([{ type: "text", text: { ok: true } }]), "command").text).toBe(pretty({ ok: true }));
    expect(shown(stepOutputPart(pretty({ stdout: "hi", stderr: "careful", interrupted: false, isImage: false }), "command"))).toEqual(["hi", "Errors: careful"]);
    expect(shown(stepOutputPart(pretty({ output: "boom", exitCode: 2 }), "check"))).toEqual(["boom", "Exit code: 2"]);
    expect(shown(stepOutputPart(pretty({ output: "fine", exitCode: 0 }), "command"))).toEqual(["fine"]);
  });

  it("lists what a search or a change sent back", () => {
    expect(stepOutputPart(JSON.stringify([{ title: "Tax rules", url: "https://example.com/tax" }]), "web").text).toBe("Tax rules\nhttps://example.com/tax");
    expect(stepOutputPart(JSON.stringify([{ path: "src/a.ts", kind: { type: "update" }, diff: "-a\n+b" }]), "edit").text).toBe("src/a.ts\n-a\n+b");
  });
});
