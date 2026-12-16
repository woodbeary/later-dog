import { boxMachine, type BoxMachine } from "./box-machine.ts";
import type { KeeperExec } from "./tab-keeper.ts";

const KEY = /^screen:([\w-]{1,64})$/;
const RUN_MS = 60_000;
const OWN_BROWSER = [
  'LATERDOG_PAGE_CDP_PORT=$(ps -ww -u "$(id -u)" -o args= | grep -F -- "--user-data-dir=${HOME%/home}/chromium " | head -n 1 | grep -o -- "--remote-debugging-port=[0-9]*" | tail -n 1 | cut -d = -f 2)',
  '[ -n "$LATERDOG_PAGE_CDP_PORT" ] || exit 0',
].join("\n");

export const boxTabsKey = (dog: string): string => `screen:${dog}`;
export const boxTabsDog = (key: string): string | null => KEY.exec(key)?.[1] ?? null;

export interface BoxTabsDeps {
  isOpen(dog: string): Promise<boolean>;
  machine?: (dog: string) => { box: Pick<BoxMachine["box"], "exec"> };
}

export async function runBesideScreen(dog: string, command: string, deps: BoxTabsDeps): Promise<KeeperExec> {
  if (!(await deps.isOpen(dog))) return { ok: true, stdout: "" };
  const ran = await (deps.machine ?? boxMachine)(dog).box.exec(`${OWN_BROWSER}\n${command}`, RUN_MS);
  return { ok: ran.exitCode === 0, stdout: ran.stdout };
}
