import { describe, expect, it } from "vitest";

import {
  FILE_PREVIEW_MAX_BYTES,
  TEXT_PREVIEW_MAX_BYTES,
  filePreviewType,
  htmlPreviewDocument,
  looksLikeText,
  opensInQuickLookFirst,
  previewCaption,
  readPreview,
} from "./file-preview";

const signal = new AbortController().signal;
const bytes = (...values: number[]) => new Uint8Array(values);

describe("what a file previews as", () => {
  it("picks a viewer from the file's name", () => {
    expect(filePreviewType("Final report.pdf")).toEqual({ kind: "pdf", mime: "application/pdf" });
    expect(filePreviewType("/work/photo.PNG")).toEqual({ kind: "image", mime: "image/png" });
    expect(filePreviewType("logo.svg")).toEqual({ kind: "image", mime: "image/svg+xml" });
    expect(filePreviewType("clip.mov").kind).toBe("video");
    expect(filePreviewType("memo.m4a").kind).toBe("audio");
    expect(filePreviewType("data.csv")).toEqual({ kind: "table", delimiter: "," });
    expect(filePreviewType("data.tsv")).toEqual({ kind: "table", delimiter: "\t" });
    expect(filePreviewType("notes.md")).toEqual({ kind: "markdown", lang: "markdown" });
    expect(filePreviewType("page.html")).toEqual({ kind: "html", lang: "html" });
    expect(filePreviewType("app.tsx")).toEqual({ kind: "code", lang: "tsx" });
    expect(filePreviewType("C:\\work\\script.py")).toEqual({ kind: "code", lang: "python" });
    expect(filePreviewType("Dockerfile")).toEqual({ kind: "code", lang: "dockerfile" });
    expect(filePreviewType("run.log")).toEqual({ kind: "text" });
    expect(filePreviewType("deck.pptx")).toEqual({ kind: "quicklook" });
    expect(filePreviewType("plan.numbers")).toEqual({ kind: "quicklook" });
    expect(filePreviewType("bundle.zip")).toEqual({ kind: "unknown" });
    expect(filePreviewType("README")).toEqual({ kind: "unknown" });
  });

  it("sends documents only the Mac can show straight to Quick Look, and only on a Mac", () => {
    const mac = { previewFile: async () => true } as unknown as Window["laterdog"];
    expect(opensInQuickLookFirst("deck.key", mac)).toBe(true);
    expect(opensInQuickLookFirst("deck.key", undefined)).toBe(false);
    expect(opensInQuickLookFirst("paper.pdf", mac)).toBe(false);
    expect(opensInQuickLookFirst("data.csv", mac)).toBe(false);
  });

  it("tells text from binary", () => {
    expect(looksLikeText(new TextEncoder().encode("plain words\nand lines"))).toBe(true);
    expect(looksLikeText(bytes(0x68, 0x00, 0x69))).toBe(false);
    expect(looksLikeText(bytes(0xff, 0xfe, 0xfd))).toBe(false);
    expect(looksLikeText(bytes(0x50, 0x4b, 0x03, 0x04, 0x14, 0x00))).toBe(false);
    const cut = new TextEncoder().encode(`${"a".repeat(8191)}é`);
    expect(looksLikeText(cut)).toBe(true);
  });

  it("names the kind and size under the title", () => {
    expect(previewCaption("report.pdf", 1536)).toBe("PDF · 1.5 KB");
    expect(previewCaption("README", 12)).toBe("12 B");
    expect(previewCaption("deck.key", 0)).toBe("KEY");
  });

  it("keeps a web page's scripts and outside requests off", () => {
    const page = htmlPreviewDocument("<script>alert(1)</script><img src=\"https://tracker.example/p.gif\">");
    expect(page.startsWith("<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none';")).toBe(true);
    expect(page).toContain("<script>alert(1)</script>");
  });
});

describe("reading a file for its preview", () => {
  it("lists a folder", async () => {
    const listing = { name: "out", entries: [{ name: "a.txt", bytes: 3, mime: "text/plain" }], truncated: false };
    const response = new Response(JSON.stringify(listing), { headers: { "x-laterdog-folder": "1", "content-type": "application/json" } });
    expect(await readPreview(response, "out", signal)).toEqual({ kind: "folder", listing });
  });

  it("reads markdown and code as text", async () => {
    expect(await readPreview(new Response("# Plan\n\nShip it."), "plan.md", signal)).toEqual({ kind: "markdown", text: "# Plan\n\nShip it.", lang: "markdown", truncated: false, bytes: 16 });
    expect(await readPreview(new Response("const a = 1;\n"), "a.ts", signal)).toMatchObject({ kind: "code", lang: "typescript", text: "const a = 1;\n" });
  });

  it("shows the start of a long text file and says it was cut", async () => {
    const long = "x".repeat(TEXT_PREVIEW_MAX_BYTES + 10);
    const shown = await readPreview(new Response(long), "big.log", signal);
    expect(shown).toMatchObject({ kind: "text", truncated: true, bytes: TEXT_PREVIEW_MAX_BYTES });
    expect(shown.kind === "text" && shown.text.length).toBe(TEXT_PREVIEW_MAX_BYTES);
  });

  it("looks inside a file with no known kind", async () => {
    expect(await readPreview(new Response("just words"), "NOTES", signal)).toMatchObject({ kind: "text", text: "just words" });
    expect(await readPreview(new Response(bytes(0x50, 0x4b, 0x03, 0x04, 0x00, 0x00)), "bundle.zip", signal)).toEqual({ kind: "none", bytes: 6 });
  });

  it("gives up on text that is not UTF-8", async () => {
    expect(await readPreview(new Response(bytes(0x61, 0xff, 0x62)), "a.py", signal)).toEqual({ kind: "none", bytes: 3 });
  });

  it("keeps a PDF as a PDF blob, and refuses one too big to hold", async () => {
    const pdf = await readPreview(new Response(bytes(37, 80, 68, 70)), "paper.pdf", signal);
    expect(pdf.kind).toBe("pdf");
    expect(pdf.kind === "pdf" && pdf.blob.type).toBe("application/pdf");
    expect(pdf.kind === "pdf" && pdf.blob.size).toBe(4);
    const big = new Response("", { headers: { "content-length": String(FILE_PREVIEW_MAX_BYTES + 1) } });
    expect(await readPreview(big, "paper.pdf", signal)).toEqual({ kind: "large", bytes: FILE_PREVIEW_MAX_BYTES + 1 });
  });

  it("reads a table's text and leaves documents for Quick Look unread", async () => {
    expect(await readPreview(new Response("A,B\n1,2"), "data.csv", signal)).toEqual({ kind: "table", text: "A,B\n1,2", delimiter: ",", bytes: 7 });
    const deck = new Response(bytes(1, 2, 3), { headers: { "content-length": "3" } });
    let pulls = 0;
    const endless = new ReadableStream<Uint8Array>({ pull(controller) { pulls += 1; controller.enqueue(bytes(1, 2, 3)); } });
    expect(await readPreview(deck, "deck.pptx", signal)).toEqual({ kind: "quicklook", bytes: 3 });
    expect(await readPreview(new Response(endless), "deck.key", signal)).toEqual({ kind: "quicklook", bytes: 0 });
    expect(pulls).toBeLessThanOrEqual(1);
  });

  it("stops when the preview is closed", async () => {
    await expect(readPreview(new Response("words"), "a.txt", AbortSignal.abort())).rejects.toThrow();
  });
});
