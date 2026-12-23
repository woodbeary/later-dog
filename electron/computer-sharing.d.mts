import type { MacEgressClient } from "./mac-egress.mjs";

export declare const EGRESS_ACTION: "egress";
export declare const NOTHING_RAN: string;
export interface SharedFolder { id: string; name: string; path: string; write: boolean }
export interface SharingState {
  enabled: boolean;
  folders: SharedFolder[];
  terminal: boolean;
  computer: boolean;
  connected?: boolean;
  error?: string;
}
interface Workspace { id: string; name: string; origin: string }
interface Identity { sessionId: string; environmentId: string }
export interface LendingActivityEntry {
  at: number;
  server: string;
  origin: string;
  action: string;
  detail: string;
  ok: boolean;
  error?: string;
}
export interface CloudLendingState {
  on: boolean;
  presence?: boolean;
  name?: string;
  enabled: boolean;
  busy: boolean;
  connected?: boolean;
  egress?: boolean;
  problem?: "connect-first" | "not-cloud" | "waiting" | "asleep" | "paused" | "signed-out" | "account-changed" | "machine-changed";
  error?: string;
}
export interface CloudLendingSnapshot {
  available: boolean;
  screenAvailable: boolean;
  state?: CloudLendingState;
  activity?: LendingActivityEntry[];
  screenSharing?: boolean;
}
export interface CloudLendingBridge {
  state(): Promise<CloudLendingSnapshot>;
  setHome(on: boolean): Promise<CloudLendingSnapshot>;
  setPresence?(on: boolean): Promise<CloudLendingSnapshot>;
  setScreenSharing?(on: boolean): Promise<CloudLendingSnapshot>;
}
export type CloudLendingVerdict = { allow: true } | { pause: string } | { stop: "signed-out" | "account-changed" | "machine-changed" };
export function cloudLendingVerdict(binding: { accountId: string; origin: string } | null | undefined, current: { status: string; accountId: string | null; origin: string | null } | null, env: { origin: string } | null | undefined): CloudLendingVerdict;
export function validateSharedFolders(folders: unknown): Promise<SharedFolder[]>;
export function validSharedOperation(operation: unknown, computerId: string): boolean;
export function computerName(options?: { platform?: string; hostname?: () => string }): Promise<string>;
export function createComputerSharing(options: {
  file: string;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  environments: () => Workspace[];
  enabled?: () => Promise<boolean>;
  protectedPaths?: string[];
  cuaConnection: () => Promise<{ mcpCommand: string; mcpArgs: string[]; mcpEnv?: Record<string, string> } | null>;
  hostControl?: (id: string, signal: AbortSignal) => Promise<{ renew(): Promise<unknown>; release(): Promise<unknown> }>;
  encodeFrame?: (frame: { data: string; mime: string }) => Promise<{ data: string; mime: string }>;
  home?: string;
  activityFile?: string;
  cloud?: () => { status: string; accountId: string | null; origin: string | null } | null;
  onChange?: (summary: {
    lending: string[];
    busy: { env: string; action: string; by?: string } | null;
    connected: boolean;
    sendingPictures: boolean;
    screen: { shared: boolean; viewers: { by: string; controlling: boolean }[] } | null;
  }) => void;
  presence?: {
    begin(job: { id: string; by: string; operation: Record<string, unknown>; grant: unknown; cursor?: (on: boolean, session: string) => Promise<void> }): Promise<void> | void;
    end(id: string): void;
    shownChanged?(): void;
  } | null;
  pairCloud?: (() => Promise<{ origin: string; code: string; expiresAt?: number } | null>) | null;
  primeAccess?: () => Promise<unknown> | unknown;
  computerName?: () => Promise<string> | string;
  retryMs?: number;
  egress?: Pick<MacEgressClient, "start" | "stop" | "homeHolds" | "connected"> | null;
  macScreen?: {
    start(options: { origin: string; grantId: string; secret: string; live: () => boolean }): void;
    stop(): void;
    share?(on: boolean): void;
    watch?(listener: () => void): void;
    viewers?(): { by: string; controlling: boolean }[];
  } | null;
  clock?: { setTimeout(run: () => void, ms: number): unknown; clearTimeout(timer: unknown): void };
}): {
  state(id: string): SharingState;
  activity(id?: string, limit?: number): LendingActivityEntry[];
  identity(env: Workspace): Promise<Identity>;
  observe(env: Workspace): Promise<Identity | null>;
  decline(env: Workspace, identity: Identity): void;
  save(env: Workspace, input: Pick<SharingState, "folders" | "terminal" | "computer">, identity: Identity): Promise<SharingState>;
  revoke(env: Workspace): SharingState;
  forget(env: Workspace): void;
  cloudState(env: Workspace | null | undefined): CloudLendingState;
  setHome(on: boolean): Promise<void>;
  presenceShown(): boolean;
  setPresence(on: boolean): void;
  screenShared(): boolean;
  setScreenSharing(on: boolean): void;
  cloudChanged(): void;
  start(options?: { maintainer?: boolean }): void;
  close(): void;
};
