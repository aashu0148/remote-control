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


def focus_chat_input(target_pid: int):
    try:
        import pyatspi
        target_app = _find_app(target_pid)
    except Exception:
        print(json.dumps({"focused": False, "reason": "atspi_unavailable"}))
        return

    if target_app is None:
        print(json.dumps({"focused": False, "reason": "app_not_found"}))
        return

    best_node = None
    best_score = -1.0
    visited = 0

    def walk(node, depth=0):
        nonlocal visited, best_node, best_score
        if node is None or depth > 18 or visited > 900:
            return
        visited += 1
        try:
            role = node.getRoleName()
            state = node.getState()
            if role in ("entry", "text", "document web") and state.contains(pyatspi.STATE_EDITABLE):
                comp = node.queryComponent()
                ext = comp.getExtents(pyatspi.DESKTOP_COORDS)
                if ext.width >= 120 and ext.height >= 20:
                    score = float(ext.y) + float(ext.width) * 0.25
                    if score > best_score:
                        best_score = score
                        best_node = node
            for i in range(node.childCount):
                walk(node.getChildAtIndex(i), depth + 1)
        except Exception:
            return

    walk(target_app)
    if best_node is not None:
        try:
            best_node.queryComponent().grabFocus()
            print(json.dumps({"focused": True}))
            return
        except Exception:
            pass
    print(json.dumps({"focused": False, "reason": "no_editable_input_found"}))


def click_button(target_pid: int, labels_csv: str):
    wanted = {lbl.strip().lower() for lbl in labels_csv.split(",") if lbl.strip()}
    try:
        target_app = _find_app(target_pid)
    except Exception:
        print(json.dumps({"clicked": False, "reason": "atspi_unavailable"}))
        return

    if target_app is None:
        print(json.dumps({"clicked": False, "reason": "app_not_found"}))
        return

    visited = 0
    clicked_label = None

    def walk(node, depth=0):
        nonlocal visited, clicked_label
        if clicked_label is not None or node is None or depth > 16 or visited > 700:
            return
        visited += 1
        try:
            role = node.getRoleName()
            name = (node.name or "").strip().lower()
            if role == "push button" and name in wanted:
                try:
                    action = node.queryAction()
                    if action.nActions > 0:
                        action.doAction(0)
                        clicked_label = name
                        return
                except Exception:
                    pass
            for i in range(node.childCount):
                walk(node.getChildAtIndex(i), depth + 1)
        except Exception:
            return

    walk(target_app)
    if clicked_label:
        print(json.dumps({"clicked": True, "label": clicked_label}))
    else:
        print(json.dumps({"clicked": False}))


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.stderr.write("Usage: steward_atspi.py [--focus-input|--click-button] <pid> [labels]\n")
        sys.exit(1)
    if sys.argv[1] == "--focus-input" and len(sys.argv) >= 3:
        focus_chat_input(int(sys.argv[2]))
    elif sys.argv[1] == "--click-button" and len(sys.argv) >= 4:
        click_button(int(sys.argv[2]), sys.argv[3])
    else:
        read_atspi(int(sys.argv[1]))
