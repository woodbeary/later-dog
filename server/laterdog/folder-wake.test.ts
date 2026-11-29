import { expect, it } from "vitest";

import { wakeDogFolderAhead } from "./folder-wake.ts";
import { mountGuard } from "./dog-mounts.ts";
import { workspaceDir } from "../workspace.ts";

it("reads a dog's notes ahead once while its turn waits in the queue, and only when folders are mounted", async () => {
  let reads = 0;
  const ready = async () => { reads += 1; await new Promise((resolve) => setTimeout(resolve, 20)); };
  expect(await wakeDogFolderAhead("queued-dog", ready, () => false)).toBe(true);
  expect(reads).toBe(0);
  const first = wakeDogFolderAhead("queued-dog", ready, () => true);
  const second = wakeDogFolderAhead("queued-dog", ready, () => true);
  expect(mountGuard.trouble(workspaceDir("queued-dog"))).toBe("waking");
  expect(await Promise.all([first, second])).toEqual([true, true]);
  expect(reads).toBe(1);
  expect(mountGuard.trouble(workspaceDir("queued-dog"))).toBeNull();
  expect(await wakeDogFolderAhead("../escape", ready, () => true)).toBe(true);
  expect(reads).toBe(1);
});
