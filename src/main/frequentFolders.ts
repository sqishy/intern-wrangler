// "Frequently used" folders for the new-session form: the folders his sessions ran in over the last 30 days, counted from the
// transcripts (~/.claude/projects/<slug>/<session>.jsonl, by mtime). The folder name is taken from a transcript line's "cwd" (the
// slug is lossy: "-" stands for a backslash, ":", "_" and spaces alike). Only 64 KB of each file are read (head, and the tail if needed), once: a session's folder
// never changes, so the answer is cached per file.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface FrequentFolder { cwd: string; sessions: number; last: number }

interface FileInfo { cwd: string | null; interactive: boolean }
const infoCache = new Map<string, FileInfo>(); // transcript file -> its folder and whether it is an interactive session
const CWD = /"cwd":"((?:[^"\\]|\\.)*)"/;
const ENTRY = /"entrypoint":"([^"]*)"/;

async function readSlice(fh: fs.promises.FileHandle, pos: number, len: number): Promise<string> {
  const buf = Buffer.alloc(len);
  const { bytesRead } = await fh.read(buf, 0, len, Math.max(0, pos));
  return buf.toString('utf8', 0, bytesRead);
}

/** The session's folder and entrypoint, from the head of the file (then its tail: a few first lines can be megabytes long). */
async function infoOf(file: string, size: number): Promise<FileInfo> {
  const c = infoCache.get(file);
  if (c) return c;
  let text = '';
  try {
    const fh = await fs.promises.open(file, 'r');
    try {
      text = await readSlice(fh, 0, 64 * 1024);
      if ((!CWD.test(text) || !ENTRY.test(text)) && size > 64 * 1024) text += '\n' + await readSlice(fh, size - 64 * 1024, 64 * 1024);
    } finally { await fh.close(); }
  } catch { /* unreadable */ }
  const m = CWD.exec(text);
  const e = ENTRY.exec(text);
  let cwd: string | null = null;
  try { cwd = m ? (JSON.parse(`"${m[1]}"`) as string) : null; } catch { cwd = null; }
  // "cli" = a session he started in a terminal; "sdk-cli" = print mode / the Agent SDK (scripts, experiments): not his projects.
  const info: FileInfo = { cwd, interactive: e ? e[1] === 'cli' : true };
  if (cwd && e) infoCache.set(file, info); // a file too new to say may say more later
  return info;
}

/**
 * `exclude`: folders whose sessions do not count (test folders, the app's own helper folders); the home folder itself is left out too
 * (sessions started there are one-off questions, not a project).
 */
export async function frequentFolders(opts: { projectsDir?: string; days?: number; exclude?: string[]; limit?: number } = {}): Promise<FrequentFolder[]> {
  const root = opts.projectsDir ?? path.join(os.homedir(), '.claude', 'projects');
  const since = Date.now() - (opts.days ?? 30) * 86_400_000;
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const excluded = [...(opts.exclude ?? []).map(norm)];
  const home = norm(os.homedir());
  const by = new Map<string, FrequentFolder>();
  let dirs: string[] = [];
  try { dirs = await fs.promises.readdir(root); } catch { return []; }
  for (const d of dirs) {
    let names: string[];
    try { names = await fs.promises.readdir(path.join(root, d)); } catch { continue; }
    for (const n of names) {
      if (!n.endsWith('.jsonl')) continue;
      const file = path.join(root, d, n);
      let st: fs.Stats;
      try { st = await fs.promises.stat(file); } catch { continue; }
      const mtime = st.mtimeMs;
      if (mtime < since) continue;
      const { cwd, interactive } = await infoOf(file, st.size);
      if (!cwd || !interactive || !/^[A-Za-z]:/.test(cwd)) continue; // also not remote / cloud sessions (/home/...)
      const k = norm(cwd);
      if (k === home || excluded.some((x) => k === x || k.startsWith(x + '/'))) continue;
      const e = by.get(k) ?? { cwd: cwd.replace(/[\\/]+$/, ''), sessions: 0, last: 0 };
      e.sessions++;
      e.last = Math.max(e.last, mtime);
      by.set(k, e);
    }
  }
  return [...by.values()].sort((a, b) => b.sessions - a.sessions || b.last - a.last).slice(0, opts.limit ?? 10);
}
