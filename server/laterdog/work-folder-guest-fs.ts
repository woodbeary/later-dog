import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { engineComputer } from "../computers.ts";
import { processStreamLink } from "./engine-computer.ts";
import type { EngineLink } from "./engine-remote.ts";
import type { RunBox } from "./computer-runs.ts";
import { folderError } from "./work-folder-namespace.ts";
import type { FolderScope } from "./work-folder-locations.ts";
import type { WorkFolderGrant } from "../../shared/work-folder-store.ts";

export type FsRequest = { op: string; root: string; path: string; handle?: string; newPath?: string; source?: string; [key: string]: unknown };
export type FsReply = { ok: boolean; errno?: string; handle?: string; [key: string]: unknown };
export type FolderMachine = Awaited<ReturnType<typeof engineComputer>>;
type MountedGuestFolder = { path: string; grant: WorkFolderGrant; aliases?: { name: string; target: string }[]; linkProjects?: string[] };
export type SyncFolder = (machine: FolderMachine, folder: MountedGuestFolder, action: "hydrate" | "checkpoint") => Promise<void>;

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const helperBytes = () => readFile("/app/cloud/bin/laterdog-work-folder-mount");
let payload: Promise<{ bytes: Buffer; hash: string }> | undefined;
async function guestBinary(box: RunBox): Promise<string> {
  const { bytes, hash } = await (payload ??= helperBytes().then(bytes => ({ bytes, hash: createHash("sha256").update(bytes).digest("hex") })));
  const directory = "/home/dog/.laterdog-engine/fs-tools/" + hash;
  const target = directory + "/laterdog-work-folder-mount";
  const verify = "printf '%s  %s\\n' " + quote(hash) + " " + quote(target) + " | sha256sum -c --status";
  if ((await box.exec(verify, 15_000)).exitCode === 0) return target;
  const temporary = directory + "/incoming-" + randomUUID();
  if ((await box.exec("umask 077 && mkdir -p " + quote(directory) + " && mkdir " + quote(temporary), 20_000)).exitCode !== 0) throw folderError("EIO");
  try {
    for (let offset = 0, i = 0; offset < bytes.length; offset += 1024 * 1024, i++) {
      await box.write(temporary + "/part-" + String(i).padStart(6, "0"), bytes.subarray(offset, offset + 1024 * 1024));
    }
    const file = temporary + "/assembled";
    const install = "cat " + quote(temporary) + "/part-* > " + quote(file) + " && printf '%s  %s\\n' " + quote(hash) + " " + quote(file) +
      " | sha256sum -c --status && chmod 0700 " + quote(file) + " && mv -f " + quote(file) + " " + quote(target) + " && " + verify;
    if ((await box.exec(install, 30_000)).exitCode !== 0) throw folderError("EIO");
  } finally {
    await box.exec("rm -f " + quote(temporary) + "/part-* " + quote(temporary + "/assembled") + " && rmdir " + quote(temporary), 15_000).catch(() => {});
  }
  return target;
}

export const GUEST_DIAGNOSTIC_BYTES = 2048;

export class GuestFsChannel {
  private pending = new Map<string, { resolve: (r: FsReply) => void; reject: (e: Error) => void }>();
  private stopped = false;
  private sequence = 0;
  private why?: string;
  private said = "";
  readonly ready: Promise<void>;
  private fail = (_why: string) => {};
  private readonly link: EngineLink;
  constructor(link: EngineLink) {
    this.link = link;
    let started = () => {};
    this.ready = new Promise<void>((resolve, reject) => {
      started = resolve;
      this.fail = (why: string) => {
        if (!this.stopped) this.why = why;
        this.stopped = true;
        reject(folderError("EIO"));
        for (const request of this.pending.values()) request.reject(folderError("EIO"));
        this.pending.clear();
      };
    });
    void this.ready.catch(() => {});
    link.on("close", (why: unknown) => this.fail(typeof why === "string" && why ? why : "connection closed"));
    link.on("error", (error: unknown) => this.fail(error instanceof Error ? error.message : "connection failed"));
    link.on("diagnostic", (text: unknown) => { if (typeof text === "string") this.said = (this.said + text).slice(-GUEST_DIAGNOSTIC_BYTES); });
    link.on("line", (line: string) => {
      try {
        const value = JSON.parse(line);
        if (value.ready === true && value.version === 1) { started(); return; }
        const id = String(value.id);
        const request = this.pending.get(id);
        if (!request || typeof value.response?.ok !== "boolean") throw folderError("EIO");
        this.pending.delete(id);
        request.resolve(value.response);
      } catch {
        this.fail("the folder helper sent an unreadable reply");
        link.close();
      }
    });
  }
  get closed(): boolean { return this.stopped; }
  get reason(): string | undefined {
    if (!this.stopped) return undefined;
    const said = this.said.trim().replace(/\s+/g, " ");
    return said ? `${this.why}: ${said}` : this.why;
  }
  async call(request: FsRequest): Promise<FsReply> {
    if (this.stopped) throw folderError("EIO");
    const id = String(++this.sequence);
    const timeout = setTimeout(() => this.close(`no answer to ${request.op} in 90 s`), 90_000);
    try {
      return await new Promise<FsReply>((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        this.link.send(JSON.stringify({ id, request }));
      });
    } finally {
      clearTimeout(timeout);
      this.pending.delete(id);
    }
  }
  close(why = "closed by the home"): void {
    this.fail(why);
    this.link.close();
  }
}

export interface GuestFolderAccess {
  channel: GuestFsChannel;
  checkpoint(): Promise<void>;
}

export async function openGuestFolder(
  scope: FolderScope, prepare: (computer: string) => Promise<{ folder: MountedGuestFolder; projects: MountedGuestFolder[] }>, sync: SyncFolder,
  report?: (message: string) => void,
): Promise<GuestFolderAccess> {
  const began = performance.now();
  const seconds = (from: number, to: number) => ((to - from) / 1000).toFixed(1);
  const machine = await engineComputer(scope.owner);
  const ready = performance.now();
  if (!machine.box.computerId) throw folderError("ENODEV");
  const { folder, projects } = await prepare(machine.box.computerId);
  const prepared = performance.now();
  let hydrated = prepared, installed = prepared;
  const hydrate = async () => {
    for (const project of projects) await sync(machine, project, "hydrate");
    await sync(machine, folder, "hydrate");
    hydrated = performance.now();
  };
  const [binary] = await Promise.all([guestBinary(machine.box).finally(() => { installed = performance.now(); }), hydrate()]);
  const channel = new GuestFsChannel(processStreamLink(await machine.stream(), "exec " + quote(binary) + " --stdio --root " + quote(scope.id) + " --directory " + quote(scope.path)));
  const timeout = setTimeout(() => channel.close("the folder helper did not start in 30 s"), 30_000);
  try { await channel.ready; }
  catch (error) {
    report?.(`Work folder helper for ${scope.path} on ${machine.box.computerId} did not start (${channel.reason ?? "unknown"})`);
    throw error;
  } finally { clearTimeout(timeout); }
  const open = performance.now();
  report?.(`Work folder ${scope.path} opened on ${machine.box.computerId} in ${seconds(began, open)} s: computer ${seconds(began, ready)} s, access ${seconds(ready, prepared)} s, helper copy ${seconds(prepared, installed)} s, files ${seconds(prepared, hydrated)} s, helper start ${seconds(Math.max(installed, hydrated), open)} s`);
  return { channel, checkpoint: () => sync(machine, folder, "checkpoint") };
}
