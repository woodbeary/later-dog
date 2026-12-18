import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { writeFileAtomic } from "../atomic.ts";
import { DATA_DIR } from "../config.ts";
import type { EgressView, EgressWhy } from "../../shared/egress.ts";

export type { EgressMacView, EgressView, EgressWhy } from "../../shared/egress.ts";

export const MAC_EGRESS_FILE = "mac-egress.json";
export const EGRESS_LIMITS = "Some traffic still leaves from later.dog Cloud: turns someone other than the owner started, model providers, package registries and git hosts, web search run by the model provider, tools that ignore proxy settings, git over SSH, engines that run in later.dog Cloud itself or in the warm engine pool, a dog's browser once half a minute has passed since the owner's last turn on its computer ended, and engines opened before the setting changed, until they are opened again. Work left running on a computer after its turn ends leaves from later.dog Cloud, from half a minute after one of the owner's turns and at once after anyone else's, until one of the owner's turns runs on that computer again, and then through the Mac.";

export interface EgressSetting { on: boolean }
export interface EgressFacts {
  setting: EgressSetting;
  macs: ReadonlyArray<{ id: string; name: string; online: boolean; lastSeenAt: number }>;
  tunnel: { id: string; name: string } | null;
  mode(id: string): "ask" | "always" | "never";
  advertises(id: string): boolean;
}

const saved = z.object({ version: z.literal(1), on: z.boolean() }).strict();

export function egressSetting(dataDir: string = DATA_DIR): EgressSetting {
  try {
    return { on: saved.parse(JSON.parse(readFileSync(join(dataDir, MAC_EGRESS_FILE), "utf8"))).on };
  } catch {
    return { on: false };
  }
}

export function saveEgressSetting(on: boolean, dataDir: string = DATA_DIR): boolean {
  const changed = egressSetting(dataDir).on !== on;
  writeFileAtomic(join(dataDir, MAC_EGRESS_FILE), JSON.stringify({ version: 1, on }), { mode: 0o600 });
  return changed;
}

type KnownMac = EgressFacts["macs"][number];

const byId = (a: KnownMac, b: KnownMac) => (a.id === b.id ? 0 : a.id < b.id ? -1 : 1);

function macsInChoiceOrder(facts: EgressFacts): KnownMac[] {
  const carries = (mac: KnownMac) => Number(facts.advertises(mac.id));
  const online = facts.macs.filter(mac => mac.online).sort((a, b) => carries(b) - carries(a) || byId(a, b));
  const offline = facts.macs.filter(mac => !mac.online).sort((a, b) => b.lastSeenAt - a.lastSeenAt || byId(a, b));
  return [...online, ...offline];
}

export function egressView(facts: EgressFacts): EgressView {
  const { on } = facts.setting;
  const known = macsInChoiceOrder(facts);
  const tunnel = facts.tunnel;
  const chosen = tunnel
    ? known.find(mac => mac.id === tunnel.id) ?? { id: tunnel.id, name: tunnel.name, online: true }
    : known[0];
  const mac = chosen ? { id: chosen.id, name: chosen.name, online: chosen.online, ready: tunnel?.id === chosen.id } : null;
  const cloud = (why: EgressWhy): EgressView => ({ on, via: "cloud", mac, why, limits: EGRESS_LIMITS });
  if (!on) return cloud("off");
  if (!mac) return cloud("no-mac");
  if (facts.mode(mac.id) === "never") return cloud("mac-never");
  if (mac.ready) return { on, via: "mac", mac, limits: EGRESS_LIMITS };
  if (mac.online && !facts.advertises(mac.id)) return cloud("mac-needs-update");
  return cloud("mac-offline");
}

export function egressAnnouncer(view: () => EgressView, announce: (view: EgressView) => void): () => void {
  let announced = view();
  return () => {
    const next = view();
    if (isDeepStrictEqual(next, announced)) return;
    announced = next;
    announce(next);
  };
}
