import { SCREENSHOT_MAX_WIDTH } from "./screen-scale.ts";
import { SCREEN_COMPARE, SETTLE, WATCHDOG, X_SCREEN } from "./settled-screen-script.ts";

export const CLICK_TARGET = {
  patchWide: 64,
  patchHigh: 32,
  reach: 200,
  detailRows: 4,
  keepGap: 0.1,
  roomFor: 4,
  limit: 2,
  tickWide: 20,
  tickHigh: 20,
  barHigh: 32,
  clockWide: 48,
  clockHigh: 16,
  keysShare: 0.05,
  refusedExit: 3,
  picturesHeld: 4,
} as const;

export const CLICK_TARGET_SCRIPT = String.raw`import json
import os
import subprocess
import sys
import threading
import time

TILE = ${SETTLE.tile}
CARET_WIDE = ${SETTLE.caretWide}
CARET_HIGH = ${SETTLE.caretHigh}
PATCH_WIDE = ${CLICK_TARGET.patchWide}
PATCH_HIGH = ${CLICK_TARGET.patchHigh}
REACH = ${CLICK_TARGET.reach}
DETAIL_ROWS = ${CLICK_TARGET.detailRows}
KEEP_GAP = ${CLICK_TARGET.keepGap}
ROOM_FOR = ${CLICK_TARGET.roomFor}
LIMIT = ${CLICK_TARGET.limit}
TICK_WIDE = ${CLICK_TARGET.tickWide}
TICK_HIGH = ${CLICK_TARGET.tickHigh}
BAR_HIGH = ${CLICK_TARGET.barHigh}
CLOCK_WIDE = ${CLICK_TARGET.clockWide}
CLOCK_HIGH = ${CLICK_TARGET.clockHigh}
KEYS_SHARE = ${CLICK_TARGET.keysShare}
REFUSED = ${CLICK_TARGET.refusedExit}
PICTURES_HELD = ${CLICK_TARGET.picturesHeld}
SHOT_WIDTH = ${SCREENSHOT_MAX_WIDTH}
FOLDER = "/tmp"


${SCREEN_COMPARE}


${X_SCREEN}


${WATCHDOG}


def kept_path(age=0):
    return os.path.join(FOLDER, "laterdog-click-%d" % os.getuid()) + (".%d" % age if age else "")


def front():
    try:
        out = subprocess.run(["xdotool", "getactivewindow"], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=0.5)
    except Exception:
        return None
    words = out.stdout.split()
    return words[0] if out.returncode == 0 and words and words[0].isdigit() else None


def other_front(header):
    before = header.get("front")
    window = None if before is None else front()
    return window if window is not None and window != before else None


def covers(window, across, down):
    import ctypes

    pointer, number, handle, count = ctypes.c_void_p, ctypes.c_int, ctypes.c_ulong, ctypes.c_uint
    x11 = ctypes.CDLL("libX11.so.6")
    x11.XOpenDisplay.restype = pointer
    x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
    x11.XDefaultScreen.argtypes = [pointer]
    x11.XRootWindow.restype = handle
    x11.XRootWindow.argtypes = [pointer, number]
    x11.XTranslateCoordinates.argtypes = [pointer, handle, handle, number, number] + [ctypes.POINTER(kind) for kind in (number, number, handle)]
    x11.XGetGeometry.argtypes = [pointer, handle] + [ctypes.POINTER(kind) for kind in (handle, number, number, count, count, count, count)]
    display = x11.XOpenDisplay(None)
    if not display:
        raise OSError("no display")
    ignore = ctypes.CFUNCTYPE(number, pointer, pointer)(lambda where, failed: 0)
    x11.XSetErrorHandler.argtypes = [pointer]
    x11.XSetErrorHandler(ctypes.cast(ignore, pointer))
    root = x11.XRootWindow(display, x11.XDefaultScreen(display))
    left, top, child = number(), number(), handle()
    x11.XTranslateCoordinates(display, root, window, across, down, ctypes.byref(left), ctypes.byref(top), ctypes.byref(child))
    found, x, y, wide, high, border, depth = handle(), number(), number(), count(), count(), count(), count()
    x11.XGetGeometry(display, window, *[ctypes.byref(part) for part in (found, x, y, wide, high, border, depth)])
    x11.XSetErrorHandler(None)
    return 0 <= left.value < wide.value and 0 <= top.value < high.value


def raised_over(header, across, down):
    try:
        window = other_front(header)
        return window is not None and covers(int(window), across, down)
    except Exception:
        return False


def keep(picture, wanted=""):
    size, grab = x_screen()
    window = front() if wanted else None
    first = grab()
    room = os.statvfs(FOLDER)
    if room.f_bavail * room.f_frsize < ROOM_FOR * len(first):
        return
    time.sleep(KEEP_GAP)
    restless = sorted(moving_tiles(first, grab(), size))
    header = {"picture": picture, "display": os.environ.get("DISPLAY", ""), "wide": size[0], "high": size[1], "restless": restless, "front": window}
    for age in range(PICTURES_HELD - 1 if wanted == "guard" else 0, 0, -1):
        try:
            os.replace(kept_path(age - 1), kept_path(age))
        except OSError:
            pass
    path = kept_path()
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as out:
        out.write(json.dumps(header).encode() + b"\n")
        out.write(first)


def read_kept(picture):
    for age in range(PICTURES_HELD):
        try:
            with open(kept_path(age), "rb") as source:
                if os.fstat(source.fileno()).st_uid != os.getuid():
                    continue
                header = json.loads(source.readline())
                if (header["picture"], header["display"]) != (picture, os.environ.get("DISPLAY", "")):
                    continue
                pixels = source.read()
        except FileNotFoundError:
            continue
        return (header, pixels) if len(pixels) == header["wide"] * header["high"] * 4 else None
    return None


def crop(frame, left, top, wide, high, stride):
    return b"".join(frame[line * stride + left * 4:line * stride + (left + wide) * 4] for line in range(top, top + high))


def stilled(patch, restless, left, top, wide, high):
    out = bytearray(patch)
    for line in range(high):
        for column in range(left // TILE, (left + wide - 1) // TILE + 1):
            if (column, (top + line) // TILE) in restless:
                start = max(column * TILE, left) - left
                stop = min((column + 1) * TILE, left + wide) - left
                out[(line * wide + start) * 4:(line * wide + stop) * 4] = bytes((stop - start) * 4)
    return bytes(out)


def moved_by(old, now, left, top, wide, high, size):
    height, stride = size[1], size[2]
    rows = [old[line * wide * 4:(line + 1) * wide * 4] for line in range(high)]
    if len(set(rows)) < DETAIL_ROWS:
        return None
    for away in range(1, REACH + 1):
        for move in (-away, away):
            first = top + move
            if 0 <= first <= height - high and all(now[(first + line) * stride + left * 4:(first + line) * stride + (left + wide) * 4] == row for line, row in enumerate(rows)):
                return move
    return None


def ticked(box, top, height):
    wide, high = box[2] - box[0], box[3] - box[1]
    if wide <= TICK_WIDE and high <= TICK_HIGH:
        return True
    in_bar = top + box[3] <= BAR_HIGH or top + box[1] >= height - BAR_HIGH
    return in_bar and wide <= CLOCK_WIDE and high <= CLOCK_HIGH


def judge(header, kept, now, size, across, down):
    width, height, stride = size
    wide, high = min(PATCH_WIDE, width), min(PATCH_HIGH, height)
    left = min(max(across - wide // 2, 0), width - wide)
    top = min(max(down - high // 2, 0), height - high)
    old = crop(kept, left, top, wide, high, stride)
    new = crop(now, left, top, wide, high, stride)
    if old == new:
        return "same", 0.0, None
    patch = (wide, high, wide * 4)
    share = round(sum(old[at:at + 4] != new[at:at + 4] for at in range(0, len(old), 4)) / (wide * high), 4)
    if caret(differing(old, new, patch)):
        return "caret", share, None
    restless = {tuple(tile) for tile in header["restless"]}
    box = differing(stilled(old, restless, left, top, wide, high), stilled(new, restless, left, top, wide, high), patch)
    if caret(box):
        return "restless", share, None
    if ticked(box, top, height):
        return "tick", share, None
    return "changed", share, moved_by(old, now, left, top, wide, high, size)


def judge_keys(header, kept, now, size):
    width, height = size[0], size[1]
    moving = moving_tiles(kept, now, size)
    left = moving - {tuple(tile) for tile in header["restless"]}
    share = round(min(1.0, len(left) * TILE * TILE / (width * height)), 4)
    if other_front(header) is not None:
        return "changed", share, True
    if kept == now:
        return "same", 0.0, False
    if not moving:
        return "caret", share, False
    if not left:
        return "restless", share, False
    return ("changed" if share >= KEYS_SHARE else "small"), share, False


def check(picture, x=None, y=None):
    found = {"verdict": "no-look", "share": None}
    found.update({"window": False} if x is None else {"shiftY": None})
    try:
        held = read_kept(picture)
        if held is None:
            return found
        header, kept = held
        size, grab = x_screen()
        width, height = size[0], size[1]
        if (header["wide"], header["high"]) != (width, height):
            return found
        if x is None:
            verdict, share, window = judge_keys(header, kept, grab(), size)
            return {"verdict": verdict, "share": share, "window": window}
        percent = 100 if width <= SHOT_WIDTH else SHOT_WIDTH * 100 // width
        across, down = x * 100 // percent, y * 100 // percent
        if not (0 <= across < width and 0 <= down < height):
            return found
        verdict, share, shift = judge(header, kept, grab(), size, across, down)
        if raised_over(header, across, down):
            return {"verdict": "changed", "share": share, "shiftY": shift, "window": True}
        return {"verdict": verdict, "share": share, "shiftY": shift}
    except Exception:
        return found


def main(arguments):
    limit = watchdog(LIMIT)
    try:
        mode, rest = arguments[0], arguments[1:]
        if mode == "keep":
            keep(*rest)
            return 0
        following = None
        if mode == "guard":
            following, rest = rest[0], rest[1:]
        if mode == "check":
            picture, x, y, began, mark = rest
            point = [x, y]
        else:
            picture, began, mark, *point = rest
        started = int(began) if began.isdigit() else time.time_ns()
        found = check(picture, *[int(part) for part in point])
        found["ms"] = max(0, (time.time_ns() - started) // 1000000)
        sys.stdout.write("@@laterdog-click %s@@ %s\n" % (mark, json.dumps(found, separators=(",", ":"))))
        sys.stdout.flush()
        if following is None or found["verdict"] != "changed":
            return 0
        limit.cancel()
        limit = threading.Timer(LIMIT, os._exit, [REFUSED])
        limit.daemon = True
        limit.start()
        try:
            keep(following, "guard")
        except Exception:
            pass
        return REFUSED
    finally:
        limit.cancel()


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
`;
