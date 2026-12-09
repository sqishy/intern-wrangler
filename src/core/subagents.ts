// Is a session's subagent (or in-process teammate) still working? Read from its transcript under
// <session>/subagents/agent-*.jsonl: the last conversation line tells. An assistant line that ended its turn (end_turn /
// stop_sequence) means done (a teammate then sits idle waiting for messages); a tool call, a tool result, a message just
// received or a block still streaming means working. A tool result marked `toolEndsTurn` (SubagentHandback: the report went
// to the caller) means done, and so does `"finished":true` in the agent's .meta.json. Pure part: `subagentWorking`; fs part: `countWorkingSubagents`.
import * as fs from 'node:fs';
import * as path from 'node:path';

const CONV = /"type":"(assistant|user)"/;

/**
 * A teammate that approved its lead's shutdown request exits right after; its transcript ends on that tool result and
 * meta.json never gets `finished` (todo rework showed "Subagents working" for 30 min, 2026-12-04).
 */
function approvedShutdown(r: { success?: boolean; request_id?: unknown } | undefined): boolean {
  return !!r && r.success === true && typeof r.request_id === 'string' && r.request_id.startsWith('shutdown-');
}

/** `lines`: the tail of a subagent transcript. null when it holds no conversation line. */
export function subagentWorking(lines: string[]): boolean | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!CONV.test(l.slice(0, 4000))) continue;
    let o: { type?: string; toolEndsTurn?: boolean; message?: { stop_reason?: string | null }; toolUseResult?: { success?: boolean; request_id?: unknown } };
    try { o = JSON.parse(l); } catch { continue; }
    if (o.type === 'assistant') {
      const r = o.message?.stop_reason;
      return !(r === 'end_turn' || r === 'stop_sequence');
    }
    if (o.type === 'user') return !o.toolEndsTurn && !approvedShutdown(o.toolUseResult);
  }
  return null;
}

interface Cached { mtime: number; size: number; working: boolean }
const cache = new Map<string, Cached>();
const TAIL = 256 * 1024;
/** A subagent silent for this long is not counted, whatever its last line says (crashed or abandoned). */
export const SUBAGENT_STALE_MS = 30 * 60_000;

function metaFinished(meta: string): boolean {
  try { return JSON.parse(fs.readFileSync(meta, 'utf8')).finished === true; } catch { return false; }
}

/** How many of a session's subagents are working now. `transcript` is the session's own .jsonl file. */
export function countWorkingSubagents(transcript: string, now = Date.now()): number {
  const dir = path.join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  let n = 0;
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    const file = path.join(dir, name);
    let st: fs.Stats;
    try { st = fs.statSync(file); } catch { continue; }
    if (now - st.mtimeMs > SUBAGENT_STALE_MS) { cache.delete(file); continue; }
    if (metaFinished(file.replace(/\.jsonl$/, '.meta.json'))) { cache.delete(file); continue; }
    const c = cache.get(file);
    if (c && c.mtime === st.mtimeMs && c.size === st.size) { if (c.working) n++; continue; }
    let working = false;
    try {
      const len = Math.min(TAIL, st.size);
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(file, 'r');
      try { fs.readSync(fd, buf, 0, len, st.size - len); } finally { fs.closeSync(fd); }
      const lines = buf.toString('utf8').split('\n');
      if (st.size > len) lines.shift(); // a partial first line
      working = subagentWorking(lines.filter((l) => l.trim())) ?? false;
    } catch { /* unreadable: not counted */ }
    cache.set(file, { mtime: st.mtimeMs, size: st.size, working });
    if (working) n++;
  }
  return n;
}

/** `lines`: the tail of a subagent transcript. True when it is over for good: its report went back (handback) or it approved shutdown. */
export function subagentDone(lines: string[]): boolean {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!CONV.test(l.slice(0, 4000))) continue;
    let o: { type?: string; toolEndsTurn?: boolean; toolUseResult?: { success?: boolean; request_id?: unknown } };
    try { o = JSON.parse(l); } catch { continue; }
    return o.type === 'user' && (!!o.toolEndsTurn || approvedShutdown(o.toolUseResult));
  }
  return false;
}

/**
 * Subagents that may still have work going, for the session host update (his condition 2026-12-09: the idle update must
 * include subagents). Wider than countWorkingSubagents: a subagent between turns that waits on its own background job (a
 * render, a bake) counts too. Any subagent written in the last 30 min that has not finished (meta.json) or handed back.
 */
export function unfinishedSubagents(transcript: string, now = Date.now()): number {
  const dir = path.join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  let n = 0;
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    const file = path.join(dir, name);
    let st: fs.Stats;
    try { st = fs.statSync(file); } catch { continue; }
    if (now - st.mtimeMs > SUBAGENT_STALE_MS || metaFinished(file.replace(/\.jsonl$/, '.meta.json'))) continue;
    try {
      const len = Math.min(TAIL, st.size);
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(file, 'r');
      try { fs.readSync(fd, buf, 0, len, st.size - len); } finally { fs.closeSync(fd); }
      const lines = buf.toString('utf8').split('\n');
      if (st.size > len) lines.shift();
      if (subagentDone(lines.filter((l) => l.trim()))) continue;
    } catch { /* unreadable: counted, to be safe */ }
    n++;
  }
  return n;
}
