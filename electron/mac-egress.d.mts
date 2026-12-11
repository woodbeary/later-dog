import type { Socket, NetConnectOpts } from "node:net";
import type { EgressHolder } from "./mac-egress-frames.mjs";

export declare const WEB_PORTS: readonly number[];
export declare const RETRY_STEPS_MS: readonly number[];
export declare const EGRESS_PATH: string;
export declare const SETTLE_MS: number;
export declare function publicAddress(address: unknown): boolean;
export declare const OWN_SITE_BITS: number;
export type OwnNetwork = [bytes: number[], bits: number];
export declare function ownNetworks(interfaces?: NodeJS.Dict<Array<{ address: string; cidr: string | null; internal: boolean }>>): OwnNetwork[];
export declare function onOwnNetwork(address: string, networks: readonly OwnNetwork[]): boolean;
export declare function egressUrl(origin: string, grantId: string): string;
export interface MacEgressClock {
  setTimeout(work: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}
export interface MacEgressClient {
  start(options: { origin: string; grantId: string; secret: string; live?: () => boolean }): void;
  stop(): void;
  homeHolds(holder: EgressHolder): void;
  connected(): boolean;
  streams(): number;
}
export declare function createMacEgress(options?: {
  cookie?: (origin: string) => Promise<string> | string;
  WebSocket?: new (url: string, init: { headers: Record<string, string> }) => unknown;
  dial?: (options: NetConnectOpts & { host: string; port: number; family?: number }) => Socket;
  lookup?: (host: string) => Promise<Array<{ address: string; family: number }>>;
  clock?: MacEgressClock;
  now?: () => number;
  ports?: readonly number[];
  vetAddress?: (address: string) => boolean;
  networks?: () => OwnNetwork[];
  onChange?: () => void;
}): MacEgressClient;
