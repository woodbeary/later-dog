const KEYSYMS: ReadonlyMap<string, string> = new Map(Object.entries({
  backspace: "BackSpace",
  esc: "Escape",
  escape: "Escape",
  del: "Delete",
  delete: "Delete",
  tab: "Tab",
  enter: "Return",
  return: "Return",
  up: "Up",
  arrowup: "Up",
  down: "Down",
  arrowdown: "Down",
  left: "Left",
  arrowleft: "Left",
  right: "Right",
  arrowright: "Right",
  pageup: "Page_Up",
  pgup: "Page_Up",
  pagedown: "Page_Down",
  pgdn: "Page_Down",
  home: "Home",
  end: "End",
  insert: "Insert",
  space: "space",
  spacebar: "space",
  capslock: "Caps_Lock",
  cmd: "ctrl",
  command: "ctrl",
  win: "super",
  windows: "super",
  option: "alt",
}));

const FUNCTION_KEY = /^f(?:[1-9]|1\d|2[0-4])$/i;

export function xdotoolKey(keys: string): string {
  return keys.split("+").map((key) => KEYSYMS.get(key.toLowerCase()) ?? (FUNCTION_KEY.test(key) ? key.toUpperCase() : key)).join("+");
}

export function keyPressCommand(keys: string): string {
  const quoted = "'" + xdotoolKey(keys).replace(/'/g, "'\\''") + "'";
  return `ld_said=$(xdotool key --clearmodifiers ${quoted} 2>&1); ld_key=$?; [ -z "$ld_said" ] || printf '%s\\n' "$ld_said" >&2; case $ld_said in *'No such key name'*) false ;; *) [ "$ld_key" -eq 0 ] ;; esac`;
}
