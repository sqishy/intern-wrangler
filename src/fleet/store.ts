// The shared fleet state in ~/.claude/fleet/: tickets/, locks/, waits/ as plain JSON files, one per item.
// Written by the MCP server (one per session) and the app; read by the app and `fleet await`. Node fs only, no Electron.
// Formats: docs/NOTES.md ("Fleet files"). Every change to locks/ runs under a short file mutex, because several sessions'
// servers can change the same lock at once.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';

export function fleetDir(): string {
  return process.env.AGENT_IDE_FLEET_DIR || path.join(os.homedir(), '.claude', 'fleet');
}

export type TicketKind = 'decision' | 'review' | 'permission' | 'unlabelled';
export interface TicketFile {
  id: string;
  session_id: string;
  kind: TicketKind;
  title: string;
  question: string;
  options: string[];
  created: number; // ms epoch
  status: 'open' | 'closed';
  closed_by?: 'agent' | 'user';
  closed_at?: number;
  /** For a ticket the app derived from the transcript (not made by `ask`): its key, so the user's Close sticks. */
  derived_key?: string;
}

export interface LockFile {
  resource: string;
  holder: string | null; // session id
  since: number; // when the holder got it
  doing: string;
  queue: { session_id: string; since: number; wants: string }[];
}

export type WaitOn =
  | { type: 'agent'; id: string; why: string }
  | { type: 'resource'; id: string; wants?: string }
  | { type: 'job'; what: string };
export interface WaitFile { session_id: string; since: number; on: WaitOn }

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function sub(dir: string, name: 'tickets' | 'locks' | 'waits'): string {
  const d = path.join(dir, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** Write JSON so readers never see half a file (temp file + rename, retried while Windows has the target open). */
export function writeJson(file: string, data: unknown): void {
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      if (i >= 20) { try { fs.unlinkSync(tmp); } catch { /* */ } throw e; }
      sleepSync(15);
    }
  }
}

export function readJson<T>(file: string): T | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return null; }
}

function readAll<T>(dir: string): T[] {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter((n) => n.endsWith('.json')).map((n) => readJson<T>(path.join(dir, n))).filter((x): x is T => x !== null);
}

/** Resource names become file names: lower case, letters, digits, dot, dash, underscore. */
export function resourceKey(name: string): string {
  const k = name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return k || 'resource';
}

/** Run fn while holding <locks>/.<key>.mutex (exclusive create). A mutex older than 10 s is taken as left over from a crash. */
export function withMutex<T>(dir: string, key: string, fn: () => T): T {
  const m = path.join(sub(dir, 'locks'), `.${key}.mutex`);
  for (let i = 0; ; i++) {
    try {
      fs.closeSync(fs.openSync(m, 'wx'));
      break;
    } catch {
      try { if (Date.now() - fs.statSync(m).mtimeMs > 10_000) fs.unlinkSync(m); } catch { /* gone */ }
      if (i > 400) throw new Error(`fleet: could not get the mutex for ${key}`);
      sleepSync(10);
    }
  }
  try { return fn(); } finally { try { fs.unlinkSync(m); } catch { /* */ } }
}

// ---------- tickets ----------

export function newTicketId(): string { return `t-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`; }

export function createTicket(dir: string, t: Omit<TicketFile, 'id' | 'created' | 'status'>): TicketFile {
  const ticket: TicketFile = { ...t, id: newTicketId(), created: Date.now(), status: 'open' };
  writeJson(path.join(sub(dir, 'tickets'), `${ticket.id}.json`), ticket);
  return ticket;
}

export function listTickets(dir: string): TicketFile[] { return readAll<TicketFile>(path.join(dir, 'tickets')); }

/** Close the session's open tickets (or just one by id). Returns the ids closed. */
export function closeTickets(dir: string, sessionId: string, by: 'agent' | 'user', id?: string): string[] {
  const closed: string[] = [];
  for (const t of listTickets(dir)) {
    if (t.status !== 'open' || t.session_id !== sessionId || (id && t.id !== id)) continue;
    writeJson(path.join(sub(dir, 'tickets'), `${t.id}.json`), { ...t, status: 'closed', closed_by: by, closed_at: Date.now() });
    closed.push(t.id);
  }
  return closed;
}

/** The user closed a ticket the app derived from a transcript: remember it as a closed ticket file. */
export function closeDerived(dir: string, sessionId: string, key: string, title: string): void {
  const id = `d-${resourceKey(key)}`;
  const now = Date.now();
  writeJson(path.join(sub(dir, 'tickets'), `${id}.json`), {
    id, session_id: sessionId, kind: 'unlabelled', title, question: title, options: [], created: now,
    status: 'closed', closed_by: 'user', closed_at: now, derived_key: key,
  } satisfies TicketFile);
}

/** Delete closed tickets older than maxAgeMs (housekeeping; the app calls it now and then). */
export function pruneTickets(dir: string, maxAgeMs: number): void {
  const d = path.join(dir, 'tickets');
  for (const t of listTickets(dir)) {
    if (t.status === 'closed' && Date.now() - (t.closed_at ?? t.created) > maxAgeMs) {
      try { fs.unlinkSync(path.join(d, `${t.id}.json`)); } catch { /* */ }
    }
  }
}

// ---------- locks ----------

export function readLock(dir: string, resource: string): LockFile | null {
  return readJson<LockFile>(path.join(dir, 'locks', `${resourceKey(resource)}.json`));
}
export function listLocks(dir: string): LockFile[] { return readAll<LockFile>(path.join(dir, 'locks')); }

export type LockResult =
  | { granted: true; resource: string; since: number }
  | { granted: false; resource: string; position: number; holder: string; holderDoing: string };

/** Take the resource, or join its line. Never blocks. Asking again is safe (same answer). */
export function lock(dir: string, resource: string, sessionId: string, doing: string): LockResult {
  const key = resourceKey(resource);
  const file = path.join(sub(dir, 'locks'), `${key}.json`);
  return withMutex(dir, key, () => {
    const now = Date.now();
    const l: LockFile = readJson<LockFile>(file) ?? { resource: key, holder: null, since: now, doing: '', queue: [] };
    if (l.holder === sessionId) return { granted: true, resource: key, since: l.since };
    if (!l.holder) {
      l.holder = sessionId; l.since = now; l.doing = doing;
      l.queue = l.queue.filter((q) => q.session_id !== sessionId);
      writeJson(file, l);
      clearWait(dir, sessionId, { type: 'resource', id: key });
      return { granted: true, resource: key, since: now };
    }
    let pos = l.queue.findIndex((q) => q.session_id === sessionId);
    if (pos < 0) { l.queue.push({ session_id: sessionId, since: now, wants: doing }); pos = l.queue.length - 1; writeJson(file, l); }
    setWait(dir, sessionId, { type: 'resource', id: key, wants: doing });
    return { granted: false, resource: key, position: pos + 1, holder: l.holder, holderDoing: l.doing };
  });
}

/**
 * Let go of the resource (or leave its line). The next in line becomes the holder at once, so the waiting session's
 * `fleet await` exits. `force` lets the user (or the app) free a resource a stuck session holds.
 */
export function unlock(dir: string, resource: string, sessionId: string, force = false): { released: boolean; next: string | null } {
  const key = resourceKey(resource);
  const file = path.join(sub(dir, 'locks'), `${key}.json`);
  return withMutex(dir, key, () => {
    const l = readJson<LockFile>(file);
    if (!l) return { released: false, next: null };
    const inLine = l.queue.findIndex((q) => q.session_id === sessionId);
    if (l.holder !== sessionId && !force) {
      if (inLine >= 0) { l.queue.splice(inLine, 1); writeJson(file, l); clearWait(dir, sessionId, { type: 'resource', id: key }); }
      return { released: inLine >= 0, next: null };
    }
    const next = l.queue.shift() ?? null;
    l.holder = next?.session_id ?? null;
    l.since = Date.now();
    l.doing = next?.wants ?? '';
    writeJson(file, l);
    if (next) clearWait(dir, next.session_id, { type: 'resource', id: key });
    return { released: true, next: l.holder };
  });
}

/**
 * A session has ended: give up every resource it holds (each goes to the next in line), take it out of every line, and drop
 * its wait. Returns what changed, for the log.
 */
export function releaseSession(dir: string, sessionId: string): { resource: string; held: boolean; next: string | null }[] {
  const out: { resource: string; held: boolean; next: string | null }[] = [];
  for (const l of listLocks(dir)) {
    const held = l.holder === sessionId;
    if (!held && !l.queue.some((q) => q.session_id === sessionId)) continue;
    const r = unlock(dir, l.resource, sessionId);
    if (r.released) out.push({ resource: l.resource, held, next: r.next });
  }
  clearWait(dir, sessionId);
  return out;
}

// ---------- the roster (written by the app, read by the `who` tool) ----------

/** address: the name to use with SendMessage (Claude Code's registry), null when unknown. */
export interface RosterEntry { id: string; address: string | null; title: string; folder: string | null; state: string; hosted: boolean; last_activity: number; tags?: string[] }
export interface Roster { written: number; sessions: RosterEntry[] }

export function writeRoster(dir: string, sessions: RosterEntry[]): void {
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, 'sessions.json'), { written: Date.now(), sessions } satisfies Roster);
}
export function readRoster(dir: string): Roster | null { return readJson<Roster>(path.join(dir, 'sessions.json')); }

// ---------- names (set by the user in the app; shown everywhere the app names a session) ----------

/**
 * names/<session id>.json. `claude`: whether Claude Code's own title (/rename) has been brought in step yet; it is done for hosted
 * sessions when they are idle with an empty input box. `claude_before`: Claude Code's custom title when the name was set, so a later
 * /rename typed in the session itself (a different title) can be told apart and win.
 */
export interface NameFile { session_id: string; name: string; set_at: number; claude: 'pending' | 'synced'; claude_before: string | null }

const NAME_MAX = 80;
/** One line, trimmed, at most 80 characters; '' means "no name". */
export function cleanName(name: string): string { return name.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX); }

export function setName(dir: string, sessionId: string, name: string, claudeBefore: string | null): NameFile | null {
  const file = path.join(dir, 'names', `${sessionId}.json`);
  const n = cleanName(name);
  if (!n) { try { fs.unlinkSync(file); } catch { /* none */ } return null; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const f: NameFile = { session_id: sessionId, name: n, set_at: Date.now(), claude: 'pending', claude_before: claudeBefore };
  writeJson(file, f);
  return f;
}
export function markNameSynced(dir: string, sessionId: string, name: string): void {
  const file = path.join(dir, 'names', `${sessionId}.json`);
  const f = readJson<NameFile>(file);
  if (f && f.name === name && f.claude !== 'synced') writeJson(file, { ...f, claude: 'synced' } satisfies NameFile);
}
export function clearName(dir: string, sessionId: string): void { try { fs.unlinkSync(path.join(dir, 'names', `${sessionId}.json`)); } catch { /* none */ } }
export function listNames(dir: string): NameFile[] { return readAll<NameFile>(path.join(dir, 'names')); }

// ---------- tags (his groups of sessions, e.g. "minecraft builder"; set in the app) ----------

export interface TagFile { session_id: string; tags: string[]; set_at: number }

/** Trimmed, one line, at most 32 characters each and 12 in all; duplicates (ignoring case) dropped. */
export function cleanTags(tags: string[]): string[] {
  const out: string[] = [];
  for (const t of tags) {
    const c = t.replace(/\s+/g, ' ').trim().slice(0, 32);
    if (c && !out.some((o) => o.toLowerCase() === c.toLowerCase())) out.push(c);
  }
  return out.slice(0, 12);
}
export function setTags(dir: string, sessionId: string, tags: string[]): string[] {
  const file = path.join(dir, 'tags', `${sessionId}.json`);
  const t = cleanTags(tags);
  if (!t.length) { try { fs.unlinkSync(file); } catch { /* none */ } return t; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJson(file, { session_id: sessionId, tags: t, set_at: Date.now() } satisfies TagFile);
  return t;
}
export function listTags(dir: string): TagFile[] { return readAll<TagFile>(path.join(dir, 'tags')); }
/** Does a session carry this tag (case ignored)? */
export function hasTag(tags: string[] | undefined, tag: string): boolean { return !!tags?.some((t) => t.toLowerCase() === tag.trim().toLowerCase()); }

// ---------- the Status order (his, by drag and drop; the tab strip follows it) ----------

/** order.json: session ids top to bottom. New sessions go on top; ended ones keep their slot. */
export interface OrderFile { order: string[]; written: number }
export function readOrder(dir: string, file = 'order.json'): string[] | null { return readJson<OrderFile>(path.join(dir, file))?.order ?? null; }
export function writeOrder(dir: string, order: string[], file = 'order.json'): void {
  fs.mkdirSync(dir, { recursive: true });
  const seen = new Set<string>();
  const clean = order.filter((id) => typeof id === 'string' && !seen.has(id) && (seen.add(id), true)).slice(0, 3000);
  writeJson(path.join(dir, file), { order: clean, written: Date.now() } satisfies OrderFile);
}

// ---------- ignored messages (flags he has dealt with, in the Messages tab) ----------

const msgKeyFile = (dir: string, key: string) => path.join(dir, 'ignored', `${key.replace(/[^\w.-]/g, '_')}.json`);
export function setIgnored(dir: string, key: string, on: boolean): void {
  const file = msgKeyFile(dir, key);
  if (!on) { try { fs.unlinkSync(file); } catch { /* none */ } return; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJson(file, { key, at: Date.now() });
}
export function listIgnored(dir: string): string[] { return readAll<{ key: string }>(path.join(dir, 'ignored')).map((x) => x.key); }

// ---------- waits ----------

export function setWait(dir: string, sessionId: string, on: WaitOn): void {
  writeJson(path.join(sub(dir, 'waits'), `${sessionId}.json`), { session_id: sessionId, since: Date.now(), on } satisfies WaitFile);
}

/** Remove the session's wait; with `only`, only if it is that wait (a lock handed over clears a resource wait, not another). */
export function clearWait(dir: string, sessionId: string, only?: { type: 'resource'; id: string }): boolean {
  const f = path.join(dir, 'waits', `${sessionId}.json`);
  if (only) {
    const w = readJson<WaitFile>(f);
    if (!w || w.on.type !== only.type || (w.on as { id: string }).id !== only.id) return false;
  }
  try { fs.unlinkSync(f); return true; } catch { return false; }
}

export function listWaits(dir: string): WaitFile[] { return readAll<WaitFile>(path.join(dir, 'waits')); }

// ---------- status reports (the Reports tab) ----------
// reports/<round id>/round.json: who was asked and the compile state (written by the app only);
// reports/<round id>/<session id>.json: one session's reply (written by its `report` tool); reports/<round id>/report.md: the compiled page.

export interface ReportLink { label: string; target: string }
export interface ReportReply { session_id: string; at: number; text: string; links: ReportLink[] }
export interface RoundAsked { session_id: string; name: string; address: string; delivery: 'sending' | 'sent' | 'failed'; detail: string }
export interface RoundFile {
  id: string;
  created: number;
  tag: string | null;
  asked: RoundAsked[];
  /** Running sessions not asked, and why (e.g. outside the app: no fleet tools). */
  skipped: { session_id: string; name: string; why: string }[];
  /** After this the report is compiled from the replies that are in. */
  deadline: number;
  compile: { state: 'waiting' | 'compiling' | 'done' | 'failed'; at?: number; detail?: string };
}
export interface RoundView extends RoundFile { replies: ReportReply[]; report: string | null }

export function newRoundId(): string { return `r-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`; }

function roundDir(dir: string, id: string): string {
  if (!/^r-[a-z0-9-]+$/.test(id)) throw new Error(`fleet: bad round id ${id}`);
  const d = path.join(dir, 'reports', id);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

export function writeRound(dir: string, r: RoundFile): void { writeJson(path.join(roundDir(dir, r.id), 'round.json'), r); }
export function readRound(dir: string, id: string): RoundFile | null {
  try { return readJson<RoundFile>(path.join(roundDir(dir, id), 'round.json')); } catch { return null; }
}

/** Round ids, newest first. */
export function listRoundIds(dir: string): string[] {
  let names: string[];
  try { names = fs.readdirSync(path.join(dir, 'reports')); } catch { return []; }
  const ids = names.filter((n) => /^r-[a-z0-9-]+$/.test(n));
  const created = (id: string) => parseInt(id.split('-')[1], 36) || 0;
  return ids.sort((a, b) => created(b) - created(a));
}

export function writeReply(dir: string, roundId: string, reply: ReportReply): void {
  writeJson(path.join(roundDir(dir, roundId), `${reply.session_id}.json`), reply);
}

export function writeReport(dir: string, roundId: string, markdown: string): void {
  const f = path.join(roundDir(dir, roundId), 'report.md');
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, markdown);
  fs.renameSync(tmp, f);
}

export function readRoundView(dir: string, id: string): RoundView | null {
  const r = readRound(dir, id);
  if (!r) return null;
  const d = path.join(dir, 'reports', id);
  let names: string[] = [];
  try { names = fs.readdirSync(d); } catch { /* */ }
  const replies = names.filter((n) => n.endsWith('.json') && n !== 'round.json').map((n) => readJson<ReportReply>(path.join(d, n)))
    .filter((x): x is ReportReply => !!x && typeof x.text === 'string').sort((a, b) => a.at - b.at);
  let report: string | null = null;
  try { report = fs.readFileSync(path.join(d, 'report.md'), 'utf8'); } catch { /* not yet */ }
  return { ...r, replies, report };
}

/** The round a session should answer: the given id, else the newest round that asked it. */
export function roundFor(dir: string, sessionId: string, id?: string): RoundFile | null {
  if (id) return readRound(dir, id);
  for (const rid of listRoundIds(dir).slice(0, 20)) {
    const r = readRound(dir, rid);
    if (r?.asked.some((a) => a.session_id === sessionId)) return r;
  }
  return null;
}
