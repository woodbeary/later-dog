import type { Refusal } from "./auth";

export const PREVIEWS_PER_COMPUTER = 10;
export const PREVIEW_PORT_MIN = 1024;
export const PREVIEW_PORT_MAX = 32767;
export const PREVIEW_BLOCKED_PORTS: ReadonlyArray<readonly [number, number]> = [[5900, 5999], [6080, 6080], [9222, 9399]];
export const PREVIEW_COMMAND_MAX_CHARS = 2000;
export const PREVIEW_CWD_MAX_CHARS = 1024;
export const PREVIEW_NAME_MAX_CHARS = 60;
export const PREVIEW_HOME = "/home/dog";
export const PREVIEW_CONTROL = "/.well-known/laterdog-preview/";
export const PREVIEW_START_PATH = `${PREVIEW_CONTROL}start`;
export const PREVIEW_START_GRACE_MS = 120_000;
export const PREVIEW_OPEN_WAIT_MS = 45_000;
export const PREVIEW_LOG_TAIL_BYTES = 4000;

const LABEL = /^([a-z2-7]{26})([a-z2-7]{12})$/;
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

export type PreviewTarget = { kind: "outside" } | { kind: "unknown" } | { kind: "link"; secret: string; computerId: string };

export function previewDomain(raw: string | undefined): string | undefined {
  const domain = raw?.trim().toLowerCase().replace(/\.$/, "") ?? "";
  return DOMAIN.test(domain) ? domain : undefined;
}

export function previewTarget(hostname: string, domain: string | undefined): PreviewTarget {
  if (!domain) return { kind: "outside" };
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === domain) return { kind: "unknown" };
  if (!host.endsWith(`.${domain}`)) return { kind: "outside" };
  const match = LABEL.exec(host.slice(0, -(domain.length + 1)));
  return match ? { kind: "link", secret: match[1]!, computerId: `cmp_${match[2]!}` } : { kind: "unknown" };
}

export function previewUrl(domain: string, secret: string, computerId: string): string {
  return `https://${secret}${computerId.slice("cmp_".length)}.${domain}/`;
}

export interface PreviewInput {
  port: number;
  command: string;
  cwd: string;
  name?: string;
  start: boolean;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; refusal: Refusal };

const bad = (code: string, message: string): Parsed<never> => ({ ok: false, refusal: { status: 400, code, message } });

// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

export function blockedPort(port: number): boolean {
  return PREVIEW_BLOCKED_PORTS.some(([low, high]) => port >= low && port <= high);
}

export function parsePreviewPort(raw: unknown): Parsed<number> {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < PREVIEW_PORT_MIN || raw > PREVIEW_PORT_MAX || blockedPort(raw)) {
    return bad("invalid_port", `port must be a whole number from ${PREVIEW_PORT_MIN} to ${PREVIEW_PORT_MAX}, other than the desktop's own ports (5900 to 5999, 6080 and 9222 to 9399).`);
  }
  return { ok: true, value: raw };
}

export function previewCwd(raw: string): string {
  const cwd = raw.trim();
  if (cwd === "" || cwd === "~") return PREVIEW_HOME;
  if (cwd.startsWith("~/")) return `${PREVIEW_HOME}/${cwd.slice(2)}`;
  return cwd.startsWith("/") ? cwd : `${PREVIEW_HOME}/${cwd}`;
}

export function parsePreviewInput(body: unknown): Parsed<PreviewInput> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return bad("invalid_body", 'The body must be a JSON object with a "port" and a "command".');
  const fields = body as Record<string, unknown>;
  const port = parsePreviewPort(fields.port);
  if (!port.ok) return port;
  const command = typeof fields.command === "string" ? fields.command.trim() : "";
  if (!command || command.length > PREVIEW_COMMAND_MAX_CHARS || command.includes("\u0000")) {
    return bad("invalid_command", `command must be 1 to ${PREVIEW_COMMAND_MAX_CHARS} characters: the command that starts the server.`);
  }
  if (fields.cwd !== undefined && fields.cwd !== null && (typeof fields.cwd !== "string" || fields.cwd.length > PREVIEW_CWD_MAX_CHARS || CONTROL.test(fields.cwd))) {
    return bad("invalid_cwd", `cwd must be a folder path of at most ${PREVIEW_CWD_MAX_CHARS} characters.`);
  }
  let name: string | undefined;
  if (fields.name !== undefined && fields.name !== null) {
    name = typeof fields.name === "string" ? fields.name.trim() : "";
    if (!name || name.length > PREVIEW_NAME_MAX_CHARS || CONTROL.test(name)) return bad("invalid_name", `name must be 1 to ${PREVIEW_NAME_MAX_CHARS} printable characters.`);
  }
  if (fields.start !== undefined && typeof fields.start !== "boolean") return bad("invalid_start", "start must be true or false.");
  return { ok: true, value: { port: port.value, command, cwd: previewCwd(typeof fields.cwd === "string" ? fields.cwd : ""), ...(name ? { name } : {}), start: fields.start !== false } };
}

export interface PreviewStart {
  at: number;
  generation: number;
  outcome: "starting" | "answering" | "failed";
  reason?: string;
  ms?: number;
}

export interface PreviewLink {
  id: string;
  secret: string;
  port: number;
  command: string;
  cwd: string;
  name?: string;
  createdAt: number;
  updatedAt: number;
  openedAt?: number;
  lastStart?: PreviewStart;
}

export type Serving =
  | { state: "asleep" | "waking" | "starting" | "answering" | "stopped" | "ended" }
  | { state: "failed"; reason: string; log?: string }
  | { state: "unavailable"; reason: string };

export interface PreviewView {
  id: string;
  url: string;
  port: number;
  command: string;
  cwd: string;
  name?: string;
  createdAt: string;
  openedAt?: string;
  lastStart?: Omit<PreviewStart, "at" | "generation"> & { at: string };
  serving?: Serving;
}

const iso = (ms: number) => new Date(ms).toISOString();

export function previewView(link: PreviewLink, domain: string, computerId: string, serving?: Serving): PreviewView {
  const start = link.lastStart;
  return {
    id: link.id,
    url: previewUrl(domain, link.secret, computerId),
    port: link.port,
    command: link.command,
    cwd: link.cwd,
    ...(link.name ? { name: link.name } : {}),
    createdAt: iso(link.createdAt),
    ...(link.openedAt === undefined ? {} : { openedAt: iso(link.openedAt) }),
    ...(start ? { lastStart: { outcome: start.outcome, at: iso(start.at), ...(start.reason ? { reason: start.reason } : {}), ...(start.ms === undefined ? {} : { ms: start.ms }) } } : {}),
    ...(serving ? { serving } : {}),
  };
}

export type VisitorState = { state: "waking" | "starting" | "answering" | "failed" | "stopped" | "ended" } | { state: "unavailable" | "asleep"; message: string };

export const VISITOR_ASLEEP = "The computer didn't start. Try again in a minute.";

export function visitorState(serving: Serving): VisitorState {
  switch (serving.state) {
    case "unavailable":
      return { state: "unavailable", message: serving.reason };
    case "asleep":
      return { state: "asleep", message: VISITOR_ASLEEP };
    case "failed":
      return { state: "failed" };
    default:
      return { state: serving.state };
  }
}

const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"]);
const FORWARDING = new Set(["host", "forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-port", "x-forwarded-proto", "x-real-ip", "true-client-ip", "cdn-loop"]);
const SOCKET_HANDSHAKE = new Set(["sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions"]);
const CLOUDFLARE_COOKIE = /^(?:__cf|cf_|_cfuvid$)/;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "[::1]", "[::]"]);

export interface Origins {
  preview: string;
  port: number;
}

export const upstreamOrigin = (port: number) => `http://localhost:${port}`;

function withoutCloudflareCookies(cookie: string): string {
  return cookie
    .split(";")
    .map((pair) => pair.trim())
    .filter((pair) => pair && !CLOUDFLARE_COOKIE.test(pair.split("=")[0]!.trim()))
    .join("; ");
}

export function upstreamHeaders(incoming: Headers, origins: Origins, options: { socket?: boolean } = {}): Headers {
  const headers = new Headers();
  for (const [name, value] of incoming) {
    if (HOP_BY_HOP.has(name) || FORWARDING.has(name) || name.startsWith("cf-") || (options.socket && SOCKET_HANDSHAKE.has(name))) continue;
    headers.append(name, value);
  }
  const local = upstreamOrigin(origins.port);
  if (headers.get("origin") === origins.preview) headers.set("origin", local);
  const referer = headers.get("referer");
  if (referer && (referer === origins.preview || referer.startsWith(`${origins.preview}/`))) headers.set("referer", local + referer.slice(origins.preview.length));
  const cookie = headers.get("cookie");
  if (cookie !== null) {
    const kept = withoutCloudflareCookies(cookie);
    if (kept) headers.set("cookie", kept);
    else headers.delete("cookie");
  }
  if (options.socket) headers.set("upgrade", "websocket");
  return headers;
}

export function downstreamLocation(location: string, origins: Origins): string {
  let url: URL;
  try {
    url = new URL(location);
  } catch {
    return location;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !LOCAL_HOSTS.has(url.hostname) || url.port !== String(origins.port)) return location;
  return `${origins.preview}${url.pathname}${url.search}${url.hash}`;
}

export function hostOnlyCookie(setCookie: string): string {
  const [pair, ...attributes] = setCookie.split(";");
  return [pair!, ...attributes.filter((attribute) => !/^\s*domain\s*(?:=|$)/i.test(attribute))].join(";");
}

const DROPPED_RESPONSE = new Set([...HOP_BY_HOP, "clear-site-data", "alt-svc", "content-length", "set-cookie", "referrer-policy", "x-robots-tag"]);

export function downstreamHeaders(incoming: Headers, origins: Origins): Headers {
  const headers = new Headers();
  for (const [name, value] of incoming) {
    if (DROPPED_RESPONSE.has(name)) continue;
    headers.append(name, name === "location" ? downstreamLocation(value, origins) : value);
  }
  for (const cookie of incoming.getSetCookie()) headers.append("set-cookie", hostOnlyCookie(cookie));
  headers.set("referrer-policy", "same-origin");
  headers.set("x-robots-tag", "noindex, nofollow");
  return headers;
}

export const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

export function isNavigation(request: Request): boolean {
  if (request.method !== "GET") return false;
  const mode = request.headers.get("sec-fetch-mode");
  if (mode) return mode === "navigate";
  return (request.headers.get("accept") ?? "").includes("text/html");
}

export function sameOriginCall(request: Request, origin: string): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") return false;
  const from = request.headers.get("origin");
  return from === null || from === origin;
}

export type PreviewMode = "check" | "start" | "retry" | "restart" | "stop";

export const PREVIEW_SCRIPT = String.raw`set -u
mode=$1; id=$2; gen=$3; port=$4; cwd=$5
dir="$HOME/.laterdog/previews"
mkdir -p -m 700 "$dir" || exit 50
pidfile="$dir/$id.pid"; exitfile="$dir/$id.exit"; logfile="$dir/$id.log"
p=""
ours() { [ -f "$pidfile" ] && read -r g p < "$pidfile" && [ "$g" = "$gen" ] && [ -n "$p" ] && kill -0 -- "-$p" 2>/dev/null; }
stop() {
  if ours; then
    kill -TERM -- "-$p" 2>/dev/null
    n=0; while kill -0 -- "-$p" 2>/dev/null && [ "$n" -lt 20 ]; do sleep 0.25; n=$((n + 1)); done
    kill -KILL -- "-$p" 2>/dev/null
  fi
  rm -f "$pidfile" "$exitfile"
}
case "$mode" in
  stop) stop; rm -f "$logfile"; echo "state none"; exit 0 ;;
  restart) stop ;;
  retry) ours || rm -f "$exitfile" ;;
esac
if ours; then echo "state running $p"
elif [ -f "$exitfile" ] && read -r g c < "$exitfile" && [ "$g" = "$gen" ]; then echo "state exited $c"
elif [ "$mode" = check ]; then echo "state none"
elif ! cd -- "$cwd" 2>/dev/null; then echo "state nofolder"
else
  : > "$logfile"
  setsid bash -c 'bash -lc "$LATERDOG_PREVIEW_COMMAND"; echo "$1 $?" > "$2"' laterdog-preview "$gen" "$exitfile" > "$logfile" 2>&1 < /dev/null &
  echo "$gen $!" > "$pidfile"
  echo "state started $!"
fi
hex=$(printf '%04X' "$port")
awk -v want=":$hex" '$4 == "0A" && substr($2, length($2) - 4) == want { print "listen " $2 }' /proc/net/tcp /proc/net/tcp6 2>/dev/null
if [ -s "$logfile" ]; then echo "log"; tail -c ${PREVIEW_LOG_TAIL_BYTES} "$logfile"; fi
exit 0`;

export function previewScriptArgs(mode: PreviewMode, link: Pick<PreviewLink, "id" | "port" | "cwd">, generation: number): string[] {
  return ["bash", "-c", PREVIEW_SCRIPT, "laterdog-preview", mode, link.id, String(generation), String(link.port), link.cwd];
}

export function previewScriptEnv(base: Readonly<Record<string, string>>, link: Pick<PreviewLink, "port" | "command">): Record<string, string> {
  return { ...base, PORT: String(link.port), HOST: "0.0.0.0", LATERDOG_PREVIEW_COMMAND: link.command };
}

export interface PreviewProcess {
  state: "running" | "started" | "exited" | "none" | "nofolder" | "unknown";
  exitCode?: number;
  listening: string[];
  log: string;
}

export function parsePreviewProcess(stdout: string): PreviewProcess {
  const marker = stdout.indexOf("\nlog\n");
  const head = marker === -1 ? stdout : stdout.slice(0, marker);
  const log = marker === -1 ? "" : stdout.slice(marker + "\nlog\n".length);
  const lines = head.split("\n").map((line) => line.trim()).filter(Boolean);
  const listening = lines.filter((line) => line.startsWith("listen ")).map((line) => line.slice("listen ".length));
  const [, state = "unknown", detail] = (lines.find((line) => line.startsWith("state ")) ?? "").split(" ");
  const known = ["running", "started", "exited", "none", "nofolder"].includes(state) ? (state as PreviewProcess["state"]) : "unknown";
  const exitCode = known === "exited" && /^\d+$/.test(detail ?? "") ? Number(detail) : undefined;
  return { state: known, ...(exitCode === undefined ? {} : { exitCode }), listening, log };
}

const LOOPBACK_V6 = "00000000000000000000000001000000";
const LOOPBACK_MAPPED = /^0000000000000000FFFF0000[0-9A-F]{6}7F$/;

export function loopbackOnly(listening: readonly string[]): boolean {
  if (listening.length === 0) return false;
  return listening.every((address) => {
    const host = address.split(":")[0] ?? "";
    return host.length === 8 ? host.endsWith("7F") : host === LOOPBACK_V6 || LOOPBACK_MAPPED.test(host);
  });
}

export const LOOPBACK_REASON = (port: number) =>
  `The server on port ${port} listens on 127.0.0.1 only, so the link can't reach it. Start it on 0.0.0.0 instead (for Vite add --host 0.0.0.0; most servers take --host 0.0.0.0 or read HOST, which the link sets to 0.0.0.0).`;
