import { expect, it } from "vitest";

import { measure } from "./context-savings-measure.ts";

it("keeps every needed fact of the invented conversations in the brief or behind one of its handles, with less text", async () => {
  const { conversations, toolResults } = await measure();
  expect(conversations.flatMap((row) => row.unreachable)).toEqual([]);
  expect(conversations[0]!.charsAfter).toBe(conversations[0]!.charsBefore);
  for (const row of conversations.slice(1)) expect(row.charsAfter).toBeLessThan(row.charsBefore);
  expect(toolResults[0]).toMatchObject({ behindHandle: 1, unreachable: [] });
  expect(toolResults[1]!.unreachable).toEqual(["exit code 77 at shutdown"]);
}, 30_000);
