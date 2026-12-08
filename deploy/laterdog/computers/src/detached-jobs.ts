export const DETACHED_JOB_PROBE = String.raw`import os, re
from pathlib import Path

logs = Path("/home/dog/runs/.logs")
for process in os.scandir("/proc"):
    if not process.name.isdecimal():
        continue
    descriptor = Path(process.path, "fd/9")
    try:
        lock = Path(os.readlink(descriptor))
        if lock.parent != logs or not re.fullmatch(r"[0-9a-f]{8}\.lock", lock.name):
            continue
        group = lock.with_suffix(".pgid")
        if lock.with_suffix(".exit").exists() or not group.is_file() or group.is_symlink():
            continue
        if lock.is_symlink() or not lock.is_file() or not lock.samefile(descriptor):
            continue
        with group.open("rb") as stored:
            pgid = stored.read(24).strip()
        if pgid.isdigit() and int(pgid) > 1 and os.getpgid(int(process.name)) == int(pgid):
            print("running")
            break
    except (OSError, ValueError):
        continue`;

export const DETACHED_JOB_ID = /^[0-9a-f]{8}$/;
export const DETACHED_JOB_LOGS = "$HOME/runs/.logs";

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function detachedJobStart(id: string, script: string): string {
  if (!DETACHED_JOB_ID.test(id)) throw new Error(`a detached job id is 8 lowercase hex digits, not ${JSON.stringify(id)}`);
  const at = `${DETACHED_JOB_LOGS}/${id}`;
  const inner = `ps -o pgid= -p $$ | tr -cd 0-9 > "${at}.pgid"; ( . "${at}.command" ) > "${at}.log" 2>&1; echo $? > "${at}.exit"`;
  return `mkdir -p "${DETACHED_JOB_LOGS}" && exec 9> "${at}.lock" && printf '%s\\n' ${shellQuote(script)} > "${at}.command" || exit 1; setsid nohup bash -lc ${shellQuote(inner)} > /dev/null 2>&1 < /dev/null & echo started`;
}

export function detachedJobState(id: string): string {
  if (!DETACHED_JOB_ID.test(id)) throw new Error(`a detached job id is 8 lowercase hex digits, not ${JSON.stringify(id)}`);
  return `cat "${DETACHED_JOB_LOGS}/${id}.exit" 2>/dev/null || echo running`;
}
