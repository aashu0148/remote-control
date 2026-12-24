"""Local cursor events and guarded X11 keyboard dispatch. Never inject mouse input."""
import http.client
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
from urllib.parse import urlsplit
import uuid


def token():
    value = os.getenv("STEWARD_INTERNAL_TOKEN") or os.getenv("STEWARD_BANNER_TOKEN")
    if value:
        return value
    try:
        return (Path(os.getenv("STEWARD_HOME", "~/.steward")).expanduser() /
                ".internal-token").read_text().strip()
    except OSError:
        return ""


def connection(timeout):
    url = urlsplit(os.getenv("STEWARD_LOCAL_URL", "http://127.0.0.1:8443"))
    if url.scheme != "http" or url.hostname not in ("127.0.0.1", "::1", "localhost"):
        raise ValueError("Cursor events require a loopback host")
    return http.client.HTTPConnection(url.hostname, url.port, timeout=timeout)


def post(event, path="/internal/cursor"):
    secret = token()
    if not secret:
        # CLI-only operation has no renderer. Managed input always needs an active host.
        return not (os.getenv("STEWARD_LOCAL_URL") or os.getenv("STEWARD_ENFORCE_LIVE_PAUSE") == "1")
    try:
        conn = connection(1)
        try:
            conn.request("POST", path, json.dumps(event), {
                "x-steward-internal-token": secret, "Content-Type": "application/json"})
            return 200 <= conn.getresponse().status < 300
        finally:
            conn.close()
    except (ValueError, OSError, http.client.HTTPException):
        return False


def refuse(kind, reason, phase="skipped", event=None):
    event = event or dict(kind=kind, method="none", actionId=str(uuid.uuid4()))
    post(dict(event, phase=phase, reason=reason))
    detail = ("It needs your mouse." if reason == "requires_system_pointer"
              else reason.replace("_", " ") + ".")
    status = "Unverified" if phase == "unverified" else "Skipped"
    print(json.dumps(dict(ok=False, clicked=False, sent=False, focused=False, refused=True,
                          reason=reason, error=f"{status} {kind}. {detail}")))
    raise SystemExit(4)


def dispatch(kind, method, invoke, **location):
    event = dict(actionId=str(uuid.uuid4()), kind=kind, method=method, **location)
    if not post(dict(event, phase="start")):
        refuse(kind, "control_unavailable", "failed", event)
    done, cancelled = threading.Event(), threading.Event()

    def heartbeat():
        while not done.wait(0.9):
            if not post(dict(event, phase="heartbeat")):
                cancelled.set()
                return

    threading.Thread(target=heartbeat, daemon=True).start()
    try:
        accepted = invoke(cancelled)
    except Exception:
        # If dispatch may already have happened, never try another method.
        accepted = False
    finally:
        done.set()
    if not accepted:
        refuse(kind, "action_unverified", "unverified", event)
    post(dict(event, phase="accepted"))


def xdotool(*args):
    return subprocess.check_output(["xdotool", *args], text=True, timeout=1).strip()


def active_window(pid, window):
    current = int(xdotool("getactivewindow"))
    if window and (not window.startswith("x11-") or int(window[4:], 16) != current):
        return None
    if pid and int(xdotool("getwindowpid", str(current))) != int(pid):
        return None
    return f"x11-0x{current:08x}"


def keyboard(command, pid, window, value, enter=False):
    kind = "type" if command == "type" else "shortcut"
    try:
        target = active_window(pid, window)
    except (OSError, subprocess.SubprocessError, ValueError):
        target = None
    if not target:
        refuse(kind, "focus_unverified")

    def invoke(cancelled):
        if active_window(pid, target) != target or cancelled.is_set():
            return False
        args = ["type", "--clearmodifiers", "--delay", "12", "--", value] if command == "type" else [
            "key", "--clearmodifiers", value]
        with subprocess.Popen(["xdotool", *args]) as proc:
            while proc.poll() is None:
                if cancelled.wait(0.025):
                    proc.terminate()
                    return False
            if proc.returncode:
                return False
        if enter:
            if active_window(pid, target) != target or cancelled.is_set():
                return False
            subprocess.run(["xdotool", "key", "--clearmodifiers", "Return"], check=True)
        return True

    dispatch(kind, "keyboard", invoke, windowId=target)


if __name__ == "__main__":
    command, *args = sys.argv[1:]
    if command == "hide":
        if token() and not post({}, "/internal/cursor/hide"):
            sys.exit("Could not clear Steward cursor for capture")
    elif command == "skip":
        refuse(args[0], "requires_system_pointer")
    elif command in ("type", "key"):
        keyboard(command, args[0], args[1], args[2], "--enter" in args[3:])
    elif command in ("type-text", "hotkey"):
        import argparse
        parser = argparse.ArgumentParser()
        parser.add_argument("--enter", action="store_true")
        parser.add_argument("--pid", "--target-pid", type=int)
        parser.add_argument("--window", "--target-window")
        opts = parser.parse_args(args[1:])
        keyboard("type" if command == "type-text" else "key",
                 opts.pid, opts.window, args[0], opts.enter and command == "type-text")
    else:
        sys.exit("Unknown command")
