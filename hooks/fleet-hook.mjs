#!/usr/bin/env node
// Claude Code hook: appends one JSON line per event to ~/.claude/fleet/events.jsonl.
// Used for SessionStart, UserPromptSubmit, Notification, Stop, SessionEnd (see docs/DESIGN.md).
// Reads the hook payload from stdin. Prints nothing and always exits 0, so it can never block or change a session.
// Override the folder with AGENT_IDE_FLEET_DIR (tests).
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const KEEP = ['session_id', 'transcript_path', 'cwd', 'hook_event_name', 'permission_mode',
  'source', 'reason', 'notification_type', 'message', 'title', 'stop_hook_active', 'agent_id', 'agent_type'];

/**
 * The pid and start time of the claude process this hook belongs to, so the app can tell a running session from an ended one.
 * Hooks run through a shell (on this machine: node <- bash <- bash <- bash <- claude.exe), so walk up from our parent. The
 * process list costs ~0.4 s (PowerShell), so it is looked up once per session and kept in <fleet>/pids/<session>.json; again on
 * SessionStart (a resume is a new process) and when the remembered pid has died.
 */
function claudeProcess(dir, sessionId, fresh) {
  const file = join(dir, 'pids', `${sessionId.replace(/[^A-Za-z0-9-]/g, '_')}.json`);
  if (!fresh) {
    try {
      const c = JSON.parse(readFileSync(file, 'utf8'));
      process.kill(c.pid, 0); // throws if it is gone
      return c;
    } catch { /* look it up */ }
  }
  if (process.platform !== 'win32') return null;
  const ps = "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate | ForEach-Object { '{0},{1},{2},{3}' -f $_.ProcessId,$_.ParentProcessId,$_.Name,([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }";
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 6000 });
  const procs = new Map();
  for (const line of out.split(/\r?\n/)) {
    const [pid, ppid, name, started] = line.split(',');
    if (pid) procs.set(Number(pid), { ppid: Number(ppid), name, started: Number(started) });
  }
  let pid = process.ppid;
  for (let i = 0; i < 12 && procs.has(pid); i++) {
    const x = procs.get(pid);
    if (/^claude(\.exe)?$/i.test(x.name)) {
      const c = { pid, started: x.started };
      mkdirSync(join(dir, 'pids'), { recursive: true });
      writeFileSync(file, JSON.stringify(c));
      return c;
    }
    pid = x.ppid;
  }
  return null;
}

function main(raw) {
  let p;
  try { p = JSON.parse(raw); } catch { return; }
  if (!p || typeof p !== 'object' || typeof p.session_id !== 'string') return;
  const e = { ts: Date.now(), event: p.hook_event_name ?? process.argv[2] ?? 'unknown' };
  for (const k of KEEP) if (p[k] !== undefined && k !== 'hook_event_name') e[k] = p[k];
  if (typeof p.prompt === 'string') e.prompt = p.prompt.slice(0, 300);
  // A session started by an agent's test run of the app (its dev host sets this): his app hides it.
  if (process.env.AGENT_IDE_TEST === '1') e.test = true;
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
  if (process.env.AGENT_IDE_HOOK_NO_PID !== '1') {
    try {
      const c = claudeProcess(dir, p.session_id, e.event === 'SessionStart');
      if (c) { e.claude_pid = c.pid; e.claude_started = c.started; }
    } catch { /* no pid this time; the event still counts */ }
  }
  // One write per line, under the size where appends stay whole on Windows and POSIX.
  appendFileSync(join(dir, 'events.jsonl'), JSON.stringify(e) + '\n');
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { buf += c; });
// If no stdin ever closes, do not hang the session.
const guard = setTimeout(() => process.exit(0), 3000);
guard.unref();
process.stdin.on('end', () => {
  clearTimeout(guard); // the pid lookup may take longer than the guard; the hook is async and has its own 10 s timeout
  try { main(buf); } catch { /* never fail the session */ }
  process.exit(0);
});
