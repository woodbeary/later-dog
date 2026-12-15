export const SHOW_BROWSER_MS = 25_000;

export const SHOW_BROWSER = [
  'profile="${HOME%/home}/chromium"',
  "started=",
  "missing=0",
  "for try in $(seq 60); do",
  "  if xdotool search --onlyvisible --class chromium >/dev/null; then",
  "    xdotool getactivewindow >/dev/null && exit 0",
  "    xdotool search --onlyvisible --class chromium windowactivate",
  '  elif [ $missing -lt 24 ] && { pgrep -f -- "--user-data-dir=$profile" >/dev/null || kill -0 $started 2>/dev/null; }; then',
  `    for window in $(xprop -root _NET_CLIENT_LIST | grep -o '0x[0-9a-f]*'); do xdotool windowactivate "$window"; done`,
  "    missing=$((missing + 1))",
  "  else",
  '    nohup chromium --user-data-dir="$profile" --start-maximized --remote-debugging-port="$LATERDOG_PAGE_CDP_PORT" --remote-debugging-address=127.0.0.1 >/dev/null 2>&1 </dev/null &',
  "    started=$!",
  "    missing=0",
  "  fi",
  "  sleep 0.25",
  "done",
  "exit 1",
].join("\n");
