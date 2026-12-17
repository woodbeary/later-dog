import type { ConnectorCardData } from "../../shared/wire";

export const UNASSIGNED_SECTION_ID = "builtin:bots";
export const HIDDEN_SECTION_ID = "builtin:hidden";

const USER_SECTION_PREFIX = "section:";

export type SidebarSectionId = string;
export type SectionDropPlace = "before" | "after";
export type SidebarDensityMode = "comfortable" | "icons";

export type SidebarBot = {
  id: string;
  chiefOfStaff?: boolean;
  section?: string;
  pinned?: boolean;
  hidden?: boolean;
};

export type SidebarGroup = {
  id: string;
  section?: string;
  dm?: boolean;
};

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

export function userSectionId(name: string): SidebarSectionId {
  return `${USER_SECTION_PREFIX}${name}`;
}

export function userSectionName(id: SidebarSectionId): string | null {
  if (!id.startsWith(USER_SECTION_PREFIX)) return null;
  return id.slice(USER_SECTION_PREFIX.length);
}

export type SidebarConnectorPreviewKey = "connectors.card.connected" | "connectors.card.waiting" | "connectors.card.connectSecurely";

export function sidebarConnectorPreview(
  connector: Pick<ConnectorCardData, "label" | "status" | "dismissed">,
  say: (key: SidebarConnectorPreviewKey) => string,
): string {
  if (connector.dismissed) return connector.label;
  const key: SidebarConnectorPreviewKey = connector.status === "connected"
    ? "connectors.card.connected"
    : connector.status === "authorizing" ? "connectors.card.waiting" : "connectors.card.connectSecurely";
  return `${connector.label} · ${say(key)}`;
}

export function sidebarLayoutInteractive(density: SidebarDensityMode): boolean {
  return density !== "icons";
}

export function sidebarSectionCollapsed(
  id: SidebarSectionId,
  collapsedIds: SidebarSectionId[],
  density: SidebarDensityMode,
): boolean {
  return sidebarLayoutInteractive(density) && collapsedIds.includes(id);
}

export function partitionSidebarBots<T extends SidebarBot>(bots: T[]) {
  const visible = bots.filter((bot) => !bot.hidden);
  const pinnedBots = visible
    .filter((bot) => Boolean(bot.pinned))
    .sort((a, b) => Number(Boolean(b.chiefOfStaff)) - Number(Boolean(a.chiefOfStaff)));
  const sectionedBots = visible.filter((bot) => !bot.pinned && Boolean(bot.section));
  const unsectionedBots = visible.filter((bot) => !bot.pinned && !bot.section);
  const hiddenBots = bots.filter((bot) => bot.hidden);
  return { pinnedBots, sectionedBots, unsectionedBots, hiddenBots };
}

export const PINNED_TILES = { tilePx: 92, gapPx: 4, mostRows: 4 } as const;

export function pinnedTilesMaxHeight(): string {
  const rowPx = PINNED_TILES.tilePx + PINNED_TILES.gapPx;
  return `round(down, min(40vh, ${rowPx * PINNED_TILES.mostRows}px), ${rowPx}px)`;
}

export type SidebarChat = {
  tasks?: ReadonlyArray<{ createdAt: number; updatedAt?: number }>;
  messages?: ReadonlyArray<{ at: number }>;
};

export function chatActivityAt(chat: SidebarChat): number {
  const stamps = (chat.tasks ?? []).map((task) => task.updatedAt ?? task.createdAt);
  return Math.max(0, chat.messages?.at(-1)?.at ?? 0, ...stamps);
}

export function recentFirst<T>(rows: readonly T[], chatOf: (row: T) => SidebarChat): T[] {
  return rows
    .map((row, index) => ({ row, index, at: chatActivityAt(chatOf(row)) }))
    .sort((a, b) => b.at - a.at || a.index - b.index)
    .map(({ row }) => row);
}

export type SectionChat<Room, Dog> = { kind: "room"; chat: Room } | { kind: "dog"; chat: Dog };

export function sectionChats<Room extends SidebarChat, Dog extends SidebarChat>(rooms: readonly Room[], dogs: readonly Dog[]): Array<SectionChat<Room, Dog>> {
  const rows: Array<SectionChat<Room, Dog>> = [
    ...rooms.map((chat) => ({ kind: "room" as const, chat })),
    ...dogs.map((chat) => ({ kind: "dog" as const, chat })),
  ];
  return recentFirst(rows, (row) => row.chat);
}

export function partitionSidebarGroups<T extends SidebarGroup>(groups: T[]) {
  const rooms = groups.filter((group) => !group.dm);
  const sectionedRooms = rooms.filter((group) => Boolean(group.section));
  const unsectionedRooms = rooms.filter((group) => !group.section);
  return { sectionedRooms, unsectionedRooms };
}

export function orderPinnedBots<T extends SidebarBot & { pinRank?: number }>(pinned: T[], savedOrder: readonly string[]): T[] {
  const served = (bot: T) => (typeof bot.pinRank === "number" && Number.isFinite(bot.pinRank) ? bot.pinRank : Number.MAX_SAFE_INTEGER);
  const saved = (bot: T) => {
    const index = savedOrder.indexOf(bot.id);
    return index < 0 ? Number.MAX_SAFE_INTEGER : index;
  };
  return pinned
    .map((bot, index) => ({ bot, index }))
    .sort((a, b) => served(a.bot) - served(b.bot) || Number(Boolean(b.bot.chiefOfStaff)) - Number(Boolean(a.bot.chiefOfStaff)) || saved(a.bot) - saved(b.bot) || a.index - b.index)
    .map(({ bot }) => bot);
}

export function withPinRanks<T extends { id: string; pinned?: boolean; pinRank?: number }>(bots: readonly T[], order: readonly string[]): T[] {
  return bots.map((bot) => (bot.pinned && order.includes(bot.id) ? { ...bot, pinRank: order.indexOf(bot.id) + 1 } : bot));
}

export function hasLoosePins(pinned: ReadonlyArray<{ pinRank?: number }>): boolean {
  return pinned.length > 1 && pinned.some((bot) => typeof bot.pinRank !== "number");
}

export function sidebarSectionNames(saved: readonly string[], records: ReadonlyArray<{ section?: string }>): string[] {
  const names = unique([...saved]);
  for (const record of records) if (record.section && !names.includes(record.section)) names.push(record.section);
  return names;
}

export function moveSection(
  ids: SidebarSectionId[],
  id: SidebarSectionId,
  direction: -1 | 1,
): SidebarSectionId[] {
  const index = ids.indexOf(id);
  const destination = index + direction;
  if (index < 0 || destination < 0 || destination >= ids.length) return ids;
  const result = [...ids];
  const [moved] = result.splice(index, 1);
  result.splice(destination, 0, moved!);
  return result;
}

export function placeSection(
  ids: SidebarSectionId[],
  fromId: SidebarSectionId,
  targetId: SidebarSectionId,
  place: SectionDropPlace,
): SidebarSectionId[] {
  if (fromId === targetId || !ids.includes(fromId) || !ids.includes(targetId)) return ids;
  const result = ids.filter((id) => id !== fromId);
  let destination = result.indexOf(targetId);
  if (place === "after") destination += 1;
  result.splice(destination, 0, fromId);
  return result;
}
