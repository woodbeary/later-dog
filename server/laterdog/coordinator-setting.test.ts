import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OFF, coordinatorSettingSchema, mergeCoordinatorSetting, readCoordinatorSetting } from "./coordinator-setting.ts";

describe("coordinator setting: history reads", () => {
  it("reads chats from the local copy until the flag says otherwise, including on homes saved before the flag existed", () => {
    const dir = mkdtempSync(join(tmpdir(), "coordinator-setting-"));
    writeFileSync(join(dir, "coordinator.json"), JSON.stringify({ capabilities: "signed", history: "object-writer" }));
    expect(readCoordinatorSetting(dir)).toMatchObject({ history: "object-writer", historyReads: "local" });
  });

  it("turns object reads on and back off with one change", () => {
    const on = mergeCoordinatorSetting(OFF, coordinatorSettingSchema.parse({ history: "object-writer", historyReads: "compare" }));
    expect(on.historyReads).toBe("compare");
    expect(mergeCoordinatorSetting(on, coordinatorSettingSchema.parse({ historyReads: "local" })).historyReads).toBe("local");
    expect(coordinatorSettingSchema.safeParse({ historyReads: "remote" }).success).toBe(false);
  });
});
