#!/usr/bin/env python3
"""Steward Linux X11 floating always-on-top control banner (GTK3)."""
import http.client
import json
import math
import os
import sys
import threading
import time
import urllib.request
import steward_cursor as cursor

try:
    import gi
    gi.require_version("Gtk", "3.0")
    gi.require_version("GdkX11", "3.0")
    from gi.repository import Gtk, GLib, GdkX11
except Exception as exc:
    sys.stderr.write(f"GTK3 unavailable for Steward banner: {exc}\n")
    sys.exit(1)

BASE_URL = os.environ.get("STEWARD_LOCAL_URL", "http://127.0.0.1:8443")
TOKEN = cursor.token()

try:
    gi.require_foreign("cairo")
    import cairo
except (ImportError, ValueError):
    cairo = None  # Banner-only fallback on hosts without the GTK drawing bindings.


class CursorWindow(Gtk.Window):
    """A popup excluded from focus, hit testing and the task switcher."""
    WIDTH, HEIGHT = 194, 84

    def __init__(self):
        super().__init__(type=Gtk.WindowType.POPUP)
        self.set_title("Steward Cursor")
        self.set_app_paintable(True)
        self.set_accept_focus(False)
        self.set_focus_on_map(False)
        self.set_decorated(False)
        self.set_keep_above(True)
        self.set_skip_taskbar_hint(True)
        self.set_skip_pager_hint(True)
        self.set_default_size(self.WIDTH, self.HEIGHT)
        self.set_visual(self.get_screen().get_rgba_visual())
        self.connect("draw", self.draw_tip)
        self.realize()
        self.get_window().set_pass_through(True)
        self.event = None
        self.pulse = None

    def target_frame(self):
        if not self.event.get("windowId"):
            return ()
        active = self.get_screen().get_active_window()
        if not active or self.event["windowId"] != f"x11-0x{GdkX11.X11Window.get_xid(active):08x}":
            return None
        return (active.get_origin(), active.get_width(), active.get_height())

    def position(self, event):
        self.hide()
        self.event = event
        self.frame = self.target_frame()
        if self.frame is None:
            return
        # X11 AT-SPI reports root coordinates, GTK windows use logical units.
        scale = self.get_scale_factor()
        x, y = round(event["x"] / scale), round(event["y"] / scale)
        monitor = self.get_display().get_monitor_at_point(x, y)
        if not monitor:
            return
        g = monitor.get_geometry()
        if not (g.x <= x < g.x + g.width and g.y <= y < g.y + g.height):
            return
        left = max(g.x, min(x - 20, g.x + g.width - self.WIDTH))
        top = max(g.y, min(y - 20, g.y + g.height - self.HEIGHT))
        self.tx, self.ty = x - left, y - top
        self.sx = 1 if self.tx <= self.WIDTH / 2 else -1
        self.sy = 1 if self.ty <= self.HEIGHT / 2 else -1
        self.move(left, top)
        self.show()
        if self.pulse:
            GLib.source_remove(self.pulse)
            self.pulse = None
        self.radius = 0
        if event["phase"] == "accepted" and event["kind"] in ("click", "menu"):
            self.radius = 9
            if self.get_settings().get_property("gtk-enable-animations"):
                self.pulse = GLib.timeout_add(25, self.animate)
        self.queue_draw()

    def animate(self):
        self.radius += 2
        if self.radius > 21 or not self.get_visible():
            self.radius = 0
            self.pulse = None
        self.queue_draw()
        return bool(self.pulse)

    def draw_tip(self, widget, ctx):
        ctx.set_operator(cairo.OPERATOR_CLEAR)
        ctx.paint()
        if not self.event:
            return True
        ctx.set_operator(cairo.OPERATOR_OVER)
        ctx.translate(self.tx, self.ty)
        ctx.set_line_join(cairo.LINE_JOIN_ROUND)
        ink, cyan, white = (0.02, 0.08, 0.12), (0.10, 0.88, 1), (1, 1, 1)
        if self.radius:
            ctx.arc(0, 0, self.radius, 0, 2 * math.pi)
            ctx.set_source_rgb(*cyan)
            ctx.set_line_width(2)
            ctx.stroke()
        if self.event["kind"] == "scroll":
            d = -1 if self.event.get("direction") == "up" else 1
            for offset in (7, 13):
                ctx.move_to(-5, offset * d)
                ctx.rel_line_to(5, 4 * d)
                ctx.rel_line_to(5, -4 * d)
            ctx.set_line_width(3)
            ctx.set_source_rgb(*cyan)
            ctx.stroke()
        sx, sy = self.sx, self.sy
        ctx.move_to(0, 0)
        for x, y in ((19, 8), (20, 24), (5, 17)):
            ctx.line_to(x * sx, y * sy)
        ctx.close_path()
        for width, color in ((5, white), (3, ink)):
            ctx.set_source_rgb(*color)
            ctx.set_line_width(width)
            ctx.stroke_preserve()
        ctx.set_source_rgb(*cyan)
        ctx.fill()

        guide = self.event["kind"] == "guide"
        width = 126 if guide else 78
        # Flip the label independently so the text always fits at the edge.
        left = min(self.WIDTH - width - self.tx - 1, 24) if sx > 0 else max(1 - self.tx, -width - 24)
        top = 11 if sy > 0 else -35
        ctx.rectangle(left, top, width, 24)
        ctx.set_source_rgb(*ink)
        ctx.fill_preserve()
        ctx.set_source_rgb(*cyan)
        ctx.set_line_width(1.5)
        ctx.stroke()
        ctx.select_font_face("Sans", cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD)
        ctx.set_font_size(13)
        ctx.move_to(left + 8, top + 17)
        ctx.set_source_rgb(*white)
        ctx.show_text("Steward · Guide" if guide else "Steward")
        return True


def status(event):
    phase = event["phase"]
    if phase == "skipped":
        reason = event.get("reason", "unavailable")
        detail = "needs mouse" if reason == "requires_system_pointer" else reason.replace("_", " ")
        return f"Steward · Skipped {event['kind']} ({detail})"
    if phase in ("failed", "unverified"):
        return "Steward · Unverified"
    return "Steward · " + event["kind"].capitalize()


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

        self.marker = CursorWindow() if (cairo and self.get_screen().get_rgba_visual()
                                         and self.get_screen().is_composited()) else None
        self.until = 0
        self.session = None
        self.sequence = -1
        self.get_screen().connect("monitors-changed", lambda *_: self.clear())
        GLib.timeout_add(100, self.check_position)
        threading.Thread(target=self.watch, daemon=True).start()
        GLib.timeout_add(1500, self.schedule_poll)
        self.schedule_poll()

    def watch(self):
        while True:
            conn = None
            try:
                conn = cursor.connection(3)
                conn.request("GET", "/internal/cursor", headers=self._headers())
                response = conn.getresponse()
                if response.status == 200:
                    for line in response:
                        if line.startswith(b"data:"):
                            GLib.idle_add(self.receive, json.loads(line[5:]))
            except (OSError, ValueError, http.client.HTTPException):
                pass
            finally:
                if conn:
                    conn.close()
                GLib.idle_add(self.clear)
            time.sleep(1)

    def clear(self):
        self.until = 0
        if self.marker:
            self.marker.hide()
        if self.current_state == "active":
            self.label.set_text("● Steward has control")
        return False

    def check_position(self):
        if self.until:
            if self.until <= time.time() * 1000:
                self.clear()
            elif self.marker and self.marker.get_visible() and self.marker.target_frame() != self.marker.frame:
                self.marker.hide()
        return True

    def receive(self, event):
        if self.session != event["sessionId"]:
            self.session, self.sequence = event["sessionId"], -1
        if event["seq"] <= self.sequence:
            return False
        self.sequence = event["seq"]
        self.clear()
        if (self.current_state != "active" or event["phase"] == "clear" or
                event["expiresAt"] <= time.time() * 1000):
            return False
        self.until = event["expiresAt"]
        self.label.set_text(status(event))
        if self.marker and "x" in event and event["phase"] in ("start", "accepted", "heartbeat"):
            self.marker.position(event)
        return False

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
        if state != "active":
            self.clear()
        if state == "quit":
            Gtk.main_quit()
            return False
        if state == "active":
            if not self.until:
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
        if self.current_state == "active":
            self.clear()
            self._post("/internal/control/pause")
        else:
            self._post("/internal/control/resume")

    def on_quit(self, _btn):
        self.clear()
        self._post("/internal/control/quit")
        GLib.timeout_add(400, Gtk.main_quit)


if __name__ == "__main__":
    win = StewardBanner()
    win.connect("destroy", Gtk.main_quit)
    Gtk.main()
