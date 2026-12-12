import { describe, expect, it } from "vitest";
import { budgetUpkeep, type UpkeepStep } from "./budget-upkeep.ts";
import { IMAGE_BYTES, spaceFrom, type HomeSpace } from "./disk-budget.ts";
import { hookBody } from "../hooks/hook-answer.ts";
import { diskFloorDecision, diskFloorRefusal, FLOOR_SENTENCE, floorVerdict, floorWatch, homeFloorDecision, homeWriteGrowth, insideMounts, patchGrowth, writeGrowth, writeLandsAt, writesOnHome, type FloorScene } from "./disk-floor.ts";

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const TOTAL = 19.2 * GB;
const spaceAt = (share: number, saveCopyBytes = 0, saveSliceBytes = saveCopyBytes): HomeSpace => spaceFrom({ at: 0, disk: { totalBytes: TOTAL, freeBytes: share * TOTAL }, systemBytes: IMAGE_BYTES, ownBytes: 0, saveSliceBytes, saveCopyBytes, pendingRestoreBytes: 0 });
const ROOM = spaceAt(0.4);
const TIGHT = spaceAt(0.12);
const FULL = spaceAt(0.03);
const FULL_SOME_LEFT = spaceAt(0.06);
const at = (space: HomeSpace, chatBytes: number | null = null) => floorVerdict(space, chatBytes);
const computers: FloorScene = { computers: true };
const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command } });
const write = (content: string, file_path = "/data/task-workspaces/dog/chat/notes.md") => ({ tool_name: "Write", tool_input: { file_path, content } });
const nothingThere: Pick<FloorScene, "fileBytes" | "fileText"> = { fileBytes: () => 0, fileText: () => null };

describe("the home's space level behind shell refusals", () => {
  it("reads room, tight and full from the home's work space", () => {
    expect(ROOM.level).toBe("room");
    expect(TIGHT.level).toBe("tight");
    expect(FULL.level).toBe("full");
  });

  it("lets everything through with room", () => {
    for (const command of ["pnpm install", "git clone https://example.test/a.git", "cargo build", "echo hi > notes.txt", "curl -O https://example.test/big.zip"]) {
      expect(diskFloorRefusal(command, at(ROOM), computers), command).toBeNull();
    }
  });

  it("refuses heavy commands outright when tight, every time, and sends them to the cloud computer", () => {
    for (const command of [
      "pnpm install", "npm run build", "cd app && pnpm test", "docker build .", "pip install torch",
      "git clone https://example.test/a.git", "git -C work clone https://example.test/a.git", "gh repo clone owner/app",
      "curl -fsSLo big.zip https://example.test/big.zip", "curl -O https://example.test/big.zip", "curl https://example.test/big.zip > big.zip",
      "wget https://example.test/big.zip", "tar -xzf big.tar.gz", "tar czf out.tgz dist", "unzip big.zip", "7z x big.7z",
      "rustup toolchain install nightly", "nvm install 22", "go install example.test/tool@latest", "npx playwright install chromium",
      "ollama pull llama3", "huggingface-cli download org/model",
    ]) {
      const first = diskFloorRefusal(command, at(TIGHT), computers);
      expect(first, command).toMatch(/run_on_computer/);
      expect(first).not.toMatch(/again/);
      expect(diskFloorRefusal(command, at(TIGHT), computers), command).toBe(first);
    }
  });

  it("when tight leaves ordinary commands and the read forms of downloads and archives alone", () => {
    for (const command of [
      "git status", "echo hi > notes.txt", "node script.js", "curl -s https://example.test/api | jq .", "curl -o /dev/null -w '%{http_code}' https://example.test",
      "wget -qO- https://example.test/api", "tar -tzf big.tar.gz", "unzip -l big.zip", "curl --version", "git log --oneline",
    ]) {
      expect(diskFloorRefusal(command, at(TIGHT), computers), command).toBeNull();
    }
  });

  it("does not point a dog without a cloud computer at one", () => {
    const refusal = diskFloorRefusal("pnpm install", at(TIGHT), { computers: false });
    expect(refusal).not.toBeNull();
    expect(refusal).not.toMatch(/run_on_computer/);
  });

  it("when full lets through commands that only read or free space", () => {
    for (const command of [
      "ls -la", "cat package.json | head -20", "du -sh * | sort -h", "df -h", "rm -rf node_modules dist", "git status",
      "git -C repo log --oneline -5", "git diff HEAD~1", "git prune", "git clean -fdx", "pnpm store prune",
      "grep -rn TODO src 2>/dev/null", "find . -name '*.log' -delete", "ps aux | grep vite", "kill 4242",
      "cd repo && git branch -a", "echo done", "wc -l src/*.ts > /dev/null 2>&1", "git config --get remote.origin.url",
      "find . -name '*.tmp' -exec rm {} \\;", "ls dist | xargs rm -rf", "git branch -D old-work", "sort -u names.txt",
      "sed -n 1,20p log.txt",
    ]) expect(diskFloorRefusal(command, at(FULL), computers), command).toBeNull();
  });

  it("when full refuses anything that writes or is not known to only read, git gc included", () => {
    for (const command of [
      "echo hi > notes.txt", "cat a >> b", "git clone https://example.test/a.git", "git commit -am wip", "git pull",
      "node build.js", "python3 script.py", "curl -o big.zip https://example.test/big.zip", "touch x", "cp -r a b",
      "pnpm install", "sed -i s/a/b/ file", "ls | tee listing.txt", "git checkout -b next", "mkdir out",
      "ls && npm run dev", "git config user.name Dog", "ls | xargs cp -t /x", "find . -exec cp {} /x \\;",
      "ls | xargs sed -i s/a/b/", "awk '{print > \"f\"}' a", "sed -n 'w out' a", "sort -o out a", "find . -fprint out",
      "echo a->b", "cat big.iso ->copy.iso", "echo x=>c", "ls | xargs env cp a b", "sort -uo out a", "git gc --prune=now", "git fsck --lost-found", "git repack -ad",
    ]) expect(diskFloorRefusal(command, at(FULL), computers), command).toMatch(/nearly full/);
  });

  it("names what still works and never tells the dog to remove the person's work", () => {
    const refusal = diskFloorRefusal("node build.js", at(FULL), computers)!;
    expect(refusal).toMatch(/run_on_computer/);
    expect(refusal).toMatch(/not remove/i);
    expect(refusal).toMatch(/git status/);
  });

  it("treats a chat over its quota like a tight home for that chat alone: heavy work goes to the computer and ordinary work goes on", () => {
    const over = at(ROOM, ROOM.quotaBytes + MB);
    for (const command of ["pnpm install", "git clone https://example.test/a.git", "curl -O https://example.test/big.zip", "tar -xzf big.tar.gz"]) {
      const refusal = diskFloorRefusal(command, over, computers);
      expect(refusal, command).toMatch(/this chat's files on the home hold 2\.\d GB of its 2\.\d GB/);
      expect(refusal, command).toMatch(/run_on_computer/);
      expect(refusal, command).toMatch(/not remove the person's work/);
    }
    for (const command of ["node build.js", "git commit -am wip", "echo hi > notes.txt", "python3 script.py", "mkdir out", "rm -rf dist", "git status"]) {
      expect(diskFloorRefusal(command, over, computers), command).toBeNull();
    }
    expect(diskFloorRefusal("pnpm install", at(ROOM, ROOM.quotaBytes - GB), computers)).toBeNull();
    const alone = diskFloorRefusal("pnpm install", over, { computers: false })!;
    expect(alone).toMatch(/remove what this chat made and no longer needs/i);
    expect(alone).not.toMatch(/run_on_computer/);
    expect(diskFloorRefusal("node build.js", at(FULL, FULL.quotaBytes + MB), computers)).toMatch(/nearly full/);
  });

  it("knows a redirect to a file from one to nowhere", () => {
    expect(writesOnHome("ls > out.txt")).toBe(true);
    expect(writesOnHome("ls 2> errors.txt")).toBe(true);
    expect(writesOnHome("ls >/dev/null 2>&1")).toBe(false);
    expect(writesOnHome("ls &> /dev/null")).toBe(false);
    expect(writesOnHome("echo 'a > b'")).toBe(false);
    expect(writesOnHome("echo hi >&2")).toBe(false);
  });

  it("gives the same answer while a save copy swings free space across the line", () => {
    const copy = 0.04 * TOTAL;
    const calm = spaceAt(0.33, 0, copy);
    const saving = spaceAt(0.29, copy, copy);
    expect(calm.level).toBe("room");
    expect(spaceAt(0.29, 0, copy).level).toBe("tight");
    expect(saving.level).toBe("room");
    expect(homeFloorDecision(bash("pnpm install"), saving, computers)).toBeNull();
    expect(homeFloorDecision(bash("pnpm install"), calm, computers)).toBeNull();
  });

  it("says nothing about a disk it cannot read", () => {
    expect(homeFloorDecision(bash("pnpm install"), null, computers)).toBeNull();
    expect(homeFloorDecision(write("x".repeat(10)), null, computers)).toBeNull();
  });
});

describe("file tools that add bytes to the home", () => {
  it("refuses a Write whose content passes the work space left, with a plain line", () => {
    const small = spaceAt(0.06);
    expect(small.allowanceLeft).toBeGreaterThan(100 * MB);
    expect(small.allowanceLeft).toBeLessThan(200 * MB);
    const big = { ...write("x"), tool_input: { file_path: "/data/task-workspaces/dog/chat/big.json", content: "x".repeat(small.allowanceLeft + MB) } };
    const refused = diskFloorDecision(big, at(small), { ...computers, ...nothingThere });
    expect(refused).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
    expect(refused?.permissionDecisionReason).toMatch(/^later\.dog refused this: it adds \d+ MB and the home's disk is nearly full, with \d+ MB of work space left\./);
    expect(refused?.permissionDecisionReason).toMatch(/not remove the person's work/);
    expect(diskFloorDecision(write("# notes\n"), at(small), { ...computers, ...nothingThere })).toBeNull();
  });

  it("refuses an Edit whose growth passes the chat's quota once the home is full, and allows one that stays under it", () => {
    expect(FULL_SOME_LEFT.level).toBe("full");
    expect(FULL_SOME_LEFT.allowanceLeft).toBeGreaterThan(100 * MB);
    const grow = { tool_name: "Edit", tool_input: { file_path: "/w/a.ts", old_string: "a", new_string: "b".repeat(2 * MB) } };
    const nearQuota = FULL_SOME_LEFT.quotaBytes - MB;
    const refused = diskFloorDecision(grow, at(FULL_SOME_LEFT, nearQuota), { ...computers, ...nothingThere });
    expect(refused?.permissionDecisionReason).toMatch(/it adds 2 MB and this chat's files on the home hold 2\.\d GB of its 2\.\d GB/);
    expect(diskFloorDecision(grow, at(FULL_SOME_LEFT, nearQuota - 4 * MB), { ...computers, ...nothingThere })).toBeNull();
    expect(diskFloorDecision(grow, at(FULL_SOME_LEFT, null), { ...computers, ...nothingThere })).toBeNull();
  });

  it("never traps a chat over its quota short of a full home: its file edits still go through with room or when tight", () => {
    const edit = { tool_name: "Edit", tool_input: { file_path: "/w/a.ts", old_string: "a", new_string: "a\nconst b = 1;\n" } };
    for (const space of [ROOM, TIGHT]) {
      const over = at(space, space.quotaBytes + GB);
      expect(diskFloorDecision(edit, over, { ...computers, ...nothingThere }), space.level).toBeNull();
      expect(diskFloorDecision(write("# notes\n"), over, { ...computers, ...nothingThere }), space.level).toBeNull();
    }
    expect(diskFloorDecision(edit, at(FULL_SOME_LEFT, FULL_SOME_LEFT.quotaBytes + GB), { ...computers, ...nothingThere })?.permissionDecisionReason).toMatch(/this chat's files on the home hold/);
    expect(diskFloorDecision(edit, at(FULL_SOME_LEFT, FULL_SOME_LEFT.quotaBytes - GB), { ...computers, ...nothingThere })).toBeNull();
  });

  it("counts every replacement of a growing replace-all Edit and every edit of a MultiEdit, and a shrinking one only once", () => {
    const text = "x".repeat(10) + "needle".repeat(5);
    const scene = { fileBytes: () => text.length, fileText: () => text };
    expect(writeGrowth({ tool_name: "Edit", tool_input: { file_path: "/w/a", old_string: "needle", new_string: "needles!", replace_all: true } }, scene)).toBe(10);
    expect(writeGrowth({ tool_name: "MultiEdit", tool_input: { file_path: "/w/a", edits: [{ old_string: "a", new_string: "abc" }, { old_string: "needle", new_string: "needles", replace_all: true }] } }, scene)).toBe(2 + 5);
    expect(writeGrowth({ tool_name: "Edit", tool_input: { file_path: "/w/a", old_string: "needle", new_string: "n", replace_all: true } }, scene)).toBe(-5);
    expect(writeGrowth({ tool_name: "Write", tool_input: { file_path: "/w/a", content: "y".repeat(text.length + 3) } }, scene)).toBe(3);
  });

  it("covers NotebookEdit and Codex patches, and leaves tools that add nothing alone", () => {
    expect(writeGrowth({ tool_name: "NotebookEdit", tool_input: { notebook_path: "/w/a.ipynb", new_source: "print(1)", edit_mode: "insert" } }, nothingThere)).toBe(8);
    expect(writeGrowth({ tool_name: "NotebookEdit", tool_input: { notebook_path: "/w/a.ipynb", new_source: "", edit_mode: "delete" } }, nothingThere)).toBe(0);
    const patch = "*** Begin Patch\n*** Add File: big.txt\n+hello\n+world\n*** Update File: a.ts\n@@\n-old\n+newer\n*** End Patch";
    expect(patchGrowth(patch)).toBe(6 + 6 - 4 + 6);
    expect(writeGrowth({ tool_name: "apply_patch", tool_input: { command: ["apply_patch", patch] } }, nothingThere)).toBe(14);
    for (const tool of ["Read", "Grep", "Glob", "WebFetch", "TodoWrite"]) expect(writeGrowth({ tool_name: tool, tool_input: {} }, nothingThere), tool).toBeNull();
  });

  it("refuses a write too big for the hook to forward whole, from the size the hook sends in its place", () => {
    const nearlyOut = { ...at(spaceAt(0.06)), allowanceLeft: MB };
    const content = "x".repeat(2 * MB);
    const forwarded = (payload: Record<string, unknown>) => JSON.parse(hookBody("PreToolUse", { hook_event_name: "PreToolUse", ...payload })!).payload as Record<string, unknown>;
    const big = forwarded({ tool_name: "Write", tool_input: { file_path: "/w/big.json", content } });
    expect(typeof (big.tool_input as Record<string, unknown>).content).toBe("object");
    expect(writeGrowth(big, nothingThere)).toBe(content.length);
    expect(diskFloorDecision(big, nearlyOut, { ...computers, ...nothingThere })?.permissionDecisionReason).toBe("later.dog refused this: it adds 2 MB and the home's disk is nearly full, with 1 MB of work space left. Remove what you made and no longer need, or make the file smaller. Write large files on your own cloud computer with run_on_computer. Do not remove the person's work to make room.");
    const quota = FULL_SOME_LEFT.quotaBytes - MB;
    const edit = forwarded({ tool_name: "Edit", tool_input: { file_path: "/w/a.ts", old_string: "a", new_string: "b".repeat(2 * MB) } });
    expect(diskFloorDecision(edit, at(FULL_SOME_LEFT, quota), { ...computers, ...nothingThere })?.permissionDecisionReason).toMatch(/it adds 2 MB and this chat's files on the home hold/);
    const patch = forwarded({ tool_name: "apply_patch", tool_input: { command: ["apply_patch", `*** Begin Patch\n*** Add File: big.txt\n+${"y".repeat(2 * MB)}\n*** End Patch`] } });
    expect(writeGrowth(patch, nothingThere)).toBeGreaterThan(2 * MB);
  });

  it("leaves alone a file write that lands in a work folder mounted from the computer, and counts none of it on the home", () => {
    const mounted = insideMounts(["/data/task-workspaces"]);
    const neverRead: Pick<FloorScene, "fileBytes" | "fileText"> = { fileBytes: () => { throw new Error("read a mounted file"); }, fileText: () => { throw new Error("read a mounted file"); } };
    const scene: FloorScene = { ...computers, ...neverRead, elsewhere: mounted };
    const big = "x".repeat(4 * MB);
    expect(diskFloorDecision(write(big), at(FULL, FULL.quotaBytes + GB), scene)).toBeNull();
    expect(homeWriteGrowth(write(big), scene)).toBe(0);
    const relative = { tool_name: "Edit", cwd: "/data/task-workspaces/dog/chat", tool_input: { file_path: "src/a.ts", old_string: "a", new_string: big } };
    expect(writeLandsAt(relative)).toBe("/data/task-workspaces/dog/chat/src/a.ts");
    expect(diskFloorDecision(relative, at(FULL), scene)).toBeNull();
    const patch = { tool_name: "apply_patch", cwd: "/data/task-workspaces/dog/chat", tool_input: { command: ["apply_patch", `*** Begin Patch\n*** Add File: big.txt\n+${big}\n*** End Patch`] } };
    expect(homeWriteGrowth(patch, scene)).toBe(0);
    for (const file_path of ["/data/task-workspaces-old/big.json", "/data/task-workspaces/../.cache/big.json", "/tmp/laterdog-chats/chat/big.json"]) {
      expect(diskFloorDecision(write(big, file_path), at(FULL), { ...computers, ...nothingThere, elsewhere: mounted })?.permissionDecision, file_path).toBe("deny");
    }
    expect(diskFloorDecision(write(big), at(FULL), { ...computers, ...nothingThere })?.permissionDecision).toBe("deny");
    expect(homeFloorDecision({ ...bash("touch x"), cwd: "/data/task-workspaces/dog/chat" }, FULL, scene)?.permissionDecision).toBe("deny");
  });

  it("allows a Write that replaces a file with one no bigger, even when the home is full", () => {
    const scene = { ...computers, fileBytes: () => 4_000, fileText: () => null };
    expect(diskFloorDecision(write("y".repeat(4_000)), at(FULL), scene)).toBeNull();
    expect(diskFloorDecision(write("y".repeat(4_001)), at(FULL), scene)?.permissionDecisionReason).toMatch(/nearly full/);
    expect(diskFloorDecision({ tool_name: "Edit", tool_input: { file_path: "/w/a", old_string: "long line", new_string: "short" } }, at(FULL), scene)).toBeNull();
  });
});

describe("a turn at a full home", () => {
  it("still starts and answers: reading, searching and answering tools are never refused, only adding files", () => {
    for (const tool of ["Read", "Grep", "Glob", "WebFetch", "WebSearch", "TodoWrite", "Task", "mcp__laterdog__run_on_computer"]) {
      expect(homeFloorDecision({ tool_name: tool, tool_input: { file_path: "/w/a" } }, FULL, { computers: true, chatBytes: () => FULL.quotaBytes * 2 }), tool).toBeNull();
    }
    for (const command of ["cat README.md", "git status", "ls -la", "rm -rf node_modules"]) {
      expect(homeFloorDecision(bash(command), FULL, computers), command).toBeNull();
    }
    expect(homeFloorDecision(bash("touch x"), FULL, computers)?.permissionDecision).toBe("deny");
    expect(homeFloorDecision(write("new file"), FULL, { ...computers, ...nothingThere })?.permissionDecision).toBe("deny");
  });

  it("asks for the chat's bytes only for tools that can add files", () => {
    let asked = 0;
    const scene = { computers: true, chatBytes: () => { asked += 1; return 0; } };
    homeFloorDecision({ tool_name: "Read", tool_input: {} }, ROOM, scene);
    expect(asked).toBe(0);
    homeFloorDecision(bash("ls"), ROOM, scene);
    homeFloorDecision(write("x"), ROOM, { ...scene, ...nothingThere });
    expect(asked).toBe(2);
  });
});

describe("the one sentence the person sees about disk", () => {
  function upkeepAt(start: number, afterPrune = start) {
    let free = start;
    const ran: string[] = [];
    const space = () => spaceAt(free);
    const steps: UpkeepStep[] = [
      { name: "sweep", area: "other", kind: "delete", run: () => { ran.push("sweep"); return 0; } },
      { name: "prune", area: "packages-caches", kind: "delete", run: () => { ran.push("prune"); free = afterPrune; return 0; } },
    ];
    return { pass: () => budgetUpkeep({ space, steps }, "full"), space, ran };
  }

  it("is shown only when the home stays full after a pass that ran every step", async () => {
    const { pass, space, ran } = upkeepAt(0.03);
    const watch = floorWatch();
    expect(watch.warning(space())).toBeNull();
    watch.climbed(await pass());
    expect(ran).toEqual(["sweep", "prune"]);
    expect(watch.warning(space())).toBe(FLOOR_SENTENCE);
  });

  it("is not shown when the steps freed enough, short of full, or once space comes back", async () => {
    const freed = upkeepAt(0.03, 0.4);
    const watch = floorWatch();
    watch.climbed(await freed.pass());
    expect(watch.warning(freed.space())).toBeNull();
    const tight = upkeepAt(0.15);
    watch.climbed(await tight.pass());
    expect(watch.warning(tight.space())).toBeNull();
    const stuck = upkeepAt(0.03);
    watch.climbed(await stuck.pass());
    expect(watch.warning(spaceAt(0.4))).toBeNull();
  });

  it("waits for the next full pass when the home falls back to full after a pass that freed enough", async () => {
    const { pass } = upkeepAt(0.03, 0.4);
    const watch = floorWatch();
    watch.climbed(await pass());
    expect(watch.warning(spaceAt(0.03))).toBeNull();
  });

  it("is the sentence the person was promised, word for word", () => {
    expect(FLOOR_SENTENCE).toBe("My Cloud is nearly full. later.dog has cleared everything it safely can; the rest is your dogs' work. Open Storage to choose what to remove.");
  });
});
