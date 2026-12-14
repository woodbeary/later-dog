import { describe, expect, it, vi } from "vitest";

import { requestFilePreview, subscribeFilePreview, type FilePreviewRequest } from "./file-preview-request";

const asked = (path: string): FilePreviewRequest => ({ path, name: path.split("/").at(-1)!, message: { threadId: "t1", messageId: "m1" }, returnFocus: null });

describe("asking for a file preview from anywhere in a chat", () => {
  it("hands each request to the open host once", () => {
    const open = vi.fn();
    const stop = subscribeFilePreview(open);
    requestFilePreview(asked("/work/plan.md"));
    requestFilePreview(asked("/work/notes.txt"));
    expect(open.mock.calls.map(([request]) => request.path)).toEqual(["/work/plan.md", "/work/notes.txt"]);
    stop();
    requestFilePreview(asked("/work/later.md"));
    expect(open).toHaveBeenCalledTimes(2);
    const next = vi.fn();
    subscribeFilePreview(next)();
    expect(next.mock.calls.map(([request]) => request.path)).toEqual(["/work/later.md"]);
  });

  it("keeps a request made before the host is up for the host that comes next", () => {
    requestFilePreview(asked("/work/early.md"));
    const open = vi.fn();
    const stop = subscribeFilePreview(open);
    expect(open.mock.calls.map(([request]) => request.path)).toEqual(["/work/early.md"]);
    stop();
  });
});
