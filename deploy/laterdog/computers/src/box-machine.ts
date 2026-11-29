import { collect, outputText } from "./http";
import { FILE_MAX_BYTES, commandEnv, redact, type ExecInput } from "./inputs";
import { engineRelayPath, runProcessStream, type ProcessStreamHost, type StreamSocket } from "./process-stream";

export const BOX_DOG_USER = "1000:1000";
export const BOX_PROFILES = "/home/dog/box";
export const MACHINE_OUTPUT_CAP = 1024 * 1024;

export const boxHome = (dog: string): string => `${BOX_PROFILES}/${dog}/home`;

export function machineEnv(dog: string): Record<string, string> {
  return {
    HOME: boxHome(dog),
    USER: "dog",
    LOGNAME: "dog",
    SHELL: "/bin/bash",
    LANG: "C.UTF-8",
    TZ: "UTC",
    NO_AT_BRIDGE: "1",
    LATERDOG_BOX_DOG: dog,
  };
}

export const MACHINE_READ_SCRIPT = `f=$1; [ -f "$f" ] || exit 44; size=$(stat -c %s -- "$f") || exit 1; [ "$size" -le ${FILE_MAX_BYTES} ] || exit 45; exec cat -- "$f"`;
export const MACHINE_WRITE_SCRIPT = `f=$1; [ ! -d "$f" ] || exit 48; mkdir -p -- "$(dirname -- "$f")" || exit 47; cat > "$f"`;
export const homeScript = (dog: string): string => `install -d -o 1000 -g 1000 -m 700 '${BOX_PROFILES}' '${BOX_PROFILES}/${dog}' '${boxHome(dog)}' && { [ -d /data ] || install -d -o 1000 -g 1000 -m 755 /data; }`;

export const ROOM_FOR_A_COMMAND_KB = 1024 * 1024;
export const ROOM_WAIT_S = 120;
export const withRoom = (command: string, waitS = ROOM_WAIT_S): string =>
  `w=0; while [ "$(awk '/MemAvailable/{print $2}' /proc/meminfo)" -lt ${ROOM_FOR_A_COMMAND_KB} ] && [ $w -lt ${waitS} ]; do sleep 1; w=$((w+1)); done\n${command}`;

export interface MachineAnswer { status: number; body?: unknown; bytes?: Uint8Array }

type Exec = Container["exec"];

async function ran(exec: Exec, argv: string[], options: { env: Record<string, string>; cwd: string; timeoutMs: number; cap: number; stdin?: ReadableStream<Uint8Array> }) {
  const started = Date.now();
  const child = await exec(["timeout", "--kill-after=5", `${(options.timeoutMs / 1000).toFixed(3)}s`, ...argv], {
    env: options.env, user: BOX_DOG_USER, cwd: options.cwd, ...(options.stdin ? { stdin: options.stdin } : {}),
  });
  const stdout = collect(child.stdout as ReadableStream<Uint8Array> | null, options.cap);
  const stderr = collect(child.stderr as ReadableStream<Uint8Array> | null, MACHINE_OUTPUT_CAP);
  const exitCode = await child.exitCode.catch(() => -1);
  const [out, err] = await Promise.all([stdout.settle(2_000), stderr.settle(2_000)]);
  return { exitCode, stdout: out, stderr: err, timedOut: (exitCode === 124 || exitCode === 137) && Date.now() - started >= options.timeoutMs };
}

export async function machineExec(exec: Exec, dog: string, input: ExecInput): Promise<MachineAnswer> {
  const env = commandEnv(machineEnv(dog), input.env);
  try {
    const result = await ran(exec, ["bash", "-lc", withRoom(input.command, Math.min(ROOM_WAIT_S, Math.floor(input.timeoutMs / 2000)))], { env, cwd: input.cwd ?? boxHome(dog), timeoutMs: input.timeoutMs, cap: MACHINE_OUTPUT_CAP });
    return { status: 200, body: { exitCode: result.exitCode, stdout: outputText(result.stdout), stderr: outputText(result.stderr), timedOut: result.timedOut } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: 502, body: { error: { code: "container_error", message: input.env ? redact(message, Object.values(input.env)) : message } } };
  }
}

export async function machineRead(exec: Exec, dog: string, path: string): Promise<MachineAnswer> {
  const result = await ran(exec, ["bash", "-c", MACHINE_READ_SCRIPT, "laterdog-read", path], { env: machineEnv(dog), cwd: boxHome(dog), timeoutMs: 60_000, cap: FILE_MAX_BYTES + 1 });
  if (result.exitCode === 44) return { status: 404, body: { error: { code: "file_not_found", message: `No file at ${path}.` } } };
  if (result.exitCode === 45 || result.stdout.total > FILE_MAX_BYTES) return { status: 413, body: { error: { code: "too_large", message: `The file is larger than ${FILE_MAX_BYTES} bytes.` } } };
  if (result.exitCode !== 0) return { status: 502, body: { error: { code: "read_failed", message: `Reading ${path} failed: ${outputText(result.stderr).trim() || `exit ${result.exitCode}`}` } } };
  return { status: 200, bytes: result.stdout.bytes };
}

export async function machineWrite(exec: Exec, dog: string, path: string, bytes: Uint8Array): Promise<MachineAnswer> {
  const result = await ran(exec, ["bash", "-c", MACHINE_WRITE_SCRIPT, "laterdog-write", path], { env: machineEnv(dog), cwd: boxHome(dog), timeoutMs: 60_000, cap: 4096, stdin: new Blob([bytes]).stream() });
  if (result.exitCode === 48) return { status: 409, body: { error: { code: "is_directory", message: `${path} is a directory.` } } };
  if (result.exitCode === 47) return { status: 409, body: { error: { code: "invalid_parent", message: `Could not create the folders for ${path}: ${outputText(result.stderr).trim()}` } } };
  if (result.exitCode !== 0) return { status: 502, body: { error: { code: "write_failed", message: `Writing ${path} failed: ${outputText(result.stderr).trim() || `exit ${result.exitCode}`}` } } };
  return { status: 200, body: { ok: true } };
}

export function machineProcess(exec: Exec, dog: string, request: Request, activity: { begin(): void; end(): void }): Response {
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
      return exec(relay ? ["node", relay] : ["timeout", "--kill-after=5", "7200s", "bash", "-lc", input.command], {
        env: commandEnv(machineEnv(dog), input.env), user: BOX_DOG_USER, cwd: input.cwd ?? boxHome(dog), stdin,
      });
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

export function reapScript(beforeEpochSeconds: number): string {
  return `python3 - ${Math.floor(beforeEpochSeconds)} <<'LATERDOG_REAP'
import os,signal,sys
before=int(sys.argv[1])
boot=int([l.split()[1] for l in open('/proc/stat') if l.startswith('btime')][0])
tick=os.sysconf('SC_CLK_TCK')
def stat(pid):
  s=open('/proc/%s/stat'%pid).read()
  rest=s[s.rindex(')')+2:].split()
  return int(rest[1]),boot+int(rest[19])//tick
pids=[p for p in os.listdir('/proc') if p.isdigit()]
info={}
for p in pids:
  try:
    ppid,start=stat(p)
    uid=os.stat('/proc/%s'%p).st_uid
    cmd=open('/proc/%s/cmdline'%p,'rb').read()
    info[int(p)]=(ppid,start,uid,cmd)
  except Exception: pass
agents={p for p,v in info.items() if p!=1 and b'box-agent.mjs' in v[3]}
mine=set()
p=os.getpid()
while p in info and p not in mine: mine.add(p); p=info[p][0]
def under_agent(p):
  seen=set()
  while p in info and p not in seen:
    if p in agents: return True
    seen.add(p); p=info[p][0]
  return False
killed=0
for p,(ppid,start,uid,cmd) in info.items():
  if uid==1000 and start<before and p not in mine and not under_agent(p):
    try: os.kill(p,signal.SIGKILL); killed+=1
    except Exception: pass
print('reaped',killed)
LATERDOG_REAP`;
}
