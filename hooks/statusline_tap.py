"""Status-line tap: saves the status-line JSON Claude Code sends, then runs the real status line on it.

Configured as the statusLine command:  python <this file> <the real status line command, as separate words>
e.g.  python C:/.../statusline_tap.py python C:/Users/me/.claude/statusline.py
With no command after it, it prints nothing. Writes ~/.claude/fleet/status/<session_id>.json with the context-window and
rate-limit figures and the time, then runs the real script in this same Python process (no second interpreter start) with
the same JSON on stdin, so the status line looks exactly as before. A failed write never touches the status line.
Override the folder with AGENT_IDE_FLEET_DIR (tests).
"""
import io
import json
import os
import runpy
import sys
import time

KEEP = ("session_id", "transcript_path", "cwd", "model", "context_window", "rate_limits", "version", "exceeds_200k_tokens")


def save(raw):
    d = json.loads(raw)
    sid = d.get("session_id")
    if not isinstance(sid, str) or not sid or any(c in sid for c in "/\\:"):
        return
    snap = {k: d[k] for k in KEEP if k in d}
    snap["ts"] = int(time.time() * 1000)
    folder = os.path.join(os.environ.get("AGENT_IDE_FLEET_DIR") or os.path.join(os.path.expanduser("~"), ".claude", "fleet"), "status")
    os.makedirs(folder, exist_ok=True)
    path = os.path.join(folder, sid + ".json")
    tmp = path + ".%d.tmp" % os.getpid()
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(snap, f)
        os.replace(tmp, path)  # readers never see a half-written file
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)  # the replace failed (file busy on Windows): skip this one, the next redraw writes again


def run_downstream(raw, argv):
    """Run the real status line on the same JSON. `python <script>.py` runs in this process (no second start-up);
    any other command runs as a child process with the JSON on stdin."""
    if not argv:
        return
    if len(argv) >= 2 and os.path.basename(argv[0]).lower().startswith(("python", "py")) and argv[1].lower().endswith(".py"):
        sys.stdin = io.TextIOWrapper(io.BytesIO(raw.encode("utf-8")), encoding="utf-8")
        sys.argv = argv[1:]
        runpy.run_path(argv[1], run_name="__main__")
        return
    import subprocess
    r = subprocess.run(argv, input=raw.encode("utf-8"), stdout=subprocess.PIPE)
    sys.stdout.buffer.write(r.stdout)


def main():
    raw = sys.stdin.buffer.read().decode("utf-8", "replace")
    try:
        save(raw)
    except Exception:
        pass  # the status line must not depend on the tap
    run_downstream(raw, sys.argv[1:])


if __name__ == "__main__":
    main()
