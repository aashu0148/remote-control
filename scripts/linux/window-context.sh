#!/usr/bin/env bash
# Usage: window-context.sh <pid> [project-path]
set -euo pipefail
PID="${1:?pid required}"
PROJECT_PATH="${2:-}"

python3 - "$PID" "$PROJECT_PATH" <<'PY'
import json, os, subprocess, sys

pid = int(sys.argv[1])
explicit_path = sys.argv[2].strip() if len(sys.argv) > 2 else ""

def run(cmd, timeout=2.5):
    try:
        return subprocess.check_output(cmd, stderr=subprocess.DEVNULL, timeout=timeout, text=True)
    except Exception:
        return ""

ps_out = run(["ps", "-eo", "pid=,ppid="])
children = {}
for line in ps_out.splitlines():
    parts = line.split()
    if len(parts) >= 2 and parts[0].isdigit() and parts[1].isdigit():
        children.setdefault(int(parts[1]), []).append(int(parts[0]))

desc = []
queue = [(pid, 0)]
seen = set()
while queue and len(seen) < 50:
    p, d = queue.pop(0)
    if p in seen:
        continue
    seen.add(p)
    desc.append(p)
    if d < 4:
        for ch in children.get(p, []):
            queue.append((ch, d + 1))

home = os.path.expanduser("~")
cwds = []
for p in desc:
    try:
        d = os.readlink(f"/proc/{p}/cwd")
        if d and d not in ("/", home) and not d.startswith(("/usr", "/tmp", "/var", "/etc")):
            if d not in cwds:
                cwds.append(d)
    except Exception:
        pass

if explicit_path and os.path.isdir(explicit_path) and explicit_path not in cwds:
    cwds.insert(0, explicit_path)

projects = []
skip = {"node_modules", ".git", "dist", "build", ".next", ".turbo"}
for p in cwds[:8]:
    branch = run(["git", "-C", p, "rev-parse", "--abbrev-ref", "HEAD"]).strip() or None
    dirty = len([l for l in run(["git", "-C", p, "status", "--porcelain"]).splitlines() if l.strip()]) if branch else 0
    try:
        entries = sorted(
            [e + ("/" if os.path.isdir(os.path.join(p, e)) else "") for e in os.listdir(p) if not e.startswith(".") and e not in skip],
            key=lambda x: (not x.endswith("/"), x.lower()),
        )[:20]
    except Exception:
        entries = []
    projects.append({"path": p, "name": os.path.basename(p), "gitBranch": branch, "dirtyFiles": dirty, "rootEntries": entries})

print(json.dumps({"pid": pid, "cwds": cwds[:10], "projects": projects}))
PY
