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
} as const;

export const CLICK_TARGET_SCRIPT = String.raw`import json
import os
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
SHOT_WIDTH = ${SCREENSHOT_MAX_WIDTH}
FOLDER = "/dev/shm"


${SCREEN_COMPARE}


${X_SCREEN}


${WATCHDOG}


def kept_path():
    display = "".join(letter if letter.isalnum() else "_" for letter in os.environ.get("DISPLAY", ""))
    return os.path.join(FOLDER, "laterdog-click-%d-%s" % (os.getuid(), display))


def keep(picture):
    size, grab = x_screen()
    first = grab()
    room = os.statvfs(FOLDER)
    if room.f_bavail * room.f_frsize < ROOM_FOR * len(first):
        return
    time.sleep(KEEP_GAP)
    restless = sorted(moving_tiles(first, grab(), size))
    path = kept_path()
    part = "%s.%d" % (path, os.getpid())
    try:
        with os.fdopen(os.open(part, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as out:
            out.write(json.dumps({"picture": picture, "wide": size[0], "high": size[1], "restless": restless}).encode() + b"\n")
            out.write(first)
        os.replace(part, path)
    finally:
        if os.path.exists(part):
            os.unlink(part)


def read_kept(picture):
    with open(kept_path(), "rb") as source:
        if os.fstat(source.fileno()).st_uid != os.getuid():
            return None
        header = json.loads(source.readline())
        if header["picture"] != picture:
            return None
        pixels = source.read()
    return (header, pixels) if len(pixels) == header["wide"] * header["high"] * 4 else None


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
    if caret(differing(stilled(old, restless, left, top, wide, high), stilled(new, restless, left, top, wide, high), patch)):
        return "restless", share, None
    return "changed", share, moved_by(old, now, left, top, wide, high, size)


def check(picture, x, y):
    found = {"verdict": "no-look", "share": None, "shiftY": None}
    try:
        held = read_kept(picture)
        if held is None:
            return found
        header, kept = held
        size, grab = x_screen()
        width, height = size[0], size[1]
        percent = 100 if width <= SHOT_WIDTH else SHOT_WIDTH * 100 // width
        across, down = x * 100 // percent, y * 100 // percent
        if (header["wide"], header["high"]) != (width, height) or not (0 <= across < width and 0 <= down < height):
            return found
        verdict, share, shift = judge(header, kept, grab(), size, across, down)
        return {"verdict": verdict, "share": share, "shiftY": shift}
    except Exception:
        return found


def main(arguments):
    limit = watchdog(LIMIT)
    try:
        if arguments[0] == "keep":
            keep(arguments[1])
            return
        picture, x, y, began, mark = arguments[1:]
        started = int(began) if began.isdigit() else time.time_ns()
        found = check(picture, int(x), int(y))
        found["ms"] = max(0, (time.time_ns() - started) // 1000000)
        sys.stdout.write("@@laterdog-click %s@@ %s\n" % (mark, json.dumps(found, separators=(",", ":"))))
        sys.stdout.flush()
    finally:
        limit.cancel()


if __name__ == "__main__":
    main(sys.argv[1:])
`;
