#!/usr/bin/python3
import base64
import ctypes
import hashlib
import json
import os
import subprocess
import sys
import threading
import time

MARKER = "/run/laterdog/desktop-tree"
MAX_NODES = 200
MAX_VISITED = 1500
MAX_CHILDREN = 200
MAX_DEPTH = 40
MAX_APPS = 12
MAX_WINDOWS = 4
NAME_CHARS = 80
SECONDS = 8
HARD_SECONDS = 12
EDGE_SLACK = 12
X_VIEWABLE = 2
X_INPUT_ONLY = 2
CLIENT_DEPTH = 2

PASSWORD = "password text"
WEB_PAGES = frozenset(("document web", "document frame"))
CONTROLS = frozenset((
    "button", "push button", "toggle button", "check box", "radio button", "menu", "menu item", "check menu item",
    "radio menu item", "combo box", "entry", "text", PASSWORD, "slider", "spin button", "page tab", "link",
    "list item", "tree item", "table cell", "icon", "terminal", "canvas", "scroll bar", "tree table", "table",
))
NAMED_ONLY = frozenset(("table cell", "icon"))
MENUS = frozenset(("menu", "popup menu"))
SHOWN_STATES = (("focused", "FOCUSED"), ("checked", "CHECKED"), ("selected", "SELECTED"), ("expanded", "EXPANDED"), ("pressed", "PRESSED"), ("editable", "EDITABLE"))


def asked(call, fallback):
    try:
        value = call()
    except Exception:
        return fallback
    return fallback if value is None else value


def clipped(text):
    words = " ".join(str(text or "").split())
    return words if len(words) <= NAME_CHARS else words[: NAME_CHARS - 1] + "\u2026"


def children(node):
    count = asked(node.get_child_count, 0)
    for index in range(min(max(count, 0), MAX_CHILDREN)):
        child = asked(lambda: node.get_child_at_index(index), None)
        if child is not None:
            yield index, child


def has_state(atspi, states, name):
    return states is not None and states.contains(getattr(atspi.StateType, name))


def labelled_by(atspi, node):
    for relation in asked(node.get_relation_set, []):
        if asked(relation.get_relation_type, None) != atspi.RelationType.LABELLED_BY:
            continue
        words = [clipped(asked(relation.get_target(index).get_name, "")) for index in range(min(asked(relation.get_n_targets, 0), 3))]
        return clipped(" ".join(word for word in words if word))
    return ""


def name_of(atspi, node, role):
    if role == PASSWORD:
        return labelled_by(atspi, node)
    name = clipped(asked(node.get_name, "")) or labelled_by(atspi, node)
    if name or role not in CONTROLS:
        return name
    return clipped(asked(node.get_description, ""))


def bounds_of(atspi, node):
    component = asked(node.get_component_iface, None)
    if component is None:
        return None
    rect = asked(lambda: atspi.Component.get_extents(component, atspi.CoordType.SCREEN), None)
    if rect is None or rect.width <= 0 or rect.height <= 0 or rect.width > 100000 or rect.height > 100000:
        return None
    return [rect.x, rect.y, rect.width, rect.height]


def identity(app, node, chain):
    path = getattr(node, "path", None)
    place = path if isinstance(path, str) and path else chain
    return hashlib.sha1(("%s\n%s" % (app, place)).encode("utf-8", "replace")).hexdigest()[:8]


class Attributes(ctypes.Structure):
    _fields_ = [
        ("x", ctypes.c_int), ("y", ctypes.c_int), ("width", ctypes.c_int), ("height", ctypes.c_int),
        ("border_width", ctypes.c_int), ("depth", ctypes.c_int), ("visual", ctypes.c_void_p), ("root", ctypes.c_ulong),
        ("window_class", ctypes.c_int), ("bit_gravity", ctypes.c_int), ("win_gravity", ctypes.c_int),
        ("backing_store", ctypes.c_int), ("backing_planes", ctypes.c_ulong), ("backing_pixel", ctypes.c_ulong),
        ("save_under", ctypes.c_int), ("colormap", ctypes.c_ulong), ("map_installed", ctypes.c_int),
        ("map_state", ctypes.c_int), ("all_event_masks", ctypes.c_long), ("your_event_mask", ctypes.c_long),
        ("do_not_propagate_mask", ctypes.c_long), ("override_redirect", ctypes.c_int), ("screen", ctypes.c_void_p),
    ]


IGNORE_X_ERRORS = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)(lambda display, event: 0)


def screen_windows():
    x11 = ctypes.CDLL("libX11.so.6")
    pointer, number, long = ctypes.c_void_p, ctypes.c_ulong, ctypes.c_long
    for function, result, arguments in (
        (x11.XOpenDisplay, pointer, [ctypes.c_char_p]),
        (x11.XCloseDisplay, ctypes.c_int, [pointer]),
        (x11.XDefaultRootWindow, number, [pointer]),
        (x11.XInternAtom, number, [pointer, ctypes.c_char_p, ctypes.c_int]),
        (x11.XFree, ctypes.c_int, [pointer]),
        (x11.XQueryTree, ctypes.c_int, [pointer, number, pointer, pointer, pointer, pointer]),
        (x11.XGetWindowAttributes, ctypes.c_int, [pointer, number, pointer]),
        (x11.XGetWindowProperty, ctypes.c_int, [pointer, number, number, long, long, ctypes.c_int, number, pointer, pointer, pointer, pointer, pointer]),
    ):
        function.restype, function.argtypes = result, arguments
    x11.XSetErrorHandler(IGNORE_X_ERRORS)
    display = x11.XOpenDisplay(None)
    if not display:
        return []
    pid_atom, title_atom = x11.XInternAtom(display, b"_NET_WM_PID", 0), x11.XInternAtom(display, b"_NET_WM_NAME", 0)

    def below(window):
        root, parent, found, count = number(), number(), ctypes.POINTER(number)(), ctypes.c_uint()
        if not x11.XQueryTree(display, window, ctypes.byref(root), ctypes.byref(parent), ctypes.byref(found), ctypes.byref(count)):
            return []
        result = [found[index] for index in range(count.value)]
        if found:
            x11.XFree(found)
        return result

    def value(window, atom):
        kind, width, count, rest, data = number(), ctypes.c_int(), number(), number(), pointer()
        status = x11.XGetWindowProperty(display, window, atom, 0, 256, 0, 0, ctypes.byref(kind), ctypes.byref(width), ctypes.byref(count), ctypes.byref(rest), ctypes.byref(data))
        if status != 0 or not data:
            return None
        try:
            if width.value == 32 and count.value:
                return ctypes.cast(data, ctypes.POINTER(number))[0]
            return ctypes.string_at(data, count.value).decode("utf-8", "replace") if width.value == 8 else None
        finally:
            x11.XFree(data)

    def attributes(window):
        found = Attributes()
        return found if x11.XGetWindowAttributes(display, window, ctypes.byref(found)) else None

    def client(window, box, depth):
        pid = value(window, pid_atom)
        if pid is not None:
            return pid, value(window, title_atom), box
        if depth < CLIENT_DEPTH:
            for child in below(window):
                inner = attributes(child)
                if inner is None or inner.map_state != X_VIEWABLE:
                    continue
                found = client(child, [box[0] + inner.x, box[1] + inner.y, inner.width, inner.height], depth + 1)
                if found:
                    return found
        return None

    stack = []
    try:
        for window in below(x11.XDefaultRootWindow(display)):
            outer = attributes(window)
            if outer is None or outer.map_state != X_VIEWABLE or outer.window_class == X_INPUT_ONLY:
                continue
            frame = [outer.x, outer.y, outer.width + 2 * outer.border_width, outer.height + 2 * outer.border_width]
            pid, title, inside = client(window, frame, 0) or (None, None, frame)
            stack.append({"pid": pid, "title": clipped(title), "popup": bool(outer.override_redirect), "frame": frame, "client": inside})
    finally:
        x11.XCloseDisplay(display)
    return stack


def near(box, bounds):
    edges = lambda rect: (rect[0], rect[1], rect[0] + rect[2], rect[1] + rect[3])
    return all(abs(one - two) <= EDGE_SLACK for one, two in zip(edges(box), edges(bounds)))


def own_window(stack, pid, window, windows):
    bounds, title = window["bounds"], window["title"]
    if bounds is None or pid is None:
        return None
    found = [index for index, entry in enumerate(stack)
             if entry["pid"] == pid and (near(entry["frame"], bounds) or near(entry["client"], bounds))
             and (entry["title"] == title or not entry["title"] or not title)]
    alike = [other for other in windows if other["title"] == title and other["bounds"] is not None and near(other["bounds"], bounds)]
    if not found or (len(found) < len(alike) and not window["active"]):
        return None
    return found[-1] if window["active"] else found[0]


def on_top(stack, own, pid, bounds, in_menu):
    if own is None:
        return False
    across, down = bounds[0] + bounds[2] // 2, bounds[1] + bounds[3] // 2
    for index in range(len(stack) - 1, -1, -1):
        left, top, wide, high = stack[index]["frame"]
        if left <= across < left + wide and top <= down < top + high:
            return index == own or (in_menu and index > own and stack[index]["popup"] and stack[index]["pid"] == pid)
    return False


class Walk:
    def __init__(self, atspi, app, deadline, stack, pid):
        self.atspi = atspi
        self.app = app
        self.deadline = deadline
        self.stack = stack
        self.pid = pid
        self.own = None
        self.nodes = []
        self.visited = 0
        self.truncated = False

    def spent(self):
        if self.visited >= MAX_VISITED or len(self.nodes) >= MAX_NODES or time.monotonic() > self.deadline:
            self.truncated = True
            return True
        return False

    def visit(self, node, depth, chain, in_menu=False):
        if self.spent():
            return
        self.visited += 1
        states = asked(node.get_state_set, None)
        root = chain.count("/") == 0
        if not root and not (has_state(self.atspi, states, "VISIBLE") and has_state(self.atspi, states, "SHOWING")):
            return
        role = str(asked(node.get_role_name, "unknown"))
        web = role in WEB_PAGES
        name = name_of(self.atspi, node, role)
        bounds = bounds_of(self.atspi, node)
        below = depth
        if bounds is not None and (root or web or name or (role in CONTROLS and role not in NAMED_ONLY)):
            shown = [word for word, state in SHOWN_STATES if has_state(self.atspi, states, state)]
            if not has_state(self.atspi, states, "SENSITIVE") and not root:
                shown.append("disabled")
            entry = {"id": identity(self.app, node, chain), "depth": depth, "role": role, "name": name, "states": shown, "bounds": bounds}
            if not on_top(self.stack, self.own, self.pid, bounds, in_menu):
                entry["covered"] = True
            self.nodes.append(entry)
            below = depth + 1
        if web or role == PASSWORD:
            return
        if asked(node.get_child_count, 0) > MAX_CHILDREN or chain.count("/") >= MAX_DEPTH:
            self.truncated = True
        if chain.count("/") >= MAX_DEPTH:
            return
        for index, child in children(node):
            if self.spent():
                return
            self.visit(child, below, "%s/%s:%d" % (chain, role, index), in_menu or role in MENUS)


def front_process():
    try:
        out = subprocess.run(["xdotool", "getactivewindow", "getwindowpid"], capture_output=True, text=True, timeout=2)
    except Exception:
        return None
    words = out.stdout.split()
    return int(words[-1]) if out.returncode == 0 and words and words[-1].isdigit() else None


def screen_size():
    try:
        out = subprocess.run(["xdotool", "getdisplaygeometry"], capture_output=True, text=True, timeout=2).stdout.split()
        return [int(out[0]), int(out[1])]
    except Exception:
        return [0, 0]


def open_apps(atspi):
    found = []
    desktop = atspi.get_desktop(0)
    for _, app in children(desktop):
        windows = []
        for index, window in children(app):
            states = asked(window.get_state_set, None)
            if not has_state(atspi, states, "SHOWING"):
                continue
            windows.append({"node": window, "index": index, "title": clipped(asked(window.get_name, "")), "active": has_state(atspi, states, "ACTIVE")})
        if windows:
            found.append({"name": clipped(asked(app.get_name, "")) or "unnamed app", "pid": asked(app.get_process_id, None), "windows": windows})
    return found


def chosen(apps, wanted, pid):
    if wanted:
        low = wanted.lower()
        for app in apps:
            if low in app["name"].lower():
                return app
        return next((app for app in apps if any(low in window["title"].lower() for window in app["windows"])), None)
    if pid is not None:
        return next((app for app in apps if app["pid"] == pid), None)
    active = [app for app in apps if any(window["active"] for window in app["windows"])]
    return next((app for app in active if any(window["active"] and window["title"] for window in app["windows"])), active[0] if active else None)


def observe(atspi, wanted, pid, screen, deadline, stack):
    apps = open_apps(atspi)
    app = chosen(apps, wanted, pid)
    nodes = []
    truncated = False
    if app is not None:
        walk = Walk(atspi, app["name"], deadline, stack, app["pid"])
        for window in app["windows"]:
            window["bounds"] = bounds_of(atspi, window["node"])
        for window in sorted(app["windows"], key=lambda window: (not window["active"], window["index"])):
            walk.own = own_window(stack, app["pid"], window, app["windows"])
            walk.visit(window["node"], 0, str(window["index"]))
        nodes, truncated = walk.nodes, walk.truncated
    titled = [(other["name"], [window["title"] for window in other["windows"] if window["title"]]) for other in apps if other is not app]
    others = [{"app": name, "windows": titles[:MAX_WINDOWS]} for name, titles in titled if titles]
    seen = {"screen": screen, "app": app["name"] if app else None, "others": others[:MAX_APPS], "nodes": nodes, "truncated": truncated or len(others) > MAX_APPS}
    digest = hashlib.sha256(json.dumps(seen, sort_keys=True).encode("utf-8", "replace")).hexdigest()[:16]
    return dict(seen, version=1, hash=digest)


def say(answer):
    sys.stdout.write(json.dumps(answer, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def give_up():
    say({"error": "timeout"})
    os._exit(0)


def main(argv):
    if not os.path.exists(MARKER):
        return say({"error": "off"})
    watchdog = threading.Timer(HARD_SECONDS, give_up)
    watchdog.daemon = True
    watchdog.start()
    try:
        wanted = json.loads(base64.b64decode(argv[1])).get("app") if len(argv) > 1 else None
        import gi

        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi

        Atspi.set_timeout(800, 2000)
        say(observe(Atspi, wanted if isinstance(wanted, str) else None, front_process(), screen_size(), time.monotonic() + SECONDS, asked(screen_windows, [])))
    except Exception as error:
        say({"error": "failed", "detail": clipped(type(error).__name__)})
    finally:
        watchdog.cancel()


if __name__ == "__main__":
    main(sys.argv)
