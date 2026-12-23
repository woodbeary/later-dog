#!/usr/bin/python3
import base64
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

PASSWORD = "password text"
WEB_PAGES = frozenset(("document web", "document frame"))
CONTROLS = frozenset((
    "button", "push button", "toggle button", "check box", "radio button", "menu", "menu item", "check menu item",
    "radio menu item", "combo box", "entry", "text", PASSWORD, "slider", "spin button", "page tab", "link",
    "list item", "tree item", "table cell", "icon", "terminal", "canvas", "scroll bar", "tree table", "table",
))
NAMED_ONLY = frozenset(("table cell", "icon"))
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


class Walk:
    def __init__(self, atspi, app, deadline):
        self.atspi = atspi
        self.app = app
        self.deadline = deadline
        self.nodes = []
        self.visited = 0
        self.truncated = False

    def spent(self):
        if self.visited >= MAX_VISITED or len(self.nodes) >= MAX_NODES or time.monotonic() > self.deadline:
            self.truncated = True
            return True
        return False

    def visit(self, node, depth, chain):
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
            self.nodes.append({"id": identity(self.app, node, chain), "depth": depth, "role": role, "name": name, "states": shown, "bounds": bounds})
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
            self.visit(child, below, "%s/%s:%d" % (chain, role, index))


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


def observe(atspi, wanted, pid, screen, deadline):
    apps = open_apps(atspi)
    app = chosen(apps, wanted, pid)
    nodes = []
    truncated = False
    if app is not None:
        walk = Walk(atspi, app["name"], deadline)
        for window in sorted(app["windows"], key=lambda window: (not window["active"], window["index"])):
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
        say(observe(Atspi, wanted if isinstance(wanted, str) else None, front_process(), screen_size(), time.monotonic() + SECONDS))
    except Exception as error:
        say({"error": "failed", "detail": clipped(type(error).__name__)})
    finally:
        watchdog.cancel()


if __name__ == "__main__":
    main(sys.argv)
