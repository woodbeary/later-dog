import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog } from "../scripts/control-laterdog.ts";
import { readJsonLines } from "./testing/json-lines.ts";

const variables = (text: string) => new Map(text.split("\n").filter((line) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(line))
  .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const));

it.skipIf(process.platform === "win32")("costs no turn on no news, one turn on news, and reports a check that fails or hangs", async () => {
  const fixture = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
  const evidence: unknown[] = [{ fixture: fixture.info }];
  const planPath = join(fixture.info.dataDir, "room-plan.json");
  const file = (name: string) => join(fixture.info.dataDir, name);
  const api = async (method: string, path: string, body?: unknown, status = 200) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method, headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBe(status);
    if (method !== "GET") evidence.push({ method, path, body, status: response.status, result: value });
    return value;
  };
  const cli = (...args: string[]) => runControlLaterDog([...args, "--url", fixture.info.url]) as Promise<any>;
  const turns = () => existsSync(`${planPath}.evidence.jsonl`) ? readJsonLines(`${planPath}.evidence.jsonl`) : [];
  const command = [
    `read -r mode < "$HOME/check-mode"`,
    `case "$mode" in`,
    `  quiet) echo looked; echo '{"wakeAgent":false}' ;;`,
    `  news) echo looked at the feed: two new items; /usr/bin/env > "$HOME/check-env"; pwd -P > "$HOME/check-cwd"; /usr/bin/id -u > "$HOME/check-uid" ;;`,
    `  fail) echo the feed is down >&2; exit 3 ;;`,
    `  hang) /bin/sleep 90 ;;`,
    `esac`,
  ].join("\n");
  try {
    await api("PATCH", "/api/config", { features: { routineChecks: true } });
    const { bot } = await cli("new-bot", "--name", "Check fixture");
    const thread = bot.activeTaskId as string;
    await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask", autoApprove: false });
    const messages = async () => (await api("GET", `/api/threads/${thread}/messages?limit=200`)).messages as any[];
    const current = async () => (await api("GET", "/api/bots")).bots.find((candidate: any) => candidate.id === bot.id);
    writeFileSync(planPath, JSON.stringify({ [bot.id]: { turns: [
      { steps: [{ tool: "propose_routine", arguments: {
        name: "Watch the feed", instructions: "Report what is new.", check: { command },
        schedule: { type: "cron", expression: "0 9 1 * *", timeZone: "UTC" },
      } }], reply: "Please confirm the routine." },
      { reply: "Here is what is new" },
      { reply: "Ran without the check" },
    ] } }));
    await cli("send", "--bot", bot.id, "--task", thread, "--text", "Watch the feed for me.");
    await cli("wait", "--bot", bot.id, "--task", thread, "--timeout", "30");
    const card = (await messages()).findLast((message) => message.card?.routineRequest)?.card;
    expect(card, "the check waits for a card even though a routine of the dog's own applies by itself").toBeDefined();
    expect(card.answered).toBeUndefined();
    expect(card.subtitle).toContain(command);
    expect((await api("GET", "/api/routines")).routines).toHaveLength(0);
    await api("POST", `/api/bots/${bot.id}/respond`, { threadId: thread, requestId: card.requestId, behavior: "allow" });
    const routine = (await api("GET", "/api/routines")).routines[0];
    expect(routine.check).toEqual({ command });

    await api("POST", "/api/routines", { name: "By hand", prompt: "x", botId: bot.id, check: { command: "true" }, schedule: { type: "daily", time: "09:00", weekdays: [1] } }, 400);
    await api("PATCH", `/api/routines/${routine.id}`, { check: { command: "true" } }, 400);

    const run = async (mode: string, expected: string, timeout = 20_000) => {
      writeFileSync(file("check-mode"), mode);
      const started = (await api("POST", `/api/routines/${routine.id}/run`, undefined, 201)).run;
      const state = async () => (await api("GET", "/api/routines")).runs.find((candidate: any) => candidate.id === started.id);
      await expect.poll(async () => (await state())?.status, { timeout, interval: 200 }).toBe(expected);
      return state();
    };

    const before = { turns: turns().length, messages: await messages(), unread: (await current()).tasks[0].unread };
    const quiet = await run("quiet", "completed");
    expect(quiet.quiet).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(turns()).toHaveLength(before.turns);
    expect(await messages()).toEqual(before.messages);
    expect((await current()).tasks[0].unread).toBe(before.unread);

    const news = await run("news", "completed");
    expect(news.quiet).toBeUndefined();
    expect(turns()).toHaveLength(before.turns + 1);
    expect(JSON.stringify(turns().at(-1)!.prompt)).toContain("<check-output>\\nlooked at the feed: two new items\\n</check-output>");
    expect((await messages()).filter((message) => message.routineRun?.runId === news.id)).toHaveLength(1);

    const engine = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"));
    const seen = variables(readFileSync(file("check-env"), "utf8"));
    const added = new Set(["PWD", "SHLVL", "_", "OLDPWD"]);
    const beyond = [...seen].filter(([name, value]) => !added.has(name) && engine.env[name] !== value).map(([name]) => name);
    expect(beyond, "the check sees nothing the dog's engine does not").toEqual([]);
    expect([...seen.keys()].filter((name) => /^ANTHROPIC_|^CLAUDE_CODE_OAUTH/.test(name))).toEqual([]);
    expect(readFileSync(file("check-cwd"), "utf8").trim()).toBe(realpathSync(engine.cwd));
    expect(readFileSync(file("check-uid"), "utf8").trim()).toBe(String(process.getuid!()));

    const failedTurns = turns().length;
    const failed = await run("fail", "failed");
    expect(failed.error).toBe("The check failed. The check exited with code 3: the feed is down");
    expect((await current()).tasks[0].unread).toBe(true);
    expect((await messages()).find((message) => message.routineRun?.runId === failed.id)?.routineRun).toMatchObject({ status: "failed" });
    const hung = await run("hang", "failed", 90_000);
    expect(hung.error).toBe("The check failed. The check did not finish within 60 seconds");
    expect(turns()).toHaveLength(failedTurns);

    await api("PATCH", "/api/config", { features: { routineChecks: false } });
    await run("fail", "completed");
    expect(turns()).toHaveLength(failedTurns + 1);
    expect(JSON.stringify(turns().at(-1)!.prompt)).toContain("Report what is new.");
    expect(JSON.stringify(turns().at(-1)!.prompt)).not.toContain("check-output");
    evidence.push({ runs: (await api("GET", "/api/routines")).runs, messages: await messages() });
  } finally {
    const evidencePath = `${fixture.info.logPath}.routine-check.json`;
    writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
    console.info(JSON.stringify({ logPath: fixture.info.logPath, evidencePath }));
    await fixture.close();
  }
}, 180_000);
