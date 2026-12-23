#!/usr/bin/env bash
# Usage: window-context.sh <pid> [project-path] [window-id]
# Inspects a window's process tree working directories, git branch/status, and root-level files.
# When project-path is explicitly provided (e.g. for a specific window in a multi-window IDE),
# scopes `projects` to that window's project while keeping other PID CWDs separate under `otherPidCwds`.
set -euo pipefail
PID="${1:?pid required}"
PROJECT_PATH="${2:-}"
WINDOW_ID="${3:-}"

python3 - "$PID" "$PROJECT_PATH" "$WINDOW_ID" <<'PY'
import json, os, subprocess, sys

pid = int(sys.argv[1])
explicit_path = sys.argv[2].strip() if len(sys.argv) > 2 else ""
window_id = sys.argv[3].strip() if len(sys.argv) > 3 else ""

def run(cmd, timeout=2.5):
    try:
        return subprocess.check_output(cmd, stderr=subprocess.DEVNULL, timeout=timeout, text=True)
    except Exception:
        return ""

# Build descendant PIDs (up to depth 4)
ps_out = run(["ps", "-axo", "pid=,ppid="])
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
if desc:
    lsof_out = run(["lsof", "-a", "-d", "cwd", "-Fn", "-p", ",".join(str(x) for x in desc)])
    for line in lsof_out.splitlines():
        if line.startswith("n"):
            p = line[1:].strip()
            if p and p not in ("/", home) and not p.startswith(("/System", "/Applications", "/usr", "/tmp", os.path.join(home, "Library"))):
                if p not in cwds:
                    cwds.append(p)

resolved_explicit = os.path.realpath(explicit_path) if explicit_path and os.path.isdir(explicit_path) else ""
if explicit_path and os.path.isdir(explicit_path):
    if explicit_path in cwds:
        cwds.remove(explicit_path)
    cwds.insert(0, explicit_path)

target_paths = [explicit_path] if (explicit_path and os.path.isdir(explicit_path)) else cwds[:8]
other_pid_cwds = [
    p for p in cwds
    if resolved_explicit and os.path.realpath(p) != resolved_explicit
] if resolved_explicit else []

projects = []
skip = {"node_modules", ".git", "dist", "build", ".next", ".turbo", ".DS_Store"}
for p in target_paths:
    branch = run(["git", "-C", p, "rev-parse", "--abbrev-ref", "HEAD"]).strip() or None
    if branch == "HEAD":
        sha = run(["git", "-C", p, "rev-parse", "--short", "HEAD"]).strip()
        branch = f"detached@{sha}" if sha else "HEAD"
    dirty = len([l for l in run(["git", "-C", p, "status", "--porcelain"]).splitlines() if l.strip()]) if branch else 0
    try:
        entries = sorted(
            [e + ("/" if os.path.isdir(os.path.join(p, e)) else "") for e in os.listdir(p) if not e.startswith(".") and e not in skip],
            key=lambda x: (not x.endswith("/"), x.lower()),
        )[:20]
    except Exception:
        entries = []
    projects.append({"path": p, "name": os.path.basename(p), "gitBranch": branch, "dirtyFiles": dirty, "rootEntries": entries})

out = {"pid": pid, "cwds": cwds[:10], "projects": projects}
if window_id:
    out["windowId"] = window_id
if other_pid_cwds:
    out["otherPidCwds"] = other_pid_cwds[:10]
print(json.dumps(out))
PY
