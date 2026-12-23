import { PAGE_CDP_PORT } from "./page-agent.ts";

export const SETTLE = {
  tile: 16,
  caretWide: 3,
  caretHigh: 96,
  smallShare: 0.05,
  maskedShare: 0.5,
  firstLook: 0.15,
  nextLook: 0.25,
  cap: 6,
  slowFloor: 1.5,
  quickFloor: 0.6,
  stirWindow: 1.5,
  afterLoading: 0.5,
  requestWindow: 1,
  beforeGap: 0.25,
} as const;

export const SCREEN_COMPARE = String.raw`def area(box):
    return (box[2] - box[0]) * (box[3] - box[1])


def union(one, two):
    return (min(one[0], two[0]), min(one[1], two[1]), max(one[2], two[2]), max(one[3], two[3]))


def caret(box):
    return box is None or (box[2] - box[0] <= CARET_WIDE and box[3] - box[1] <= CARET_HIGH)


def differing(one, two, size):
    width, height, stride = size
    if one == two:
        return None
    row = width * 4
    top = None
    left, right, bottom = width, 0, 0
    for line in range(height):
        at = line * stride
        first_row = one[at:at + row]
        second_row = two[at:at + row]
        if first_row == second_row:
            continue
        bits = int.from_bytes(first_row, "little") ^ int.from_bytes(second_row, "little")
        left = min(left, ((bits & -bits).bit_length() - 1) // 32)
        right = max(right, (bits.bit_length() - 1) // 32 + 1)
        top = line if top is None else top
        bottom = line + 1
    return None if top is None else (left, top, right, bottom)


def around(tiles, columns, rows):
    return {
        (column + right, row + down)
        for column, row in tiles
        for right in (-1, 0, 1)
        for down in (-1, 0, 1)
        if 0 <= column + right < columns and 0 <= row + down < rows
    }


def only_a_caret(tiles, one, two, size):
    width, height, stride = size
    columns = [column for column, _ in tiles]
    rows = [row for _, row in tiles]
    left, top = min(columns) * TILE, min(rows) * TILE
    wide = min((max(columns) + 1) * TILE, width) - left
    high = min((max(rows) + 1) * TILE, height) - top
    if wide > CARET_WIDE + 2 * TILE or high > CARET_HIGH + 2 * TILE:
        return False
    crops = [
        b"".join(frame[line * stride + left * 4:line * stride + (left + wide) * 4] for line in range(top, top + high))
        for frame in (one, two)
    ]
    return caret(differing(crops[0], crops[1], (wide, high, wide * 4)))


def moving_tiles(one, two, size):
    width, height, stride = size
    if one == two:
        return set()
    changed = set()
    columns = (width + TILE - 1) // TILE
    rows = (height + TILE - 1) // TILE
    for line in range(height):
        at = line * stride
        end = at + width * 4
        if one[at:end] == two[at:end]:
            continue
        for column in range(columns):
            start = at + column * TILE * 4
            stop = min(start + TILE * 4, end)
            if one[start:stop] != two[start:stop]:
                changed.add((column, line // TILE))
    moving = set()
    while changed:
        group = [changed.pop()]
        for tile in group:
            joined = changed & around([tile], columns, rows)
            changed -= joined
            group += joined
        if not only_a_caret(group, one, two, size):
            moving.update(group)
    return around(moving, columns, rows)`;

export const X_SCREEN = String.raw`def x_screen():
    import ctypes

    class Image(ctypes.Structure):
        _fields_ = [
            ("width", ctypes.c_int), ("height", ctypes.c_int), ("xoffset", ctypes.c_int), ("format", ctypes.c_int),
            ("data", ctypes.c_void_p), ("byte_order", ctypes.c_int), ("bitmap_unit", ctypes.c_int),
            ("bitmap_bit_order", ctypes.c_int), ("bitmap_pad", ctypes.c_int), ("depth", ctypes.c_int),
            ("bytes_per_line", ctypes.c_int), ("bits_per_pixel", ctypes.c_int),
        ]

    pointer, window, number, size = ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_uint
    x11 = ctypes.CDLL("libX11.so.6")
    x11.XOpenDisplay.restype = pointer
    x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
    x11.XDefaultScreen.argtypes = [pointer]
    x11.XRootWindow.restype = window
    x11.XRootWindow.argtypes = [pointer, number]
    x11.XGetGeometry.argtypes = [pointer, window] + [ctypes.POINTER(kind) for kind in (window, number, number, size, size, size, size)]
    x11.XGetImage.restype = ctypes.POINTER(Image)
    x11.XGetImage.argtypes = [pointer, window, number, number, size, size, ctypes.c_ulong, number]
    x11.XDestroyImage.argtypes = [ctypes.POINTER(Image)]
    display = x11.XOpenDisplay(None)
    if not display:
        raise OSError("no display")
    root = x11.XRootWindow(display, x11.XDefaultScreen(display))
    found, left, top, width, height, border, depth = window(), number(), number(), size(), size(), size(), size()
    x11.XGetGeometry(display, root, *[ctypes.byref(part) for part in (found, left, top, width, height, border, depth)])
    wide, high = width.value, height.value

    def grab():
        image = x11.XGetImage(display, root, 0, 0, wide, high, 0xFFFFFF, 2)
        if not image:
            raise OSError("no image")
        shot = image.contents
        if shot.bits_per_pixel != 32 or shot.bytes_per_line != wide * 4:
            raise OSError("unreadable image")
        data = ctypes.string_at(shot.data, wide * 4 * high)
        x11.XDestroyImage(image)
        return data

    return (wide, high, wide * 4), grab`;

export const WATCHDOG = String.raw`def watchdog(seconds):
    timer = threading.Timer(seconds, os._exit, [0])
    timer.daemon = True
    timer.start()
    return timer`;

export const SETTLED_SCREEN_SCRIPT = String.raw`import base64
import json
import os
import select
import socket
import struct
import sys
import threading
import time
import urllib.request
from functools import reduce

TILE = ${SETTLE.tile}
CARET_WIDE = ${SETTLE.caretWide}
CARET_HIGH = ${SETTLE.caretHigh}
SMALL_SHARE = ${SETTLE.smallShare}
MASKED_SHARE = ${SETTLE.maskedShare}
FIRST_LOOK = ${SETTLE.firstLook}
NEXT_LOOK = ${SETTLE.nextLook}
CAP = ${SETTLE.cap}
FLOORS = {"slow": ${SETTLE.slowFloor}, "quick": ${SETTLE.quickFloor}}
STIR_WINDOW = ${SETTLE.stirWindow}
AFTER_LOADING = ${SETTLE.afterLoading}
REQUEST_WINDOW = ${SETTLE.requestWindow}
BEFORE_GAP = ${SETTLE.beforeGap}
SETUP_LIMIT = 8.0
COMMAND_LIMIT = 150.0
SETTLE_LIMIT = 10.0
PAGE_PORT = "${PAGE_CDP_PORT}"
PAGE_TABS = 4
WATCHED_REQUESTS = ("Document", "Stylesheet", "Script", "XHR", "Fetch")
SHOT_WIDTH = 1024


${SCREEN_COMPARE}


def blanked(frame, tiles, size):
    if not tiles:
        return frame
    width, height, stride = size
    out = bytearray(frame)
    for column, row in tiles:
        wide = min(TILE, width - column * TILE) * 4
        for line in range(row * TILE, min((row + 1) * TILE, height)):
            at = line * stride + column * TILE * 4
            out[at:at + wide] = bytes(wide)
    return out


def settle(before, look, size, floor, expects, masked, loading, clock, sleep):
    width, height = size[0], size[1]
    slow = floor == "slow"
    stirred = bool(masked)
    covered = len(masked) * TILE * TILE >= MASKED_SHARE * width * height
    previous = before
    changed = False
    exact = False
    net = None
    moves = []
    last_change = 0.0
    last_loading = None
    due = FIRST_LOOK
    looks = 0

    def verdict(state, now, box=None, busy=False, still=None):
        return {"state": state, "ms": int(round(now * 1000)), "box": box, "still": still, "stirring": stirred, "loading": busy}

    def whole():
        boxes = [box for _, box in moves]
        if net is not None and not caret(net):
            return net
        return reduce(union, boxes) if boxes else net

    def settled(now):
        return verdict("changed", now, whole()) if changed else verdict("same", now)

    while True:
        sleep(max(0.0, due - clock()))
        now = clock()
        frame = look()
        looks += 1
        step = differing(previous, frame, size)
        net = differing(before, frame, size)
        if net is None:
            exact = True
        elif not caret(net):
            changed = True
        if not caret(step):
            last_change = now
            moves.append((now, step))
        busy = bool(loading())
        if busy:
            last_loading = now
        idle = not busy and (last_loading is None or now - last_loading >= AFTER_LOADING)
        if idle and (changed or not expects):
            if covered:
                if now >= FLOORS[floor]:
                    return verdict("moving", now, whole())
            elif looks >= 2 and caret(step) and (changed or exact):
                if slow:
                    if now - last_change >= FLOORS[floor]:
                        return settled(now)
                elif changed or now >= FLOORS[floor]:
                    return settled(now)
            elif not slow and moves and now - moves[0][0] >= STIR_WINDOW:
                recent = [box for at, box in moves if at > now - STIR_WINDOW]
                if recent:
                    still = reduce(union, recent)
                    if area(still) <= SMALL_SHARE * width * height:
                        return verdict("changed", now, whole(), still=still)
        if now >= CAP - 0.01:
            if idle and not changed and not covered:
                return verdict("same", now)
            return verdict("moving", now, whole(), busy=not idle)
        previous = frame
        due = min(max(due + NEXT_LOOK, clock() + 0.01), CAP)


def on_shot(box, width):
    if box is None:
        return None
    percent = 100 if width <= SHOT_WIDTH else SHOT_WIDTH * 100 // width
    left = box[0] * percent // 100
    top = box[1] * percent // 100
    return {"x": left, "y": top, "width": -(-box[2] * percent // 100) - left, "height": -(-box[3] * percent // 100) - top}


def told(result, rule, size):
    width, height = size[0], size[1]
    state = result["state"]
    box = result["box"]
    if state == "changed" and rule == "typed" and box is not None and result["still"] is None and area(box) <= SMALL_SHARE * width * height:
        state = "small"
    picture = rule == "always" or state in ("changed", "moving")
    out = {"state": state, "ms": result["ms"], "stirring": result["stirring"], "loading": result["loading"]}
    for name, value in (("box", box), ("still", result["still"])):
        if value is not None:
            out[name] = on_shot(value, width)
    return out, picture


class Tab:
    def __init__(self, url):
        address, path = url.split("://", 1)[1].split("/", 1)
        host, port = address.rsplit(":", 1)
        self.socket = socket.create_connection((host, int(port)), timeout=1)
        key = base64.b64encode(os.urandom(16)).decode()
        self.socket.sendall((
            "GET /%s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
            "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n" % (path, address, key)
        ).encode())
        head = b""
        while b"\r\n\r\n" not in head:
            chunk = self.socket.recv(4096)
            if not chunk:
                raise OSError("closed")
            head += chunk
        if b" 101 " not in head.split(b"\r\n", 1)[0]:
            raise OSError("refused")
        self.data = bytearray(head.split(b"\r\n\r\n", 1)[1])
        self.parts = bytearray()
        self.open = True

    def frame(self, opcode, payload):
        mask = os.urandom(4)
        head = bytearray([0x80 | opcode])
        if len(payload) < 126:
            head.append(0x80 | len(payload))
        else:
            head.append(0x80 | 126)
            head += struct.pack(">H", len(payload))
        self.socket.sendall(bytes(head) + mask + bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload)))

    def send(self, message):
        self.frame(1, json.dumps(message).encode())

    def read(self):
        try:
            chunk = self.socket.recv(65536)
        except OSError:
            self.open = False
            return
        if not chunk:
            self.open = False
        self.data += chunk

    def messages(self):
        found = []
        while len(self.data) >= 2:
            first, second = self.data[0], self.data[1]
            length, at = second & 127, 2
            if length == 126:
                if len(self.data) < 4:
                    break
                length, at = struct.unpack(">H", self.data[2:4])[0], 4
            elif length == 127:
                if len(self.data) < 10:
                    break
                length, at = struct.unpack(">Q", self.data[2:10])[0], 10
            if len(self.data) < at + length:
                break
            payload = bytes(self.data[at:at + length])
            del self.data[:at + length]
            opcode = first & 15
            if opcode == 8:
                self.open = False
            elif opcode == 9:
                self.frame(10, payload)
            elif opcode in (0, 1, 2):
                self.parts += payload
                if first & 128:
                    try:
                        found.append(json.loads(self.parts.decode("utf-8", "replace")))
                    except ValueError:
                        pass
                    self.parts = bytearray()
        return found


class Network:
    def __init__(self, port):
        self.tabs = []
        self.pending = {}
        self.armed = False
        self.until = None
        try:
            direct = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with direct.open("http://127.0.0.1:%s/json/list" % port, timeout=1) as reply:
                targets = json.load(reply)
        except Exception:
            return
        for target in [entry for entry in targets if entry.get("type") == "page"][:PAGE_TABS]:
            try:
                tab = Tab(target["webSocketDebuggerUrl"])
                tab.send({"id": 1, "method": "Network.enable", "params": {"maxPostDataSize": 0}})
                if self.answered(tab, 1):
                    self.tabs.append(tab)
            except Exception:
                pass

    def answered(self, tab, number):
        end = time.monotonic() + 1
        while tab.open and time.monotonic() < end:
            if any(message.get("id") == number for message in tab.messages()):
                return True
            if select.select([tab.socket], [], [], 0.05)[0]:
                tab.read()
        return False

    def arm(self):
        self.drain(0)
        self.armed = True

    def input_done(self):
        self.until = time.monotonic() + REQUEST_WINDOW

    def drain(self, wait):
        live = [tab for tab in self.tabs if tab.open]
        if not live:
            time.sleep(wait)
            return
        ready = select.select([tab.socket for tab in live], [], [], wait)[0]
        for tab in live:
            try:
                if tab.socket in ready:
                    tab.read()
                for message in tab.messages():
                    self.note(tab, message)
            except OSError:
                tab.open = False

    def note(self, tab, message):
        if not self.armed:
            return
        method = message.get("method")
        params = message.get("params") or {}
        key = (tab, params.get("requestId"))
        now = time.monotonic()
        if method == "Network.requestWillBeSent":
            if params.get("type") in WATCHED_REQUESTS and (self.until is None or now <= self.until):
                self.pending[key] = params.get("type")
        elif method in ("Network.loadingFinished", "Network.loadingFailed"):
            if self.pending.pop(key, None) == "Document" and self.until is not None:
                self.until = max(self.until, now + REQUEST_WINDOW)

    def loading(self):
        self.drain(0)
        return any(tab.open for tab, _ in self.pending)

    def sleep(self, seconds):
        end = time.monotonic() + seconds
        while True:
            left = end - time.monotonic()
            self.drain(max(0.0, min(left, 0.05)))
            if left <= 0:
                return


${X_SCREEN}


${WATCHDOG}


def watch(folder, floor, rule, pictures, expects):
    place = lambda name: os.path.join(folder, name)
    limit = watchdog(SETUP_LIMIT)
    parent = os.getppid()
    size, grab = x_screen()
    network = Network(os.environ.get("LATERDOG_PAGE_CDP_PORT") or PAGE_PORT)
    first = grab()
    time.sleep(BEFORE_GAP)
    second = grab()
    masked = moving_tiles(first, second, size)
    before = blanked(second, masked, size)
    network.arm()
    limit.cancel()
    limit = watchdog(COMMAND_LIMIT)
    open(place("ready"), "w").close()
    while not os.path.exists(place("go")):
        if os.path.exists(place("stop")) or os.getppid() != parent:
            return
        network.sleep(0.02)
    limit.cancel()
    watchdog(SETTLE_LIMIT)
    started = time.monotonic()
    network.input_done()
    result = settle(before, lambda: blanked(grab(), masked, size), size, floor, expects, masked, network.loading, lambda: time.monotonic() - started, network.sleep)
    verdict, picture = told(result, rule, size)
    with open(place("verdict"), "w") as out:
        out.write(json.dumps(verdict, separators=(",", ":")))
    if picture and pictures:
        open(place("picture"), "w").close()


def main(arguments):
    folder, floor, rule, pictures, expects = arguments
    try:
        watch(folder, floor, rule, pictures == "1", expects == "1")
    finally:
        open(os.path.join(folder, "done"), "w").close()


if __name__ == "__main__":
    main(sys.argv[1:])
`;
