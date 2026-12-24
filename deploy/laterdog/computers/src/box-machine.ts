import { collect, outputText } from "./http";
import { FILE_MAX_BYTES, commandEnv, redact, type ExecInput } from "./inputs";
import { engineRelayPath, runProcessStream, type ProcessStreamHost, type StreamSocket } from "./process-stream";
import { DEFAULT_DOG_QUOTA_BYTES, subvolumeAndQuotaScript } from "./box-quota";

export const BOX_PROFILES = "/home/dog/box";
export const ENTER_DOG = "/usr/local/lib/laterdog/enter-dog";
export const ENGINE_ROOT = "/home/dog/.laterdog-engine";
export const FIRST_DOG_UID = 30001;
export const LAST_DOG_UID = 39999;
export const MACHINE_OUTPUT_CAP = 1024 * 1024;

export interface BoxDog { name: string; uid: number }

export const boxHome = (dog: string): string => `${BOX_PROFILES}/${dog}/home`;
export const dogUser = (uid: number): string => `ldbox${uid}`;

export interface DogUsers { next: number; dogs: Record<string, number> }

export function userFor(users: DogUsers, dog: string): { uid: number; users: DogUsers; changed: boolean } {
  const known = users.dogs[dog];
  if (known !== undefined) return { uid: known, users, changed: false };
  if (users.next > LAST_DOG_UID) throw new Error("The box has no dog users left.");
  return { uid: users.next, users: { next: users.next + 1, dogs: { ...users.dogs, [dog]: users.next } }, changed: true };
}

export function machineEnv(dog: BoxDog): Record<string, string> {
  return {
    HOME: boxHome(dog.name),
    USER: "dog",
    LOGNAME: "dog",
    SHELL: "/bin/bash",
    LANG: "C.UTF-8",
    TZ: "UTC",
    NO_AT_BRIDGE: "1",
    LATERDOG_BOX_DOG: dog.name,
  };
}

export const MACHINE_READ_SCRIPT = `f=$1; [ -f "$f" ] || exit 44; size=$(stat -c %s -- "$f") || exit 1; [ "$size" -le ${FILE_MAX_BYTES} ] || exit 45; exec cat -- "$f"`;
export const MACHINE_WRITE_SCRIPT = `f=$1; [ ! -d "$f" ] || exit 48; mkdir -p -- "$(dirname -- "$f")" || exit 47; cat > "$f"`;
export const PLACES = "/var/lib/laterdog/dogs";
export const PLACE_LOCKS = "/run/laterdog-box-locks";
export const DOG_NETWORK_BASE = (10 << 24) | (201 << 16);

export interface DogNetwork { namespace: string; hostLink: string; dogLink: string; hostAddress: string; dogAddress: string }

const dotted = (value: number): string => [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join(".");

export function dogNetwork(uid: number): DogNetwork {
  if (!Number.isInteger(uid) || uid < FIRST_DOG_UID || uid > LAST_DOG_UID) throw new Error(`No network for user ${uid}.`);
  const block = DOG_NETWORK_BASE + (uid - 30000) * 4;
  return { namespace: `ldbox${uid}`, hostLink: `ldh${uid}`, dogLink: `ldd${uid}`, hostAddress: dotted(block + 1), dogAddress: dotted(block + 2) };
}

export function networkScript(uid: number): string[] {
  const net = dogNetwork(uid);
  return [
    `[ -e /run/netns/${net.namespace} ] || ip netns add ${net.namespace}`,
    `ip -n ${net.namespace} link set lo up`,
    `ip link show ${net.hostLink} >/dev/null 2>&1 || ip link add ${net.hostLink} type veth peer name ${net.dogLink} netns ${net.namespace}`,
    `ip addr replace ${net.hostAddress}/30 dev ${net.hostLink}`,
    `ip link set ${net.hostLink} up`,
    `ip -n ${net.namespace} addr replace ${net.dogAddress}/30 dev ${net.dogLink}`,
    `ip -n ${net.namespace} link set ${net.dogLink} up`,
    `ip -n ${net.namespace} route replace default via ${net.hostAddress}`,
  ];
}

export const BROWSER_POLICIES = "browser-policies";
export const SHARED_BROWSER_POLICY = "/etc/chromium/policies/managed/laterdog.json";
export const ENGINE_TOP = ["cli", "relay", "fs-tools", "run", "state", "locks", "turn-file-history", "work-folders"];

export function homeScript(dog: BoxDog, quotaBytes: number = DEFAULT_DOG_QUOTA_BYTES): string {
  const place = `${PLACES}/${dog.name}`;
  const id = String(dog.uid);
  const upper = `${place}/engine-upper`;
  return [
    "set -e",
    `install -d -o 0 -g 0 -m 700 '${PLACE_LOCKS}'`,
    `exec 9>'${PLACE_LOCKS}/${dog.name}.lock'`,
    "flock -x 9",
    `getent group ${id} >/dev/null || groupadd -g ${id} ${dogUser(dog.uid)}`,
    `getent passwd ${id} >/dev/null || useradd -u ${id} -g ${id} -M -d '${boxHome(dog.name)}' -s /bin/bash ${dogUser(dog.uid)}`,
    "chmod 711 /home/dog",
    `install -d -o 0 -g 0 -m 711 '${BOX_PROFILES}' /var/lib/laterdog '${PLACES}' '${place}'`,
    `install -d -o 0 -g 0 -m 755 /data /etc/codex '${ENGINE_ROOT}'`,
    subvolumeAndQuotaScript(`${BOX_PROFILES}/${dog.name}`, quotaBytes),
    `install -d -o ${id} -g ${id} -m 700 '${BOX_PROFILES}/${dog.name}'`,
    `[ -z "$(find '${BOX_PROFILES}/${dog.name}' ! -uid ${id} -print -quit)" ] || chown -R -h ${id}:${id} '${BOX_PROFILES}/${dog.name}'`,
    `install -d -o ${id} -g ${id} -m 700 '${boxHome(dog.name)}' '${place}/data' '${place}/tmp' '${place}/engine-work'`,
    `install -d -o 0 -g 0 -m 755 '${place}/codex' '${place}/codex/laterdog-hooks'`,
    `chown -R -h 0:0 '${place}/codex'`,
    `chmod -R go-w '${place}/codex'`,
    `install -d -o ${id} -g ${id} -m 755 '${upper}' ${ENGINE_TOP.map((part) => `'${upper}/${part}'`).join(" ")}`,
    `install -d -o ${id} -g ${id} -m 755 '${place}/${BROWSER_POLICIES}'`,
    `[ ! -f ${SHARED_BROWSER_POLICY} ] || install -o 0 -g 0 -m 644 ${SHARED_BROWSER_POLICY} '${place}/${BROWSER_POLICIES}/laterdog.json'`,
    `install -d -o 0 -g 0 -m 755 '${place}/engine'`,
    `{ grep -v -E '^(dog|ldbox[0-9]+):' /etc/passwd; echo 'dog:x:${id}:${id}:dog:${boxHome(dog.name)}:/bin/bash'; } > '${place}/passwd.new' && mv '${place}/passwd.new' '${place}/passwd'`,
    `{ grep -v -E '^(dog|ldbox[0-9]+):' /etc/group; echo 'dog:x:${id}:'; } > '${place}/group.new' && mv '${place}/group.new' '${place}/group'`,
    `chmod 644 '${place}/passwd' '${place}/group'`,
    `mountpoint -q '${place}/engine' || mount -t overlay overlay -o 'lowerdir=${ENGINE_ROOT},upperdir=${upper},workdir=${place}/engine-work' '${place}/engine'`,
    ...networkScript(dog.uid),
  ].join("\n");
}

export const CODEX_GUARD_FILES = ["requirements.toml", "laterdog-hooks/guard.cjs"] as const;
const GUARD_FILE_MAX = 256 * 1024;

export function codexGuardScript(dog: BoxDog, files: unknown): string | null {
  if (!Array.isArray(files) || files.length === 0 || files.length > CODEX_GUARD_FILES.length) return null;
  const place = `${PLACES}/${dog.name}/codex`;
  const lines = ["set -eu", `install -d -o 0 -g 0 -m 755 '${place}' '${place}/laterdog-hooks'`, `chown -R -h 0:0 '${place}'`, `chmod -R go-w '${place}'`, 'tmp=$(mktemp)', 'trap \'rm -f "$tmp"\' EXIT'];
  for (const file of files as Array<{ path?: unknown; base64?: unknown }>) {
    const name = typeof file?.path === "string" ? file.path.replace(/^\/etc\/codex\//, "") : "";
    if (!(CODEX_GUARD_FILES as readonly string[]).includes(name)) return null;
    if (typeof file.base64 !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.base64) || file.base64.length > GUARD_FILE_MAX) return null;
    lines.push(`printf %s '${file.base64}' | base64 -d > "$tmp"`, `install -o 0 -g 0 -m 644 "$tmp" '${place}/${name}'`);
  }
  return lines.join("\n");
}

export function asDog(dog: BoxDog, argv: string[]): string[] {
  return [ENTER_DOG, dog.name, String(dog.uid), ...argv];
}

export const ROOM_FOR_A_COMMAND_KB = 1024 * 1024;
export const ROOM_WAIT_S = 120;
export const withRoom = (command: string, waitS = ROOM_WAIT_S): string =>
  `w=0; while [ "$(awk '/MemAvailable/{print $2}' /proc/meminfo)" -lt ${ROOM_FOR_A_COMMAND_KB} ] && [ $w -lt ${waitS} ]; do sleep 1; w=$((w+1)); done\n${command}`;

export interface MachineAnswer { status: number; body?: unknown; bytes?: Uint8Array }

type Exec = Container["exec"];

export const COMMAND_SHELL_LEVEL = "8";

export function dogExec(dog: BoxDog, argv: string[], env: Record<string, string>, cwd: string): [string[], { env: Record<string, string>; cwd: string }] {
  return [asDog(dog, argv), { env: { ...env, SHLVL: COMMAND_SHELL_LEVEL, LATERDOG_CWD: cwd }, cwd: "/" }];
}

async function ran(exec: Exec, dog: BoxDog, argv: string[], options: { env: Record<string, string>; cwd: string; timeoutMs: number; cap: number; stdin?: ReadableStream<Uint8Array> }) {
  const started = Date.now();
  const [command, placed] = dogExec(dog, ["timeout", "--kill-after=5", `${(options.timeoutMs / 1000).toFixed(3)}s`, ...argv], options.env, options.cwd);
  const child = await exec(command, { ...placed, ...(options.stdin ? { stdin: options.stdin } : {}) });
  const stdout = collect(child.stdout as ReadableStream<Uint8Array> | null, options.cap);
  const stderr = collect(child.stderr as ReadableStream<Uint8Array> | null, MACHINE_OUTPUT_CAP);
  const exitCode = await child.exitCode.catch(() => -1);
  const [out, err] = await Promise.all([stdout.settle(2_000), stderr.settle(2_000)]);
  return { exitCode, stdout: out, stderr: err, timedOut: (exitCode === 124 || exitCode === 137) && Date.now() - started >= options.timeoutMs };
}

export async function machineExec(exec: Exec, dog: BoxDog, input: ExecInput): Promise<MachineAnswer> {
  const env = commandEnv(machineEnv(dog), input.env);
  try {
    const result = await ran(exec, dog, ["bash", "-lc", withRoom(input.command, Math.min(ROOM_WAIT_S, Math.floor(input.timeoutMs / 2000)))], { env, cwd: input.cwd ?? boxHome(dog.name), timeoutMs: input.timeoutMs, cap: MACHINE_OUTPUT_CAP });
    return { status: 200, body: { exitCode: result.exitCode, stdout: outputText(result.stdout), stderr: outputText(result.stderr), timedOut: result.timedOut } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: 502, body: { error: { code: "container_error", message: input.env ? redact(message, Object.values(input.env)) : message } } };
  }
}

export async function machineRead(exec: Exec, dog: BoxDog, path: string): Promise<MachineAnswer> {
  const result = await ran(exec, dog, ["bash", "-c", MACHINE_READ_SCRIPT, "laterdog-read", path], { env: machineEnv(dog), cwd: boxHome(dog.name), timeoutMs: 60_000, cap: FILE_MAX_BYTES + 1 });
  if (result.exitCode === 44) return { status: 404, body: { error: { code: "file_not_found", message: `No file at ${path}.` } } };
  if (result.exitCode === 45 || result.stdout.total > FILE_MAX_BYTES) return { status: 413, body: { error: { code: "too_large", message: `The file is larger than ${FILE_MAX_BYTES} bytes.` } } };
  if (result.exitCode !== 0) return { status: 502, body: { error: { code: "read_failed", message: `Reading ${path} failed: ${outputText(result.stderr).trim() || `exit ${result.exitCode}`}` } } };
  return { status: 200, bytes: result.stdout.bytes };
}

export async function machineWrite(exec: Exec, dog: BoxDog, path: string, bytes: Uint8Array): Promise<MachineAnswer> {
  const result = await ran(exec, dog, ["bash", "-c", MACHINE_WRITE_SCRIPT, "laterdog-write", path], { env: machineEnv(dog), cwd: boxHome(dog.name), timeoutMs: 60_000, cap: 4096, stdin: new Blob([bytes]).stream() });
  if (result.exitCode === 48) return { status: 409, body: { error: { code: "is_directory", message: `${path} is a directory.` } } };
  if (result.exitCode === 47) return { status: 409, body: { error: { code: "invalid_parent", message: `Could not create the folders for ${path}: ${outputText(result.stderr).trim()}` } } };
  if (result.exitCode !== 0) return { status: 502, body: { error: { code: "write_failed", message: `Writing ${path} failed: ${outputText(result.stderr).trim() || `exit ${result.exitCode}`}` } } };
  return { status: 200, body: { ok: true } };
}

export function machineProcess(exec: Exec, dog: BoxDog, request: Request, activity: { begin(): void; end(): void }, instance: string): Response {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("Expected a WebSocket upgrade.", { status: 426 });
  const pair = new WebSocketPair();
  const client = pair[0];
  const socket = pair[1];
  socket.accept();
  activity.begin();
  const host: ProcessStreamHost = {
    canKeepEngine: (input) => Boolean(engineRelayPath(input)),
    start: (input, stdin, ongoingEngine) => {
      const relay = ongoingEngine && engineRelayPath(input);
      const [command, placed] = dogExec(dog, streamRoot(instance, relay ? ["node", relay] : ["timeout", "--kill-after=5", "7200s", "bash", "-lc", input.command]), commandEnv(machineEnv(dog), input.env), input.cwd ?? boxHome(dog.name));
      return exec(command, { ...placed, stdin });
    },
    active: () => {},
    finished: () => activity.end(),
  };
  runProcessStream(socket as unknown as StreamSocket, host);
  return new Response(null, { status: 101, webSocket: client });
}

export const USAGE_SCRIPT = "cat /proc/loadavg; nproc; df -B1 / | tail -1; ps -e --no-headers | wc -l";

export interface BoxUsage { load1?: number; cpus?: number; diskTotalBytes?: number; diskUsedBytes?: number; processes?: number }

export function readUsage(text: string): BoxUsage {
  const [loadLine, cpus, disk, processes] = text.trim().split("\n");
  const load1 = loadLine ? Number(loadLine.split(" ")[0]) : Number.NaN;
  const fields = disk?.trim().split(/\s+/) ?? [];
  const usage: BoxUsage = {};
  if (Number.isFinite(load1)) usage.load1 = load1;
  if (Number(cpus) > 0) usage.cpus = Number(cpus);
  if (Number(fields[1]) > 0) { usage.diskTotalBytes = Number(fields[1]); usage.diskUsedBytes = Number(fields[2]); }
  if (Number(processes) > 0) usage.processes = Number(processes);
  return usage;
}

export const REAP_EVERY_MS = 5 * 60_000;

export const BOX_STREAM = "LATERDOG_BOX_STREAM";

export const streamRoot = (instance: string, argv: string[]): string[] => ["bash", "-c", `export ${BOX_STREAM}="$0:$$"; exec "$@"`, instance, ...argv];

export function reapScript(instance: string): string {
  if (!/^[\w-]{1,64}$/.test(instance)) throw new Error("A box object names itself with letters, digits and dashes.");
  return `python3 - ${instance} <<'LATERDOG_REAP'
import os,signal,sys,time
current=sys.argv[1]
key=b'${BOX_STREAM}='
def stream_of(pid):
  try:
    for item in open('/proc/%d/environ'%pid,'rb').read().split(b'\\0'):
      if item.startswith(key):
        instance,_,root=item[len(key):].decode().partition(':')
        return instance,int(root)
  except Exception: pass
  return None
def group_of(pid):
  try:
    s=open('/proc/%d/stat'%pid).read()
    return int(s[s.rindex(')')+2:].split()[2])
  except Exception: return 0
def owner(pid):
  try: return os.stat('/proc/%d'%pid).st_uid
  except Exception: return -1
earlier=[]
for pid in [int(p) for p in os.listdir('/proc') if p.isdigit()]:
  stream=stream_of(pid)
  if stream and stream[0]!=current: earlier.append((pid,stream))
still_open=set(stream for pid,stream in earlier if pid==stream[1])
left=[pid for pid,stream in earlier if stream in still_open and (owner(pid)==1000 or owner(pid)>=${FIRST_DOG_UID}) and (pid==stream[1] or group_of(pid)==stream[1])]
for sig in (signal.SIGTERM,signal.SIGKILL):
  for pid in left:
    try: os.kill(pid,sig)
    except Exception: pass
  end=time.time()+(5 if sig==signal.SIGTERM else 0)
  while time.time()<end and any(os.path.exists('/proc/%d'%p) for p in left): time.sleep(0.2)
print('reaped',len(left))
LATERDOG_REAP`;
}
