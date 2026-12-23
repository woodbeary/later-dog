export const SHOW_BROWSER_MS = 25_000;

export const DOG_PROFILE = 'profile="${HOME%/home}/chromium"';
export const DOG_BROWSER = 'chromium --user-data-dir="$profile" --start-maximized --remote-debugging-port="$LATERDOG_PAGE_CDP_PORT" --remote-debugging-address=127.0.0.1';

export const SHOW_BROWSER = [
  DOG_PROFILE,
  "started=",
  "windowless=0",
  "absent=0",
  "for try in $(seq 60); do",
  "  xdotool getdisplaygeometry >/dev/null || exit 1",
  "  if xdotool search --onlyvisible --class chromium >/dev/null; then",
  "    xdotool getactivewindow >/dev/null && exit 0",
  "    xdotool search --onlyvisible --class chromium windowactivate",
  '  elif [ $windowless -lt 40 ] && { pgrep -f -- "--user-data-dir=$profile" >/dev/null || kill -0 $started 2>/dev/null; }; then',
  `    for window in $(xprop -root _NET_CLIENT_LIST | grep -o '0x[0-9a-f]*'); do xdotool windowactivate "$window"; done`,
  "    windowless=$((windowless + 1))",
  "    absent=0",
  "  elif [ $absent -lt 2 ]; then",
  "    absent=$((absent + 1))",
  "  else",
  `    nohup ${DOG_BROWSER} >/dev/null 2>&1 </dev/null &`,
  "    started=$!",
  "    windowless=0",
  "    absent=0",
  "  fi",
  "  sleep 0.25",
  "done",
  "exit 1",
].join("\n");
