import { readBoxScreens, setBoxScreen } from "./box-screen.ts";

export interface BoxDefaultDeps {
  file: string;
  dogs(): readonly string[];
  boxCloud(): boolean;
  log?: (line: string) => void;
}

export function boxIsOn(deps: Pick<BoxDefaultDeps, "file" | "boxCloud">): boolean {
  return deps.boxCloud() && readBoxScreens(deps.file).size > 0;
}

export function startBoxDefault(deps: BoxDefaultDeps) {
  const log = deps.log ?? ((line: string) => console.log(line));
  const known = new Set(deps.dogs());
  return {
    notice(change: { type: string; botId?: string }): boolean {
      if (change.type === "bot.deleted" && change.botId) { known.delete(change.botId); return false; }
      if (change.type !== "bot" || !change.botId || known.has(change.botId)) return false;
      known.add(change.botId);
      if (!boxIsOn(deps)) return false;
      setBoxScreen(deps.file, change.botId, true);
      log(`box default: new dog ${change.botId.slice(0, 8)} starts on the personal box`);
      return true;
    },
  };
}
