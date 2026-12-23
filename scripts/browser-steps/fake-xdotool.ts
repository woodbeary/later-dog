import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RemoteExec } from "../../server/cloud-computer-tools.ts";
import { localExec } from "./no-vision.ts";

const FAKE_XDOTOOL = `#!/bin/sh
case "$1" in
  getdisplaygeometry) [ -n "\${FAKE_NO_SCREEN:-}" ] || echo "1280 800" ;;
  getmouselocation) printf 'X=%s\\nY=%s\\nSCREEN=0\\nWINDOW=1\\n' "$(cat "$FAKE_POINTER_X" 2>/dev/null || echo 9)" "$(cat "$FAKE_POINTER_Y" 2>/dev/null || echo 9)" ;;
  getactivewindow) echo 77 ;;
  getwindowgeometry) printf 'WINDOW=77\\nX=0\\nY=0\\nWIDTH=1280\\nHEIGHT=800\\nSCREEN=0\\n' ;;
  *)
    case "$*" in key*Nonsense*) echo "(symbol) No such key name 'Nonsense'. Ignoring it." >&2 ;; esac
    echo "$@" >> "$FAKE_XDOTOOL_LOG"
    if [ "$*" = "mousemove --sync \${FAKE_STUCK_AT:-}" ]; then echo "the pointer did not move" >&2; exit 1; fi ;;
esac
`;

const FAKE_XPROP = `#!/bin/sh
echo 'WM_CLASS(STRING) = "chromium", "Chromium"'
`;

const FAKE_XCLIP = `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "-o" ]; then
    if [ -s "$FAKE_CLIPBOARD" ]; then cat "$FAKE_CLIPBOARD"; else echo "https://login.example.test/sign-in"; fi
    exit 0
  fi
done
cat > "$FAKE_CLIPBOARD"
`;

const FAKE_SLEEP = `#!/bin/sh
echo "sleep $*" >> "$FAKE_XDOTOOL_LOG"
exec /bin/sleep "$@"
`;

const FAKE_PAGE_CHECK = `#!/bin/sh
case "$4" in look) printf box ;; check) cat > /dev/null; printf held ;; esac
`;

export function fakeXdotool(pointer?: { x: number; y: number }, screen: { unknown?: boolean; stuckAt?: string } = {}): { exec: RemoteExec; log(): string[] } {
  const dir = mkdtempSync(join(tmpdir(), "laterdog-fake-xdotool-"));
  for (const [name, script] of [["xdotool", FAKE_XDOTOOL], ["xprop", FAKE_XPROP], ["xclip", FAKE_XCLIP], ["node", FAKE_PAGE_CHECK], ["sleep", FAKE_SLEEP]]) {
    writeFileSync(join(dir, name!), script!);
    chmodSync(join(dir, name!), 0o755);
  }
  const logFile = join(dir, "calls.log");
  writeFileSync(logFile, "");
  const env: Record<string, string> = { PATH: `${dir}:${process.env.PATH ?? ""}`, FAKE_XDOTOOL_LOG: logFile, FAKE_CLIPBOARD: join(dir, "clipboard") };
  if (screen.unknown) env.FAKE_NO_SCREEN = "1";
  if (screen.stuckAt) env.FAKE_STUCK_AT = screen.stuckAt;
  if (pointer) {
    writeFileSync(join(dir, "x"), String(pointer.x));
    writeFileSync(join(dir, "y"), String(pointer.y));
    env.FAKE_POINTER_X = join(dir, "x");
    env.FAKE_POINTER_Y = join(dir, "y");
  }
  return { exec: localExec(env), log: () => readFileSync(logFile, "utf8").split("\n").filter(Boolean) };
}

