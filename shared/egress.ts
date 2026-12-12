export type EgressWhy = "off" | "no-mac" | "mac-offline" | "mac-needs-update" | "mac-never";
export interface EgressMacView { id: string; name: string; online: boolean; ready: boolean }
export interface EgressView { on: boolean; via: "mac" | "cloud"; mac: EgressMacView | null; why?: EgressWhy; limits: string }
