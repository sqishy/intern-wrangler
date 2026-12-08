// The builder limit: how many builds (a Minecraft build in Blender, or placing buildings in the world) may run at once across the
// fleet, with a fair line for the rest. State in ~/.claude/fleet/builders/state.json, changed only under the "builders" mutex.
// His rules (2026-12-06):
//  - the limit can be changed at any time; lowering it stops nothing, new builds just wait until fewer than the limit are running;
//  - a slot is freed when the build finishes (build_done, with its HTML review page), not when he has reviewed it;
//  - the review backlog (a number, or off) stops new builds from starting while that many finished builds wait on his review;
//  - the line: priority jobs first (in the order they were given priority); then a session with no build running goes ahead of
//    sessions that have one; among equals the session whose latest start is the oldest goes (so they take turns: A queues four,
//    B one: A B A A A), each session's jobs in the order it queued them.
// His rule (2026-12-08): an optional per-session cap (session_limit, null = off) on how many of the slots one session may hold at
// once; a job whose session is at its cap waits (priority too) and the slot goes to the next job that may start.
// Node fs only, no Electron. Formats: docs/NOTES.md ("Builder limit").
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createTicket, readJson, withMutex, writeJson, type TicketFile } from './store';

export const DEFAULT_LIMIT = 4;
export const DEFAULT_REVIEW_LIMIT = 8;

export interface BuildJob {
  id: string;
  session_id: string; // the session that asked (its turn in the line)
  what: string;
  state: 'queued' | 'running' | 'review';
  priority: boolean;
  reason?: string; // why it has priority
  pri_order?: number; // priority jobs start in this order
  queued: number; // ms epoch
  started?: number;
  finished?: number;
  page?: string; // the HTML review page
  ticket_id?: string; // the review ticket in his list; the job leaves the backlog when it is closed
}

export interface BuildersFile {
  limit: number;
  /** Finished builds waiting on his review that pause new starts; null = off. */
  review_limit: number | null;
  /** The most builds one session may run at once; null = off (only the fleet limit counts). */
  session_limit: number | null;
  /** Counts grants; last_grant[session] is the count at that session's latest grant (turn order). */
  seq: number;
  pri_seq?: number;
  last_grant: Record<string, number>;
  jobs: BuildJob[];
}

const file = (dir: string) => path.join(dir, 'builders', 'state.json');
const fresh = (): BuildersFile => ({ limit: DEFAULT_LIMIT, review_limit: DEFAULT_REVIEW_LIMIT, session_limit: null, seq: 0, last_grant: {}, jobs: [] });

export function readBuilders(dir: string): BuildersFile {
  const f = readJson<Partial<BuildersFile>>(file(dir));
  return { ...fresh(), ...(f ?? {}), jobs: Array.isArray(f?.jobs) ? f!.jobs : [], last_grant: f?.last_grant ?? {} };
}

// ---------- the line (pure) ----------

/** The queued job that gets the next free slot, by the rules above. Null when the line is empty. */
export function pickNext(s: BuildersFile, ignoreSessionCap = false): BuildJob | null {
  const capped = ignoreSessionCap ? new Set<string>() : atSessionCap(s);
  const queued = s.jobs.filter((j) => j.state === 'queued' && !capped.has(j.session_id)).sort((a, b) => a.queued - b.queued);
  if (!queued.length) return null;
  const pri = queued.filter((j) => j.priority).sort((a, b) => (a.pri_order ?? 0) - (b.pri_order ?? 0))[0];
  if (pri) return pri;
  const running = new Set(s.jobs.filter((j) => j.state === 'running').map((j) => j.session_id));
  // A session with nothing running goes before one with a build running; then the session whose latest start is the oldest
  // (never started = first). `queued` is by time, so ties go to the earlier job, and a session's own jobs keep their order.
  const rank = (j: BuildJob) => (running.has(j.session_id) ? 1e12 : 0) + (s.last_grant[j.session_id] ?? 0);
  let best = queued[0];
  for (const j of queued) if (rank(j) < rank(best)) best = j;
  return best;
}

function grant(s: BuildersFile, j: BuildJob, now: number): void {
  j.state = 'running';
  j.started = now;
  s.last_grant[j.session_id] = ++s.seq;
}

/** Sessions that already run as many builds as the per-session cap allows. */
export function atSessionCap(s: BuildersFile): Set<string> {
  const out = new Set<string>();
  if (s.session_limit === null || s.session_limit === undefined) return out;
  const n = new Map<string, number>();
  for (const j of s.jobs) if (j.state === 'running') n.set(j.session_id, (n.get(j.session_id) ?? 0) + 1);
  for (const [k, v] of n) if (v >= s.session_limit) out.add(k);
  return out;
}

/** The queued jobs in the order they will start, if nothing else changes. Jobs held back only by their session's cap come
 *  last (the simulation never frees a slot, so it lets them through once nobody else can go). */
export function lineOrder(state: BuildersFile): BuildJob[] {
  const s: BuildersFile = JSON.parse(JSON.stringify(state));
  const out: BuildJob[] = [];
  for (let j = pickNext(s) ?? pickNext(s, true); j; j = pickNext(s) ?? pickNext(s, true)) { grant(s, j, 0); out.push(state.jobs.find((x) => x.id === j!.id)!); }
  return out;
}

export const runningCount = (s: BuildersFile) => s.jobs.filter((j) => j.state === 'running').length;
export const reviewCount = (s: BuildersFile) => s.jobs.filter((j) => j.state === 'review').length;
/** Why no build starts now, or null when one may. */
export function pausedBy(s: BuildersFile): 'limit' | 'reviews' | null {
  if (runningCount(s) >= s.limit) return 'limit';
  if (s.review_limit !== null && reviewCount(s) >= s.review_limit) return 'reviews';
  return null;
}

/** Drop reviewed builds (their ticket is closed or gone), then start queued jobs while there is room. Returns true if anything changed. */
function settle(dir: string, s: BuildersFile): boolean {
  let changed = false;
  const before = s.jobs.length;
  s.jobs = s.jobs.filter((j) => j.state !== 'review' || (!!j.ticket_id && readJson<TicketFile>(path.join(dir, 'tickets', `${j.ticket_id}.json`))?.status === 'open'));
  if (s.jobs.length !== before) changed = true;
  while (!pausedBy(s)) {
    const j = pickNext(s);
    if (!j) break;
    grant(s, j, Date.now());
    changed = true;
  }
  // Forget turn marks of sessions with no job left, so the file does not grow for ever.
  const live = new Set(s.jobs.map((j) => j.session_id));
  for (const k of Object.keys(s.last_grant)) if (!live.has(k)) { delete s.last_grant[k]; changed = true; }
  return changed;
}

function change<T>(dir: string, fn: (s: BuildersFile) => T): T {
  return withMutex(dir, 'builders', () => {
    fs.mkdirSync(path.join(dir, 'builders'), { recursive: true });
    const s = readBuilders(dir);
    const before = JSON.stringify(s);
    const out = fn(s);
    settle(dir, s);
    if (JSON.stringify(s) !== before) writeJson(file(dir), s);
    return out;
  });
}

// ---------- changes ----------

export interface RequestResult { job: BuildJob; granted: boolean; position: number; running: number; limit: number; paused: 'limit' | 'reviews' | null; reviews: number; review_limit: number | null;
  /** This session's running builds, and the per-session cap (null = off). */
  session_running: number; session_limit: number | null }

/** Ask for a builder slot: started at once when there is room and nobody is ahead, else put in line. */
export function requestBuild(dir: string, sessionId: string, what: string, priority = false, reason = ''): RequestResult {
  const id = `b-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
  let s!: BuildersFile;
  change(dir, (st) => {
    st.jobs.push({ id, session_id: sessionId, what, state: 'queued', priority, ...(priority ? { pri_order: (st.pri_seq = (st.pri_seq ?? 0) + 1) } : {}), ...(priority && reason ? { reason } : {}), queued: Date.now() });
    s = st;
  });
  const job = s.jobs.find((j) => j.id === id)!;
  return {
    job, granted: job.state === 'running', position: lineOrder(s).findIndex((j) => j.id === id) + 1,
    running: runningCount(s), limit: s.limit, paused: pausedBy(s), reviews: reviewCount(s), review_limit: s.review_limit,
    session_running: s.jobs.filter((j) => j.state === 'running' && j.session_id === sessionId).length, session_limit: s.session_limit,
  };
}

/** A review page must be an HTML file that exists, or a web address. */
export function pageProblem(page: string): string | null {
  if (/^https?:\/\//i.test(page)) return null;
  if (!/\.html?$/i.test(page)) return 'the review page must be an HTML file (.html), with the pictures and the questions on it';
  if (!path.isAbsolute(page)) return 'give the full path of the review page (C:/...)';
  if (!fs.existsSync(page)) return `no such file: ${page}`;
  return null;
}

export type DoneResult = { ok: true; ticket: string | null; started: string[] } | { ok: false; why: string };

/**
 * The build is finished: its slot is freed. With a review page, a review ticket goes into his list and the build counts toward the
 * review backlog until that ticket is closed. `noReview`: nothing for him to look at (say why in `what` when asking).
 */
export function finishBuild(dir: string, jobId: string, o: { page?: string; title?: string; question?: string; noReview?: boolean }): DoneResult {
  if (!o.noReview) {
    if (!o.page) return { ok: false, why: 'build_done needs the path of the HTML review page (or no_review when there is nothing for him to look at)' };
    const p = pageProblem(o.page);
    if (p) return { ok: false, why: p };
  }
  return change(dir, (s): DoneResult => {
    const j = s.jobs.find((x) => x.id === jobId);
    if (!j) return { ok: false, why: `no build job ${jobId}` };
    if (j.state !== 'running') return { ok: false, why: j.state === 'queued' ? `${jobId} is still in line: it has not started` : `${jobId} is already finished` };
    const before = new Set(s.jobs.filter((x) => x.state === 'running').map((x) => x.id));
    let ticket: string | null = null;
    if (o.noReview) s.jobs = s.jobs.filter((x) => x !== j);
    else {
      const page = o.page!.replace(/\\/g, '/');
      const t = createTicket(dir, {
        session_id: j.session_id, kind: 'review', title: o.title || `Review: ${j.what}`.slice(0, 80),
        question: `${o.question || `The build "${j.what}" is finished and ready for your review.`}\n\nReview page: ${page}`, options: [],
      });
      ticket = t.id;
      Object.assign(j, { state: 'review', finished: Date.now(), page, ticket_id: t.id });
    }
    settle(dir, s);
    return { ok: true, ticket, started: s.jobs.filter((x) => x.state === 'running' && !before.has(x.id)).map((x) => x.id) };
  });
}

/** Take a job out, whatever its state: leave the line, give up a slot (abandoned build), or drop a review from the backlog. */
export function cancelBuild(dir: string, jobId: string): BuildJob | null {
  return change(dir, (s) => {
    const j = s.jobs.find((x) => x.id === jobId) ?? null;
    if (j) s.jobs = s.jobs.filter((x) => x !== j);
    return j;
  });
}

/** Put a queued job at the front of the line. */
export function bumpBuild(dir: string, jobId: string, reason = ''): boolean {
  return change(dir, (s) => {
    const j = s.jobs.find((x) => x.id === jobId && x.state === 'queued');
    if (!j) return false;
    if (!j.priority) { j.priority = true; j.pri_order = s.pri_seq = (s.pri_seq ?? 0) + 1; }
    if (reason) j.reason = reason;
    return true;
  });
}

/** Change the limit, the review backlog and / or the per-session cap (null = off). Running builds are never stopped. */
export function setLimits(dir: string, o: { limit?: number; review_limit?: number | null; session_limit?: number | null }): BuildersFile {
  let out!: BuildersFile;
  change(dir, (s) => {
    if (o.limit !== undefined) s.limit = Math.max(0, Math.min(64, Math.floor(o.limit)));
    if (o.review_limit !== undefined) s.review_limit = o.review_limit === null ? null : Math.max(1, Math.min(999, Math.floor(o.review_limit)));
    if (o.session_limit !== undefined) s.session_limit = o.session_limit === null ? null : Math.max(1, Math.min(64, Math.floor(o.session_limit)));
    out = s;
  });
  return out;
}

/** A session has ended: its jobs leave the line, its slots are freed and its reviews leave the backlog. */
export function releaseBuilds(dir: string, sessionId: string): BuildJob[] {
  if (!readBuilders(dir).jobs.some((j) => j.session_id === sessionId)) return [];
  return change(dir, (s) => {
    const gone = s.jobs.filter((j) => j.session_id === sessionId);
    s.jobs = s.jobs.filter((j) => j.session_id !== sessionId);
    return gone;
  });
}

/** Bring the state up to date (reviewed builds leave, waiting jobs start when there is room). `fleet await-build` calls it as it polls. */
export function tickBuilders(dir: string): BuildersFile {
  let out!: BuildersFile;
  change(dir, (s) => { out = s; });
  return out;
}
