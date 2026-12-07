// Reads a repo's TODO.md in the strict format of docs/TODO-FORMAT.md (his choice, 2026-12-02). Pure: text in, areas out.
// Lines that break the format are counted (and kept with their line numbers), so the Queue tab can show when agents drift.

export interface TodoTask {
  title: string;
  doing: string | null; // [doing: <session name>]
  waits: string | null; // [waits: user] / [waits: <someone>]
  parked: boolean; // [parked]
  since: string | null; // [since: YYYY-MM-DD]
  details: string; // the indented lines, two spaces removed
  line: number; // 1-based
}
export interface TodoArea { name: string; tasks: TodoTask[] }
export interface Misfit { line: number; text: string; why: string }
export interface TodoFile { title: string | null; areas: TodoArea[]; misfits: Misfit[] }

const TASK = /^- \[ \] (.*)$/;
const TAG = /\s*\[([a-z]+)(?::\s*([^\]]*))?\]\s*$/i;

/** "Title [doing: X] [parked]" -> title and tags (read from the end); unknown tags are reported. */
export function parseTaskLine(text: string, known: readonly string[] = ['doing', 'waits', 'parked', 'since']): { title: string; tags: Record<string, string | true>; unknown: string[] } {
  const tags: Record<string, string | true> = {};
  const unknown: string[] = [];
  let rest = text.trimEnd();
  for (let m = TAG.exec(rest); m; m = TAG.exec(rest)) {
    const key = m[1].toLowerCase();
    if (known.includes(key)) tags[key] = m[2] !== undefined ? m[2].trim() : true;
    else unknown.push(m[0].trim());
    rest = rest.slice(0, m.index).trimEnd();
  }
  return { title: rest, tags, unknown };
}

export function parseTodo(text: string): TodoFile {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: TodoFile = { title: null, areas: [], misfits: [] };
  let area: TodoArea | null = null;
  let task: TodoTask | null = null;
  let inFence = false;
  const misfit = (i: number, why: string) => out.misfits.push({ line: i + 1, text: lines[i].slice(0, 200), why });
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim()) {
      // A blank line ends a task's details unless the next non-blank line is indented (more details).
      if (task) { let j = i + 1; while (j < lines.length && !lines[j].trim()) j++; if (j >= lines.length || !/^ {2}/.test(lines[j])) task = null; else task.details += '\n\n'; }
      continue;
    }
    if (task && /^ {2}/.test(l)) {
      const d = l.slice(2);
      if (/^\s*```/.test(d)) inFence = !inFence;
      task.details += (task.details && !task.details.endsWith('\n\n') ? '\n' : '') + d;
      continue;
    }
    task = null;
    if (inFence) continue;
    if (/^# /.test(l) && !area && out.title === null) { out.title = l.slice(2).trim(); continue; }
    if (/^## /.test(l)) { area = { name: l.slice(3).trim(), tasks: [] }; out.areas.push(area); continue; }
    if (/^#{3,} /.test(l)) { misfit(i, 'a deeper heading (only ## areas)'); continue; }
    const m = TASK.exec(l);
    if (m) {
      const p = parseTaskLine(m[1]);
      if (!area || area.name === '(no area)') {
        misfit(i, 'a task before the first ## area');
        if (!area) { area = { name: '(no area)', tasks: [] }; out.areas.push(area); }
      }
      if (p.unknown.length) misfit(i, `unknown tag ${p.unknown.join(' ')}`);
      if (!p.title) misfit(i, 'a task without a title');
      task = {
        title: p.title, doing: typeof p.tags.doing === 'string' && p.tags.doing ? p.tags.doing : null,
        waits: typeof p.tags.waits === 'string' && p.tags.waits ? p.tags.waits : null, parked: p.tags.parked !== undefined,
        since: typeof p.tags.since === 'string' ? p.tags.since : null, details: '', line: i + 1,
      };
      area.tasks.push(task);
      continue;
    }
    if (!area) continue; // the intro: free prose, not shown
    if (/^- \[[xX]\]/.test(l)) misfit(i, 'a ticked task (delete finished tasks)');
    else if (/^\s*([-*+]|\d+[.)])\s/.test(l) && !/^ {2}/.test(l)) misfit(i, /^\s/.test(l) ? 'a list line indented but not under a task' : 'a list line that is not a task');
    else if (/^ /.test(l)) misfit(i, 'an indented line not under a task');
    else misfit(i, 'prose at column 0 inside an area');
  }
  return out;
}
