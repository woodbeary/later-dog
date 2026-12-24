import { featureConfigSchema } from "../../server/config.ts";

export type Switches = Readonly<Record<string, boolean>>;

export const TRACK_SWITCHES: Switches = { autoReview: true };

export const SWITCH_NAMES: readonly string[] = Object.keys(featureConfigSchema.shape);

export const BASELINE = "baseline";

export function parseSwitches(text: string): Switches {
  const chosen: Record<string, boolean> = {};
  for (const part of text.split(",").map((entry) => entry.trim()).filter(Boolean)) {
    const [name = "", value, ...rest] = part.split("=");
    if (!SWITCH_NAMES.includes(name)) throw new Error("unknown switch \"" + name + "\"; the switches are " + SWITCH_NAMES.join(", "));
    if (rest.length > 0 || (value !== "true" && value !== "false")) throw new Error("write " + name + "=true or " + name + "=false, not \"" + part + "\"");
    if (Object.hasOwn(chosen, name)) throw new Error("switch " + name + " is named twice");
    chosen[name] = value === "true";
  }
  return chosen;
}

export function parseArm(text: string): Switches {
  if (text.trim() === BASELINE) return {};
  const chosen = parseSwitches(text);
  if (Object.keys(chosen).length === 0) throw new Error("an arm is \"" + BASELINE + "\" or a list such as pageTools=false,codeMap=true");
  return chosen;
}

export function listSwitches(switches: Switches): string {
  return Object.entries(switches).map(([name, value]) => name + "=" + value).join(",");
}

export function armName(chosen: Switches): string {
  return listSwitches(chosen) || BASELINE;
}

export function withTrackSwitches(chosen: Switches): Switches {
  return { ...TRACK_SWITCHES, ...chosen };
}
