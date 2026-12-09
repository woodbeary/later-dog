import type { ProviderSnapshot } from "../contracts.ts";
import { execCli } from "../procs.ts";
import { versionPrintedBy, type VersionRun } from "./engine-file-version.ts";

export const CLI_VERSION_WAIT_MS = 8000;

export type CliVersion = { version: string } | { missing: true } | { starting: true } | { failed: true };

const NOT_THERE: ReadonlySet<string> = new Set(["ENOENT", "EACCES", "EPERM"]);

export function notThere(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && NOT_THERE.has(code);
}

export function unreadVersion(error: unknown): Exclude<CliVersion, { version: string }> {
  if (ranOutOfTime(error)) return { starting: true };
  return notThere(error) ? { missing: true } : { failed: true };
}

export function ranOutOfTime(error: unknown): boolean {
  const failure = error as { killed?: unknown; signal?: unknown } | null;
  return Boolean(failure && failure.killed === true && failure.signal === "SIGTERM");
}

export function readCliVersion(
  cli: string,
  env: NodeJS.ProcessEnv,
  parse: (stdout: string, stderr: string) => string | null = (stdout) => stdout.trim() || null,
  waitMs = CLI_VERSION_WAIT_MS,
): Promise<CliVersion> {
  const printedNow = () => new Promise<VersionRun>((resolve) => {
    execCli(cli, ["--version"], { timeout: waitMs, env }, (error, stdout, stderr = "") => {
      resolve(error ? { error } : { printed: { stdout, stderr } });
    });
  });
  return versionPrintedBy(cli, env, printedNow).then((run) => {
    if ("error" in run) return unreadVersion(run.error);
    const version = parse(run.printed.stdout, run.printed.stderr);
    return version ? { version } : { failed: true };
  });
}

export function unreadCli(cli: string, read: Exclude<CliVersion, { version: string }>): ProviderSnapshot {
  if ("starting" in read) return { state: "unavailable", reason: `\`${cli}\` is still starting`, starting: true };
  if ("failed" in read) return { state: "unavailable", reason: beingChecked(`\`${cli}\``), checkFailed: true };
  return { state: "unavailable", reason: `\`${cli}\` CLI not found`, missing: true };
}

export function programMissing(snapshot: ProviderSnapshot): boolean {
  return snapshot.state === "unavailable" && snapshot.missing === true;
}

export function checkUnknown(snapshot: ProviderSnapshot): boolean {
  return snapshot.state === "unavailable" && (snapshot.starting === true || snapshot.checkFailed === true);
}

export function beingChecked(name: string): string {
  return `${name} is still being checked`;
}

export function readingRuns(snapshot: ProviderSnapshot): boolean {
  return snapshot.state === "available" || checkUnknown(snapshot);
}

export function readingReady(snapshot: ProviderSnapshot): boolean {
  return readingRuns(snapshot) && snapshot.authenticated !== false;
}

export function answeredReady(snapshot: ProviderSnapshot): boolean {
  return snapshot.state === "available" && snapshot.authenticated !== false;
}

export const CHECK_GIVE_UP_MS = 10 * 60_000;

export function couldNotCheck(name: string): string {
  return `${name} could not be checked. Choose Check again, or sign in to it again.`;
}

export function shownReading(snapshot: ProviderSnapshot, name: string, unknownForMs: number): ProviderSnapshot {
  if (!checkUnknown(snapshot)) return snapshot;
  if (unknownForMs >= CHECK_GIVE_UP_MS) return { ...snapshot, reason: couldNotCheck(name) };
  return snapshot.checkFailed ? { ...snapshot, reason: beingChecked(name) } : snapshot;
}
