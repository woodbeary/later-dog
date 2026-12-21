const DEFAULT_PROFILES_PATH = "/home/dog/box";

export const DEFAULT_DOG_QUOTA_BYTES = 1.5 * 1024 ** 3;

const SAFE_PATH = /^\/[A-Za-z0-9_./-]{1,200}$/;
const DOG_ID = /^[A-Za-z0-9_-]{1,64}$/;

function checkedPath(value: string, label: string): string {
  if (!SAFE_PATH.test(value) || value === "/" || value.includes("..")) throw new Error(`Invalid ${label} path.`);
  return value;
}

export function dogQuotaBytes(env?: { BOX_DOG_QUOTA_BYTES?: string }): number {
  const raw = env?.BOX_DOG_QUOTA_BYTES?.trim();
  if (raw === undefined || raw === "") return DEFAULT_DOG_QUOTA_BYTES;
  if (!/^\d+$/.test(raw)) return DEFAULT_DOG_QUOTA_BYTES;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_DOG_QUOTA_BYTES;
}

export function normalizeQuotaBytes(quotaBytes: number): number {
  if (!Number.isFinite(quotaBytes) || quotaBytes < 0) return DEFAULT_DOG_QUOTA_BYTES;
  const whole = Math.floor(quotaBytes);
  return Number.isSafeInteger(whole) ? whole : DEFAULT_DOG_QUOTA_BYTES;
}

export function subvolumeAndQuotaScript(homePath: string, quotaBytes: number = DEFAULT_DOG_QUOTA_BYTES): string {
  const target = checkedPath(homePath, "home");
  const limit = normalizeQuotaBytes(quotaBytes);
  return [
    `ld_q_target='${target}'`,
    'ld_q_parent=$(dirname -- "$ld_q_target")',
    'mkdir -p -- "$ld_q_parent"',
    'ld_q_fs=$(stat -f -c %T -- "$ld_q_parent" 2>/dev/null || true)',
    'if [ "$ld_q_fs" = "btrfs" ] && command -v btrfs >/dev/null 2>&1; then',
    '  if [ ! -e "$ld_q_target" ]; then',
    '    if ! btrfs subvolume create "$ld_q_target" >/dev/null 2>&1; then',
    '      echo "laterdog-quota: btrfs subvolume create failed for $ld_q_target; falling back to directory" >&2',
    '      mkdir -p -- "$ld_q_target"',
    "    fi",
    "  fi",
    '  if btrfs subvolume show "$ld_q_target" >/dev/null 2>&1; then',
    ...(limit > 0
      ? [
          '    btrfs quota enable "$ld_q_parent" >/dev/null 2>&1 || true',
          `    if ! btrfs qgroup limit ${limit} "$ld_q_target" >/dev/null 2>&1; then`,
          '      echo "laterdog-quota: btrfs qgroup limit unavailable for $ld_q_target; continuing without quota" >&2',
          "    fi",
        ]
      : [
          '    btrfs qgroup limit none "$ld_q_target" >/dev/null 2>&1 || true',
        ]),
    "  else",
    '    echo "laterdog-quota: $ld_q_target is an existing directory; skipping subvolume quota" >&2',
    "  fi",
    "else",
    '  if [ ! -d "$ld_q_target" ]; then',
    '    mkdir -p -- "$ld_q_target"',
    "  fi",
    '  echo "laterdog-quota: btrfs unavailable for $ld_q_target; using directory" >&2',
    "fi",
  ].join("\n");
}

export interface DogQuotaUsage {
  dog: string;
  usedBytes: number;
  limitBytes: number | null;
  source: "qgroup" | "du";
}

export function readDogQuotaUsageScript(profilesPath: string = DEFAULT_PROFILES_PATH): string {
  const profiles = checkedPath(profilesPath, "profiles");
  return [
    "set -u",
    `ld_q_profiles='${profiles}'`,
    '[ -d "$ld_q_profiles" ] || exit 0',
    'ld_q_qg=""',
    'if [ "$(stat -f -c %T -- "$ld_q_profiles" 2>/dev/null || true)" = "btrfs" ] && command -v btrfs >/dev/null 2>&1; then',
    '  ld_q_qg=$(btrfs qgroup show --raw -r "$ld_q_profiles" 2>/dev/null || true)',
    "fi",
    'for ld_q_dir in "$ld_q_profiles"/*; do',
    '  [ -d "$ld_q_dir" ] && [ ! -L "$ld_q_dir" ] || continue',
    '  ld_q_dog=$(basename -- "$ld_q_dir")',
    '  case "$ld_q_dog" in \'\'|.*|*[!A-Za-z0-9_-]*) continue ;; esac',
    '  if [ -n "$ld_q_qg" ]; then',
    '    ld_q_subid=$(btrfs subvolume show "$ld_q_dir" 2>/dev/null | awk -F: \'/Subvolume ID:/{gsub(/[[:space:]]/,"",$2); print $2; exit}\')',
    '    if [ -n "$ld_q_subid" ]; then',
    '      ld_q_row=$(printf \'%s\\n\' "$ld_q_qg" | awk -v id="0/$ld_q_subid" \'$1==id {print $2 "\\t" $4; exit}\')',
    '      if [ -n "$ld_q_row" ]; then',
    '        printf \'%s\\t%s\\tqgroup\\n\' "$ld_q_dog" "$ld_q_row"',
    "        continue",
    "      fi",
    "    fi",
    "  fi",
    '  ld_q_kb=$(du -sk "$ld_q_dir" 2>/dev/null | awk \'{print $1; exit}\')',
    '  case "$ld_q_kb" in \'\'|*[!0-9]*) continue ;; esac',
    '  printf \'%s\\t%s\\tnone\\tdu\\n\' "$ld_q_dog" "$((ld_q_kb * 1024))"',
    "done",
  ].join("\n");
}

export function parseDogQuotaUsage(out: string): DogQuotaUsage[] {
  const rows: DogQuotaUsage[] = [];
  for (const rawLine of out.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length !== 4) continue;
    const [dog, usedRaw, limitRaw, sourceRaw] = parts;
    if (!dog || !DOG_ID.test(dog)) continue;
    if (!usedRaw || !/^\d+$/.test(usedRaw)) continue;
    const usedBytes = Number(usedRaw);
    if (!Number.isSafeInteger(usedBytes)) continue;
    let limitBytes: number | null = null;
    if (limitRaw !== "none") {
      if (!limitRaw || !/^\d+$/.test(limitRaw)) continue;
      const parsedLimit = Number(limitRaw);
      if (!Number.isSafeInteger(parsedLimit)) continue;
      limitBytes = parsedLimit;
    }
    if (sourceRaw !== "qgroup" && sourceRaw !== "du") continue;
    rows.push({ dog, usedBytes, limitBytes, source: sourceRaw });
  }
  return rows;
}
