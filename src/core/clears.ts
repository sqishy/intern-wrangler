// /clear ends a session and starts a new one (new id, new transcript) in the same claude process. The hooks show it as
// SessionEnd (reason "clear") for the old id, then SessionStart (source "clear") for the new one, from the same process.
// A hosted tab and its fleet MCP server keep the id they were started with, so both follow this chain to the session that
// runs in them now (the old id showed as running and the new one as a read-only row, 2026-12-04). Pure (the renderer uses it
// too); the file the links are kept in: clearsFile.ts.
export interface ClearEvent { ts: number; event: string; session_id: string; reason?: string; source?: string; claude_pid?: number; claude_started?: number; agent_id?: string }

/** The SessionStart must follow the SessionEnd within this long. */
const LINK_MS = 15_000;

export class ClearChain {
  readonly next = new Map<string, string>();
  private ended = new Map<string, { id: string; ts: number }>(); // by process

  /** Feed hook events in order. True when it added a link. */
  feed(e: ClearEvent): boolean {
    if (e.agent_id || typeof e.claude_pid !== 'number') return false;
    const proc = `${e.claude_pid}:${e.claude_started ?? ''}`;
    if (e.event === 'SessionEnd') {
      if (e.reason === 'clear') this.ended.set(proc, { id: e.session_id, ts: e.ts });
      else this.ended.delete(proc);
      return false;
    }
    if (e.event !== 'SessionStart' || e.source !== 'clear') return false;
    const end = this.ended.get(proc);
    this.ended.delete(proc);
    if (!end || end.id === e.session_id || e.ts - end.ts > LINK_MS || e.ts < end.ts) return false;
    if (this.next.get(end.id) === e.session_id) return false;
    this.next.set(end.id, e.session_id);
    return true;
  }

  current(id: string): string { return currentSession(this.next, id); }
}

/** Follow old -> new links to the session that runs now. */
export function currentSession(next: ReadonlyMap<string, string> | Record<string, string>, id: string): string {
  const get = (k: string) => (next instanceof Map ? next.get(k) : (next as Record<string, string>)[k]);
  const seen = new Set<string>();
  let cur = id;
  for (let n = get(cur); n && !seen.has(n); n = get(cur)) { seen.add(cur); cur = n; }
  return cur;
}
