#!/usr/bin/env node
// Claude Code hook: appends one JSON line per event to ~/.claude/fleet/events.jsonl.
// Used for SessionStart, UserPromptSubmit, Notification, Stop, SessionEnd (see docs/DESIGN.md).
// Reads the hook payload from stdin. Prints nothing and always exits 0, so it can never block or change a session.
// Override the folder with AGENT_IDE_FLEET_DIR (tests).
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const KEEP = ['session_id', 'transcript_path', 'cwd', 'hook_event_name', 'permission_mode',
  'source', 'reason', 'notification_type', 'message', 'title', 'stop_hook_active', 'agent_id', 'agent_type'];

function main(raw) {
  let p;
  try { p = JSON.parse(raw); } catch { return; }
  if (!p || typeof p !== 'object' || typeof p.session_id !== 'string') return;
  const e = { ts: Date.now(), event: p.hook_event_name ?? process.argv[2] ?? 'unknown' };
  for (const k of KEEP) if (p[k] !== undefined && k !== 'hook_event_name') e[k] = p[k];
  if (typeof p.prompt === 'string') e.prompt = p.prompt.slice(0, 300);
  if (typeof p.last_assistant_message === 'string') e.last_assistant_message = p.last_assistant_message.slice(-4000);
  // Stop: the background tasks (shells, subagents) still running when the turn ended. Kept short: the app only needs to
  // know whether any are running (the session host is never restarted while they are).
  if (Array.isArray(p.background_tasks)) {
    e.background_tasks = p.background_tasks.slice(0, 20).map((t) => {
      if (!t || typeof t !== 'object') return typeof t === 'string' ? t.slice(0, 200) : t;
      const o = {};
      for (const [k, v] of Object.entries(t).slice(0, 12)) {
        if (typeof v === 'string') o[k] = v.slice(0, 200);
        else if (typeof v === 'number' || typeof v === 'boolean') o[k] = v;
      }
      return o;
    });
  }
  const dir = process.env.AGENT_IDE_FLEET_DIR || join(homedir(), '.claude', 'fleet');
  mkdirSync(dir, { recursive: true });
  // One write per line, under the size where appends stay whole on Windows and POSIX.
  appendFileSync(join(dir, 'events.jsonl'), JSON.stringify(e) + '\n');
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { buf += c; });
process.stdin.on('end', () => {
  try { main(buf); } catch { /* never fail the session */ }
  process.exit(0);
});
// If no stdin ever closes, do not hang the session.
setTimeout(() => process.exit(0), 3000).unref();
