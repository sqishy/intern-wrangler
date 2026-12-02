// Who waits on whom, followed to the root of each line; and the shared resources with holder and line. Pure.
// Same rules as the approved mock-up: a line is Blocked when its root waits on the user, has stalled, has ended / finished
// while others wait on it, or the line loops.
import type { LockFile, WaitFile } from '../fleet/store';

export interface QSession { id: string; name: string; aliases: string[]; status: string } // status from the watcher
export type Verdict = 'moving' | 'you' | 'stalled' | 'gone' | 'deadlock';

export interface ChainStep { kind: 'session'; id: string; name: string; status: string; edge: string | null }
export interface JobStep { kind: 'job'; what: string; edge: string }
export interface UnknownStep { kind: 'unknown'; name: string; edge: string }
export type Step = ChainStep | JobStep | UnknownStep;
export interface Chain { from: string; steps: Step[]; verdict: Verdict; root: string | null; since: number }

export interface ResourceView {
  key: string;
  holder: QSession | null;
  holderId: string | null;
  since: number;
  doing: string;
  queue: { pos: number; id: string; name: string; wants: string; since: number }[];
  stuck: boolean; // someone waits and the holder will not move by itself
}

/** Find the session a wait_for names: session id, id prefix, or a name / title (case-insensitive). */
export function resolveAgent(sessions: QSession[], ref: string): QSession | null {
  const r = ref.trim().toLowerCase();
  return sessions.find((s) => s.id === ref)
    ?? sessions.find((s) => r.length >= 6 && s.id.startsWith(r))
    ?? sessions.find((s) => s.name.toLowerCase() === r || s.aliases.some((a) => a.toLowerCase() === r))
    ?? null;
}

const STOPPED = new Set(['you', 'stalled', 'ended', 'finished', 'exited']);
function verdictOf(status: string): Verdict {
  if (status === 'you') return 'you';
  if (status === 'stalled') return 'stalled';
  if (status === 'ended' || status === 'exited' || status === 'finished') return 'gone';
  return 'moving';
}

export function buildQueue(sessions: QSession[], waits: WaitFile[], locks: LockFile[]): { chains: Chain[]; resources: ResourceView[]; blocked: Set<string> } {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const waitOf = new Map(waits.map((w) => [w.session_id, w]));
  const lockOf = new Map(locks.map((l) => [l.resource, l]));

  const chainFor = (start: WaitFile): Chain => {
    const steps: Step[] = [];
    const seen = new Set<string>();
    let cur = byId.get(start.session_id) ?? null;
    let edge: string | null = null;
    if (!cur) return { from: start.session_id, steps: [], verdict: 'moving', root: null, since: start.since };
    for (;;) {
      if (seen.has(cur.id)) return { from: start.session_id, steps, verdict: 'deadlock', root: cur.id, since: start.since };
      seen.add(cur.id);
      steps.push({ kind: 'session', id: cur.id, name: cur.name, status: cur.status, edge });
      const w = waitOf.get(cur.id);
      // A session that is working is not stuck on its wait (it may keep working while it waits).
      if (!w || cur.status === 'working') return { from: start.session_id, steps, verdict: cur === byId.get(start.session_id) ? 'moving' : verdictOf(cur.status), root: cur.id, since: start.since };
      if (w.on.type === 'job') {
        steps.push({ kind: 'job', what: w.on.what, edge: 'waits for its own' });
        return { from: start.session_id, steps, verdict: 'moving', root: cur.id, since: start.since };
      }
      if (w.on.type === 'resource') {
        const l = lockOf.get(w.on.id);
        if (!l || !l.holder) return { from: start.session_id, steps, verdict: 'moving', root: cur.id, since: start.since };
        const h = byId.get(l.holder);
        edge = `waits for ${w.on.id}, held by`;
        if (!h) { steps.push({ kind: 'unknown', name: l.holder.slice(0, 8), edge }); return { from: start.session_id, steps, verdict: 'gone', root: null, since: start.since }; }
        cur = h;
        continue;
      }
      const target = resolveAgent(sessions, w.on.id);
      edge = `waits for ${w.on.why} from`;
      if (!target) { steps.push({ kind: 'unknown', name: w.on.id, edge }); return { from: start.session_id, steps, verdict: 'moving', root: null, since: start.since }; }
      cur = target;
    }
  };

  const chains = waits.filter((w) => byId.has(w.session_id)).map(chainFor)
    .sort((a, b) => Number(b.verdict !== 'moving') - Number(a.verdict !== 'moving') || a.since - b.since);
  const blocked = new Set(chains.filter((c) => c.verdict !== 'moving').map((c) => c.from));

  const resources: ResourceView[] = locks.map((l) => {
    const holder = l.holder ? byId.get(l.holder) ?? null : null;
    const queue = l.queue.map((q, i) => ({ pos: i + 1, id: q.session_id, name: byId.get(q.session_id)?.name ?? q.session_id.slice(0, 8), wants: q.wants, since: q.since }));
    const holderStopped = !!l.holder && (!holder || STOPPED.has(holder.status) || blocked.has(holder.id));
    return { key: l.resource, holder, holderId: l.holder, since: l.since, doing: l.doing, queue, stuck: holderStopped && queue.length > 0 };
  }).sort((a, b) => Number(b.stuck) - Number(a.stuck) || a.key.localeCompare(b.key));

  return { chains, resources, blocked };
}
