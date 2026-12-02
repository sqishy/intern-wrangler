// "Frequently used" folders for the new-session form: the folders he worked in on the most days of the last 30 (his sessions live
// long, so counting sessions undercounts the project he uses most). A folder's day counts when any of these falls on it:
// - a transcript's start (its first line's timestamp), from ~/.claude/projects/<slug>/<session>.jsonl;
// - a transcript's last write (mtime);
// - a UserPromptSubmit or SessionStart with that cwd in ~/.claude/fleet/events.jsonl (the fleet hooks; since 2026-12-02);
// - a prompt he typed in that project, from Claude Code's own ~/.claude/history.jsonl ({display, timestamp, project, sessionId}).
// A hook's cwd follows the session's `cd`s ("Blender/kit"), so those count for the session folder above them, not on their own.
// The folder comes from a transcript line's "cwd" (the slug is lossy: "-" stands for a backslash, ":", "_" and spaces alike). Only 64 KB of
// each file are read (head, and the tail if needed), once: a session's folder and start never change, so they are cached per file.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface FrequentFolder { cwd: string; days: number; last: number }

interface FileInfo { cwd: string | null; interactive: boolean; started: number | null }
const infoCache = new Map<string, FileInfo>(); // transcript file -> its folder, start, and whether it is an interactive session
const CWD = /"cwd":"((?:[^"\\]|\\.)*)"/;
const ENTRY = /"entrypoint":"([^"]*)"/;
const STAMP = /"timestamp":"([^"]+)"/;

/** Local calendar day, e.g. "2026-12-02". */
export function dayOf(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function readSlice(fh: fs.promises.FileHandle, pos: number, len: number): Promise<string> {
  const buf = Buffer.alloc(len);
  const { bytesRead } = await fh.read(buf, 0, len, Math.max(0, pos));
  return buf.toString('utf8', 0, bytesRead);
}

/** The session's folder, start and entrypoint, from the head of the file (then its tail: some first lines are megabytes long). */
async function infoOf(file: string, size: number): Promise<FileInfo> {
  const c = infoCache.get(file);
  if (c) return c;
  let head = '', tail = '';
  try {
    const fh = await fs.promises.open(file, 'r');
    try {
      head = await readSlice(fh, 0, 64 * 1024);
      if ((!CWD.test(head) || !ENTRY.test(head)) && size > 64 * 1024) tail = await readSlice(fh, size - 64 * 1024, 64 * 1024);
    } finally { await fh.close(); }
  } catch { /* unreadable */ }
  const text = head + '\n' + tail;
  const m = CWD.exec(text);
  const e = ENTRY.exec(text);
  const s = STAMP.exec(head); // the start: only from the head
  let cwd: string | null = null;
  try { cwd = m ? (JSON.parse(`"${m[1]}"`) as string) : null; } catch { cwd = null; }
  const t = s ? Date.parse(s[1]) : NaN;
  // "cli" = a session he started in a terminal; "sdk-cli" = print mode / the Agent SDK (scripts, experiments): not his projects.
  const info: FileInfo = { cwd, interactive: e ? e[1] === 'cli' : true, started: Number.isFinite(t) ? t : null };
  if (cwd && e) infoCache.set(file, info); // a file too new to say may say more later
  return info;
}

// Append-only JSONL files read incrementally (the fleet events, Claude Code's prompt history): folder -> times.
interface Tail { read: number; by: Map<string, { cwd: string; ts: number[] }> }
const tails = new Map<string, Tail>();
async function readTimes(file: string, norm: (p: string) => string, pick: (o: Record<string, unknown>) => { cwd: string; ts: number } | null,
  quick: (line: string) => boolean): Promise<Map<string, { cwd: string; ts: number[] }>> {
  const t = tails.get(file) ?? { read: 0, by: new Map() };
  tails.set(file, t);
  let size = 0;
  try { size = (await fs.promises.stat(file)).size; } catch { return t.by; }
  if (size < t.read) { t.read = 0; t.by.clear(); } // rewritten
  if (size === t.read) return t.by;
  const fh = await fs.promises.open(file, 'r');
  let text: string;
  try { text = await readSlice(fh, t.read, size - t.read); } finally { await fh.close(); }
  const end = text.lastIndexOf('\n');
  if (end < 0) return t.by;
  t.read += Buffer.byteLength(text.slice(0, end + 1));
  for (const line of text.slice(0, end).split('\n')) {
    if (!quick(line)) continue;
    try {
      const r = pick(JSON.parse(line) as Record<string, unknown>);
      if (!r) continue;
      const k = norm(r.cwd);
      const e = t.by.get(k) ?? { cwd: r.cwd, ts: [] };
      e.ts.push(r.ts);
      t.by.set(k, e);
    } catch { /* partial */ }
  }
  return t.by;
}

/**
 * `exclude`: folders whose sessions do not count (test folders, the app's own helper folders); the home folder itself is left out too
 * (sessions started there are one-off questions, not a project).
 */
export async function frequentFolders(opts: { projectsDir?: string; eventsFile?: string; historyFile?: string; days?: number; exclude?: string[]; limit?: number; now?: number } = {}): Promise<FrequentFolder[]> {
  const root = opts.projectsDir ?? path.join(os.homedir(), '.claude', 'projects');
  const now = opts.now ?? Date.now();
  const since = now - (opts.days ?? 30) * 86_400_000;
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const excluded = (opts.exclude ?? []).map(norm);
  const home = norm(os.homedir());
  const counts = (k: string, cwd: string) => /^[A-Za-z]:/.test(cwd) && k !== home && !excluded.some((x) => k === x || k.startsWith(x + '/'));
  const by = new Map<string, { cwd: string; days: Set<string>; last: number }>();
  const note = (k: string, cwd: string, t: number) => {
    if (t < since || t > now + 86_400_000) return;
    const e = by.get(k) ?? { cwd: cwd.replace(/[\\/]+$/, ''), days: new Set<string>(), last: 0 };
    e.days.add(dayOf(t));
    e.last = Math.max(e.last, t);
    by.set(k, e);
  };
  let dirs: string[] = [];
  try { dirs = await fs.promises.readdir(root); } catch { dirs = []; }
  for (const d of dirs) {
    let names: string[];
    try { names = await fs.promises.readdir(path.join(root, d)); } catch { continue; }
    for (const n of names) {
      if (!n.endsWith('.jsonl')) continue;
      const file = path.join(root, d, n);
      let st: fs.Stats;
      try { st = await fs.promises.stat(file); } catch { continue; }
      if (st.mtimeMs < since) continue;
      const { cwd, interactive, started } = await infoOf(file, st.size);
      if (!cwd || !interactive) continue;
      const k = norm(cwd);
      if (!counts(k, cwd)) continue; // also not remote / cloud sessions (/home/...)
      note(k, cwd, st.mtimeMs);
      if (started != null) note(k, cwd, started);
    }
  }
  // Hook events: rolled up to the nearest session folder above them (a hook's cwd follows the session's cd); none = skipped.
  const known = [...by.keys()].sort((a, b) => b.length - a.length);
  const rollUp = (k: string) => known.find((x) => k === x || k.startsWith(x + '/'));
  if (opts.eventsFile !== '') {
    const ev = await readTimes(opts.eventsFile ?? path.join(os.homedir(), '.claude', 'fleet', 'events.jsonl'), norm,
      (o) => ((o.event === 'UserPromptSubmit' || o.event === 'SessionStart') && typeof o.cwd === 'string' && typeof o.ts === 'number' && !o.test
        ? { cwd: o.cwd, ts: o.ts } : null),
      (l) => l.includes('"UserPromptSubmit"') || l.includes('"SessionStart"'));
    for (const [k, e] of ev) { const to = rollUp(k); if (to) for (const t of e.ts) note(to, by.get(to)!.cwd, t); }
  }
  // His typed prompts per project (Claude Code's history; the project is the session's folder, not a cd).
  if (opts.historyFile !== '') {
    const hist = await readTimes(opts.historyFile ?? path.join(os.homedir(), '.claude', 'history.jsonl'), norm,
      (o) => (typeof o.project === 'string' && typeof o.timestamp === 'number' ? { cwd: o.project, ts: o.timestamp } : null), () => true);
    for (const [k, e] of hist) if (counts(k, e.cwd)) for (const t of e.ts) note(k, e.cwd, t);
  }
  return [...by.values()].map((e) => ({ cwd: e.cwd, days: e.days.size, last: e.last }))
    .sort((a, b) => b.days - a.days || b.last - a.last).slice(0, opts.limit ?? 10);
}
