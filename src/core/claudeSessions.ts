// Claude Code's own registry of running sessions: ~/.claude/sessions/<pid>.json (read-only; the <pid>.<hash>.key files beside them
// are secrets and are never read). Each file has sessionId, pid, cwd, status (busy / idle), and `name`: the address other sessions
// use with SendMessage / ListAgents. `nameSource` is "derived" (folder name plus two hex digits, e.g. "envtest-6e") or "user" (set
// by /rename or --name; /rename changes it at once, and the old name stops resolving: checked 2026-12-02).
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface ClaudeSession { sessionId: string; pid: number; name: string; nameSource: string; status: string; updatedAt: number }

export function defaultClaudeSessionsDir(): string { return path.join(os.homedir(), '.claude', 'sessions'); }

export function parseClaudeSession(text: string): ClaudeSession | null {
  try {
    const o = JSON.parse(text) as Record<string, unknown>;
    if (typeof o.sessionId !== 'string' || typeof o.name !== 'string') return null;
    return {
      sessionId: o.sessionId, pid: typeof o.pid === 'number' ? o.pid : 0, name: o.name,
      nameSource: typeof o.nameSource === 'string' ? o.nameSource : '', status: typeof o.status === 'string' ? o.status : '',
      updatedAt: typeof o.updatedAt === 'number' ? o.updatedAt : 0,
    };
  } catch { return null; }
}

const cache = new Map<string, { mtime: number; s: ClaudeSession | null }>();

/** By session id; when several files name one session (a resume is a new process), the newest wins. */
export function readClaudeSessions(dir = defaultClaudeSessionsDir()): Map<string, ClaudeSession> {
  const out = new Map<string, ClaudeSession>();
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue; // never the .key files
    const file = path.join(dir, n);
    let mtime: number;
    try { mtime = fs.statSync(file).mtimeMs; } catch { continue; }
    let c = cache.get(file);
    if (!c || c.mtime !== mtime) {
      let s: ClaudeSession | null = null;
      try { s = parseClaudeSession(fs.readFileSync(file, 'utf8')); } catch { /* being written */ }
      c = { mtime, s };
      cache.set(file, c);
    }
    const s = c.s;
    if (!s) continue;
    const have = out.get(s.sessionId);
    if (!have || s.updatedAt > have.updatedAt) out.set(s.sessionId, s);
  }
  return out;
}
