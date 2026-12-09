import { describe, expect, it } from "vitest";

import { FILE_TYPES, UNKNOWN_FILE_TYPE, fileExtension, fileType } from "./file-types.ts";

describe("file types", () => {
  it("names a type for every kind of file people share", () => {
    expect(fileType("Trip.MOV")).toBe("video/quicktime");
    expect(fileType("clip.m4v")).toBe("video/x-m4v");
    expect(fileType("backup.tgz")).toBe("application/gzip");
    expect(fileType("memo.oga")).toBe("audio/ogg");
    expect(fileType("Deck.key")).toBe("application/vnd.apple.keynote");
    expect(fileType("photo.jpeg")).toBe("image/jpeg");
  });

  it("calls anything it does not know a plain download", () => {
    expect(fileType("model.stl")).toBe(UNKNOWN_FILE_TYPE);
    expect(fileType("notes.sqlite")).toBe(UNKNOWN_FILE_TYPE);
    expect(fileType("Makefile")).toBe(UNKNOWN_FILE_TYPE);
    expect(fileType("archive.")).toBe(UNKNOWN_FILE_TYPE);
    expect(fileType("x.constructor")).toBe(UNKNOWN_FILE_TYPE);
    expect(fileType("x.__proto__")).toBe(UNKNOWN_FILE_TYPE);
  });

  it("never gives a type a browser would run", () => {
    for (const name of ["page.html", "page.htm", "page.xhtml", "logo.svg", "app.js", "app.mjs", "feed.xml", "page.xht"]) {
      expect(fileType(name)).toBe(UNKNOWN_FILE_TYPE);
    }
    for (const type of FILE_TYPES.values()) {
      expect(type).not.toMatch(/^text\/(?:html|javascript|ecmascript|xml)$|^application\/(?:javascript|ecmascript|xml)$|\+xml$/);
    }
  });

  it("reads the extension from the last part of a name only", () => {
    expect(fileExtension("site.tar.gz")).toBe("gz");
    expect(fileExtension("Report.PDF")).toBe("pdf");
    expect(fileExtension("folder.d/Makefile")).toBeNull();
    expect(fileExtension(".env")).toBeNull();
    expect(fileExtension("notes.final draft")).toBeNull();
    expect(fileExtension("dump.abcdefghijklmnopq")).toBeNull();
  });
});
