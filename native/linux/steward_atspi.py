#!/usr/bin/env python3
"""Steward Linux X11 Accessibility (AT-SPI2) reader & chat-input locator."""
import json
import sys


def _find_app(target_pid: int):
    import pyatspi
    desktop = pyatspi.Registry.getDesktop(0)
    for app in desktop:
        if app is None:
            continue
        try:
            if app.get_process_id() == target_pid:
                return app
        except Exception:
            continue
    return None


def read_atspi(target_pid: int):
    result = {
        "pid": target_pid,
        "app": "",
        "focusedTitle": "",
        "text": "",
        "dialogs": [],
        "trusted": True,
    }
    try:
        target_app = _find_app(target_pid)
    except Exception:
        result["trusted"] = False
        print(json.dumps(result))
        return

    if target_app is None:
        print(json.dumps(result))
        return

    result["app"] = target_app.name or ""
    chunks = []
    dialogs = []
    visited = 0
    max_nodes = 900

    def walk(node, depth=0):
        nonlocal visited
        if node is None or depth > 18 or visited > max_nodes:
            return
        visited += 1
        try:
            role = node.getRoleName()
            name = (node.name or "").strip()
            if role in ("dialog", "alert", "file chooser") and name:
                dialogs.append(name)
            try:
                ti = node.queryText()
                txt = ti.getText(0, ti.characterCount).strip()
                if txt:
                    chunks.append(txt)
            except Exception:
                if role in ("label", "heading", "paragraph", "static") and name:
                    chunks.append(name)
            for i in range(node.childCount):
                walk(node.getChildAtIndex(i), depth + 1)
        except Exception:
            return

    walk(target_app)
    deduped = []
    for c in chunks:
        if not deduped or deduped[-1] != c:
            deduped.append(c)

    result["text"] = "\n".join(deduped[-120:])
    result["dialogs"] = list(set(dialogs))
    print(json.dumps(result))


def visible_at(window, x, y):
    """Conservative X11 overlap check. Never raise a window to find a target."""
    import subprocess
    fields = subprocess.check_output(["wmctrl", "-lpG"], text=True, timeout=1)
    windows = [row.split(maxsplit=7) for row in fields.splitlines() if row.strip()]
    target = int(window[4:], 16)
    desktop = next(row[1] for row in windows if int(row[0], 16) == target)
    inside = False
    for row in windows:
        if desktop != "-1" and row[1] not in ("-1", desktop):
            continue
        left, top, w, h = map(int, row[3:7])
        if left <= x < left + w and top <= y < top + h:
            if int(row[0], 16) != target:
                return False
            inside = True
    return inside


def find_control(app, at, kind, point, labels):
    active = [w for w in app if w and w.getState().contains(at.STATE_ACTIVE)]
    if len(active) != 1:
        return None
    candidates = []
    pending = [active[0]]
    # A partial search cannot establish uniqueness.
    for _ in range(1000):
        if not pending:
            break
        node = pending.pop()
        if node is None:
            continue
        state = node.getState()
        if not state.contains(at.STATE_SHOWING) or not state.contains(at.STATE_VISIBLE):
            continue
        pending.extend(node.getChildAtIndex(i) for i in range(node.childCount))
        role = node.getRoleName()
        if not state.contains(at.STATE_ENABLED):
            continue
        if kind == "focus":
            if role not in ("entry", "text", "document web") or not state.contains(at.STATE_EDITABLE):
                continue
        elif labels is not None:
            if role != "push button" or (node.name or "").strip().lower() not in labels:
                continue
        elif role not in ("push button", "menu item", "link", "check box", "toggle button", "radio button"):
            continue
        rect = node.queryComponent().getExtents(at.DESKTOP_COORDS)
        if rect.width <= 0 or rect.height <= 0:
            continue
        if kind == "focus" and (rect.width < 120 or rect.height < 20):
            continue
        if point and not (rect.x <= point[0] < rect.x + rect.width and rect.y <= point[1] < rect.y + rect.height):
            continue
        candidates.append((node, (rect.x, rect.y, rect.width, rect.height)))
    if pending or len(candidates) != 1:
        return None
    return candidates[0]


def action_index(node, kind):
    if kind == "focus":
        return None
    action = node.queryAction()
    names = {"show menu", "context menu", "show context menu"} if kind == "menu" else {
        "click", "press", "activate", "toggle"}
    indices = [i for i in range(action.nActions) if action.getName(i).lower() in names]
    return indices[0] if len(indices) == 1 else None


def perform(pid, window, kind, point=None, labels=None):
    from steward_cursor import active_window, dispatch, refuse

    if not pid or (point and not window):
        refuse(kind, "requires_system_pointer")
    try:
        import pyatspi as at
        target = active_window(pid, window)
        if not target:
            refuse(kind, "focus_unverified")
        app = _find_app(pid)
        result = find_control(app, at, kind, point, labels) if app else None
        if not result:
            refuse(kind, "requires_system_pointer" if point else "target_unverified")
        node, rect = result
        label = (node.name or "").strip().lower() if labels else None
        x, y = point or (rect[0] + rect[2] // 2, rect[1] + rect[3] // 2)
        visible = visible_at(target, x, y)
        if point and not visible:
            refuse(kind, "target_obscured")
        index = action_index(node, kind)
        if kind != "focus" and index is None:
            refuse(kind, "requires_system_pointer")
    except NotImplementedError:
        refuse(kind, "requires_system_pointer")
    except Exception:
        refuse(kind, "atspi_unavailable")

    def invoke(cancelled):
        if (find_control(app, at, kind, point, labels) != result or
                action_index(node, kind) != index or (point and not visible_at(target, x, y))
                or active_window(pid, target) != target or cancelled.is_set()):
            return False
        if kind == "focus":
            return (node.queryComponent().grabFocus() and node.getState().contains(at.STATE_FOCUSED)
                    and active_window(pid, target) == target)
        return node.queryAction().doAction(index)

    method = "atspi_focus" if kind == "focus" else "atspi_action"
    dispatch(kind, method, invoke, windowId=target, **({"x": x, "y": y} if visible else {}))
    status = {"focused": True} if kind == "focus" else {"clicked": True}
    if labels:
        status["label"] = label
    print(json.dumps(dict(ok=True, method=method, **status)))


if __name__ == "__main__":
    if sys.argv[1] in ("--click", "--menu"):
        import argparse
        from steward_cursor import refuse
        parser = argparse.ArgumentParser()
        parser.add_argument("x", type=int)
        parser.add_argument("y", type=int)
        parser.add_argument("mode", nargs="?", default="single")
        parser.add_argument("--pid", "--target-pid", type=int)
        parser.add_argument("--window", "--target-window")
        args = parser.parse_args(sys.argv[2:])
        if args.mode != "single":
            refuse("click", "requires_system_pointer")
        perform(args.pid, args.window, sys.argv[1][2:], point=(args.x, args.y))
    elif sys.argv[1] == "--focus-input":
        perform(int(sys.argv[2]), sys.argv[3] if len(sys.argv) > 3 else "", "focus")
    elif sys.argv[1] == "--click-button":
        wanted = {label.strip().lower() for label in sys.argv[3].split(",") if label.strip()}
        perform(int(sys.argv[2]), sys.argv[4] if len(sys.argv) > 4 else "", "click", labels=wanted)
    else:
        read_atspi(int(sys.argv[1]))
