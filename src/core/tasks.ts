// Sessions' task lists, from Claude Code's own store (read-only): ~/.claude/tasks/<list id>/<n>.json, one file per task, written by the
// TaskCreate / TaskUpdate tools (enabled with CLAUDE_CODE_ENABLE_TODO_TOOLS=1; checked 2026-12-02, Claude Code 2.1.334):
//   {id, subject, description, activeForm, status: pending|in_progress|completed, owner?, blocks: [], blockedBy: []}
// A deleted task's file is removed. The list id is the session id; a session that leads in-process teammates shares a team list,
// "session-<first 8 of its id>" (the teamName in its subagents' .meta.json), where `owner` names the teammate.
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface TaskItem { id: string; subject: string; activeForm: string | null; status: 'pending' | 'in_progress'; owner: string | null; blockedBy: string[] }

const cache = new Map<string, { sig: string; items: TaskItem[] }>();

function readList(dir: string): TaskItem[] {
  let names: string[];
  try { names = fs.readdirSync(dir).filter((n) => /^\d+\.json$/.test(n)); } catch { return []; }
  const stats = names.map((n) => { try { return `${n}:${fs.statSync(path.join(dir, n)).mtimeMs}`; } catch { return n; } });
  const sig = stats.join('|');
  const c = cache.get(dir);
  if (c && c.sig === sig) return c.items;
  const items: TaskItem[] = [];
  for (const n of names) {
    try {
      const o = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')) as Record<string, unknown>;
      const status = o.status;
      if (status !== 'pending' && status !== 'in_progress') continue; // finished ones are not shown
      items.push({
        id: String(o.id ?? n.replace('.json', '')), subject: typeof o.subject === 'string' ? o.subject : '(no title)',
        activeForm: typeof o.activeForm === 'string' ? o.activeForm : null, status,
        owner: typeof o.owner === 'string' && o.owner ? o.owner : null,
        blockedBy: Array.isArray(o.blockedBy) ? o.blockedBy.map(String) : [],
      });
    } catch { /* being written */ }
  }
  // The current step first, then the rest in the order they were made.
  items.sort((a, b) => (a.status === b.status ? Number(a.id) - Number(b.id) : a.status === 'in_progress' ? -1 : 1));
  cache.set(dir, { sig, items });
  return items;
}

/** A session's open tasks: its own list, and its team's list (teammates' tasks carry their owner). */
export function openTasks(tasksDir: string, sessionId: string): TaskItem[] {
  const own = readList(path.join(tasksDir, sessionId));
  const team = readList(path.join(tasksDir, `session-${sessionId.slice(0, 8)}`));
  const all = [...own, ...team];
  return all.sort((a, b) => (a.status === b.status ? 0 : a.status === 'in_progress' ? -1 : 1));
}
