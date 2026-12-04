#!/usr/bin/env python3
"""Steward Linux X11 floating always-on-top control banner (GTK3)."""
import json
import os
import sys
import threading
import urllib.request

try:
    import gi
    gi.require_version("Gtk", "3.0")
    from gi.repository import Gtk, GLib
except Exception as exc:
    sys.stderr.write(f"GTK3 unavailable for Steward banner: {exc}\n")
    sys.exit(1)

BASE_URL = os.environ.get("STEWARD_LOCAL_URL", "http://127.0.0.1:8443")
TOKEN = os.environ.get("STEWARD_BANNER_TOKEN", "")
if not TOKEN:
    _home = os.environ.get("STEWARD_HOME", os.path.expanduser("~/.steward"))
    _tok_path = os.path.join(_home, ".internal-token")
    if os.path.exists(_tok_path):
        try:
            with open(_tok_path, "r", encoding="utf-8") as _f:
                TOKEN = _f.read().strip()
        except Exception:
            TOKEN = ""


class StewardBanner(Gtk.Window):
    def __init__(self):
        super().__init__(title="Steward Control")
        self.current_state = "paused"
        self.human_active = False

        self.set_decorated(False)
        self.set_keep_above(True)
        self.set_skip_taskbar_hint(True)
        self.set_skip_pager_hint(True)
        self.set_accept_focus(False)
        self.stick()
        self.set_default_size(400, 38)

        css = b"""
        window {
          background-color: rgba(18, 22, 30, 0.94);
          border: 1px solid rgba(255, 255, 255, 0.16);
          border-radius: 18px;
        }
        label { color: #f4f6fa; font-weight: 600; font-size: 13px; }
        button { padding: 2px 10px; font-size: 12px; }
        """
        provider = Gtk.CssProvider()
        provider.load_from_data(css)
        Gtk.StyleContext.add_provider_for_screen(
            self.get_screen(), provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION
        )

        box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)
        box.set_margin_start(14)
        box.set_margin_end(12)
        box.set_margin_top(6)
        box.set_margin_bottom(6)

        self.label = Gtk.Label(label="● Steward has control")
        self.label.set_xalign(0)
        box.pack_start(self.label, True, True, 0)

        self.toggle_btn = Gtk.Button(label="Pause")
        self.toggle_btn.connect("clicked", self.on_toggle)
        box.pack_start(self.toggle_btn, False, False, 0)

        self.quit_btn = Gtk.Button(label="Quit")
        self.quit_btn.connect("clicked", self.on_quit)
        box.pack_start(self.quit_btn, False, False, 0)

        self.add(box)
        self.show_all()

        # Position top-center of primary monitor
        display = self.get_display()
        monitor = display.get_primary_monitor() or display.get_monitor(0)
        if monitor:
            geo = monitor.get_geometry()
            self.move(geo.x + (geo.width - 400) // 2, geo.y + 8)

        GLib.timeout_add(1500, self.schedule_poll)
        self.schedule_poll()

    def _headers(self):
        h = {"Content-Type": "application/json"}
        if TOKEN:
            h["x-steward-internal-token"] = TOKEN
        return h

    def schedule_poll(self):
        threading.Thread(target=self._poll, daemon=True).start()
        return True

    def _poll(self):
        try:
            req = urllib.request.Request(f"{BASE_URL}/internal/control", headers=self._headers())
            with urllib.request.urlopen(req, timeout=1.2) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                GLib.idle_add(self._apply_state, data.get("state", "paused"), bool(data.get("humanActive", False)))
        except Exception:
            pass

    def _apply_state(self, state, human_active):
        self.current_state = state
        self.human_active = human_active
        if state == "quit":
            Gtk.main_quit()
            return False
        if state == "active" and human_active:
            self.label.set_text("◐ Steward yielded (you are active)")
            self.toggle_btn.set_label("Hand Back")
        elif state == "active":
            self.label.set_text("● Steward has control")
            self.toggle_btn.set_label("Pause")
        else:
            self.label.set_text("◌ Steward paused (read-only)")
            self.toggle_btn.set_label("Resume")
        return False

    def _post(self, path):
        def run():
            try:
                req = urllib.request.Request(
                    f"{BASE_URL}{path}",
                    data=b'{"by":"host"}',
                    headers=self._headers(),
                    method="POST",
                )
                with urllib.request.urlopen(req, timeout=2.0):
                    pass
                self._poll()
            except Exception:
                pass
        threading.Thread(target=run, daemon=True).start()

    def on_toggle(self, _btn):
        if self.current_state == "active" and self.human_active:
            self._post("/internal/control/resume")
        elif self.current_state == "active":
            self._post("/internal/control/pause")
        else:
            self._post("/internal/control/resume")

    def on_quit(self, _btn):
        self._post("/internal/control/quit")
        GLib.timeout_add(400, Gtk.main_quit)


if __name__ == "__main__":
    win = StewardBanner()
    win.connect("destroy", Gtk.main_quit)
    Gtk.main()
