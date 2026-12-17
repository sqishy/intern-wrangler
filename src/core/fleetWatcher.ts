// Watches ~/.claude/projects/*/*.jsonl (read-only) and ~/.claude/fleet/events.jsonl, keeps a SessionState per
// session and emits a snapshot when something changes. Node only (fs, events); no Electron.
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { LineTailer } from './tail';
import {
  applyHookEvent, applyRawLine, deriveStatus, newSession, sameEvent, ticketFor,
  type HookEvent, type Liveness, type SessionState, type Status, type Ticket,
} from './transcript';
import { lineOrder, readBuilders, type BuildersFile } from '../fleet/builders';
import { readAwake, type AwakeFile } from '../fleet/awake';
import { clearName, writeJson, listIgnored, listLocks, listNames, listRoundIds, listTags, readOrder, readRoundView, listTickets, listWaits, type LockFile, type RoundView, type NameFile, type TicketFile, type WaitFile } from '../fleet/store';
import { countWorkingSubagents } from './subagents';
import { ClearChain } from './clears';
import { readSuccessors, writeSuccessors } from './clearsFile';
import { readClaudeSessions } from './claudeSessions';
import { openTasks, type TaskItem } from './tasks';
import { gitRoot, readRepoTodo, type RepoTodo } from './repoTodos';
import { readSprint, type SprintView } from './sprint';
import { buildFeed, type FeedItem, type MsgLog } from './messages';
import { buildQueue, type Chain, type QSession, type ResourceView } from './queue';
import { accountLimits, contextLevelFor, parseStatusSnapshot, pickContext, type ContextUse, type Level, type LimitView, type StatusSnapshot } from './usage';

export interface WatcherOptions {
  projectsDir: string;
  eventsFile: string;
  /** Status-line snapshots (hooks/statusline_tap.py): <session_id>.json */
  statusDir: string;
  /** Shared fleet state: tickets/, locks/, waits/ */
  fleetDir: string;
  /** Claude Code's session registry (~/.claude/sessions); absent = not read. */
  claudeSessionsDir?: string;
  /** Claude Code's task lists (~/.claude/tasks); absent = not read. */
  tasksDir?: string;
  /** The Status order file in fleetDir (test runs use their own so they never reorder his). */
  orderFile?: string;
  /**
   * Test sessions (an agent's test runs: AGENT_IDE_TEST in their hooks, a folder under one of `testFolders`, the postman) are left out
   * entirely unless this is set (the dev app shows them).
   */
  showTestSessions?: boolean;
  testFolders?: string[];
  /** Only sessions with activity this recent are tracked. */
  activeWithinMs: number;
  stalledAfterMs: number;
  /** Full rescan of the folder (new files missed by fs.watch, and the stalled clock). */
  rescanMs: number;
  /** Changed files are processed at most this often. */
  debounceMs: number;
  /** Is this claude process (pid + start time) still running? null = cannot tell. Injected by the app (needs the OS). */
  pidAlive?: (pid: number, started: number | null) => boolean | null;
  /**
   * Was this session started (or resumed) in the app? Others are never read or listed (his ruling, 2026-12-17: the app manages only
   * its own sessions). A session that /clear started in one of ours is ours too. Absent = every session (tests).
   */
  isAppSession?: (sessionId: string) => boolean;
  /** The sessions running in the app's tabs now. One of ours that runs anywhere else is left out until it has ended. */
  hosted?: () => Iterable<string>;
  /** The running claude processes (pid, command line), or null while unknown. Tells whether a session with no recorded pid has ended. */
  claudeProcesses?: () => { pid: number; cmd: string }[] | null;
}

export function defaultWatcherOptions(): WatcherOptions {
  const claude = path.join(os.homedir(), '.claude');
  return {
    projectsDir: path.join(claude, 'projects'),
    eventsFile: path.join(claude, 'fleet', 'events.jsonl'),
    statusDir: path.join(claude, 'fleet', 'status'),
    fleetDir: path.join(claude, 'fleet'),
    claudeSessionsDir: path.join(claude, 'sessions'),
    tasksDir: path.join(claude, 'tasks'),
    activeWithinMs: 24 * 3600_000,
    stalledAfterMs: 10 * 60_000,
    rescanMs: 15_000,
    debounceMs: 250,
  };
}

export interface SessionView {
  sessionId: string;
  file: string;
  project: string; // folder name of the cwd, or the slug if no cwd is known yet
  cwd: string | null;
  title: string | null; // his name from the app if he gave one, else Claude Code's (custom title > agent name > AI title)
  claudeTitle: string | null; // Claude Code's own title
  /**
   * Status, plus 'other' (waiting on an agent / resource / job), 'blocked' (its line ends at the user, a stall or a loop) and
   * 'subagents' (its own turn has ended but subagents or background tasks still run).
   */
  status: Status | 'other' | 'blocked' | 'subagents';
  /** Subagents working plus non-agent background tasks running, for a session between turns (0 otherwise). */
  subagents: number;
  /** Its messaging address (SendMessage / ListAgents name) from Claude Code's registry, and whether it was set or derived. */
  address: string | null;
  addressSource: 'user' | 'derived' | null;
  /** His tags for it (~/.claude/fleet/tags/), e.g. "minecraft builder". */
  tags: string[];
  /** Its open tasks (Claude Code's task list; teammates' carry an owner), the one in progress first. */
  tasks: TaskItem[];
  waitsOn: WaitFile['on'] | null;
  lastActivity: number;
  phaseSince: number;
  currentTool: string | null;
  lastAssistantText: string | null;
  lastPrompt: string | null;
  model: string | null;
  contextTokens: number | null;
  context: ContextUse | null; // status-line figure when fresh, else the transcript's
  contextLevel: Level;
  interrupted: boolean;
  /** In the middle of a turn (working, or stopped at a permission prompt). */
  midTurn: boolean;
  backgroundTasks: number;
  liveness: Liveness;
  pid: number | null;
}

/** names: the names he set in the app (also for tabs with no transcript yet); pending = not yet applied to Claude Code. */
export interface NameView { sessionId: string; name: string; pending: boolean }
/** The builder limit (src/fleet/builders.ts): the state, and the queued jobs' ids in the order they will start. */
export interface BuildersView extends BuildersFile { line: string[] }
export interface Snapshot { at: number; builders: BuildersView;
  /** The keep-awake list (src/fleet/awake.ts): who keeps the PC awake, and his saved sleep timers. */
  awake: AwakeFile; sessions: SessionView[]; tickets: Ticket[]; limits: LimitView[]; chains: Chain[]; resources: ResourceView[]; names: NameView[]; messages: FeedItem[];
  /** His Status order (session ids, top first); null before it was ever written. */
  order: string[] | null;
  /** The repos running sessions work in, with their TODO.md (docs/TODO-FORMAT.md), in the order first seen. */
  repos: RepoTodo[];
  /** The week's sprint (fleetDir/sprint.md, docs/SPRINT-FORMAT.md); sprint null while the file does not exist. */
  sprint: SprintView;
  /** Status report rounds (the Reports tab), newest first, at most 10. */
  reports: RoundView[];
  /** /clear links, old session id -> the one started in its process (src/core/clears.ts): hosted tabs follow them. */
  successors: Record<string, string> }

interface Tracked { state: SessionState; tailer: LineTailer; slug: string }

// A state-determining line: the first read widens its window until it has one.
const HAS_TURN = /"type":"(assistant|user)"/;

const POSTMAN_DIR = /agent-ide-postman$/; // its transcripts' folder (the slug of its cwd)
const isPostman = (cwd: string | null) => !!cwd && path.basename(cwd) === 'agent-ide-postman';

export class FleetWatcher extends EventEmitter {
  private sessions = new Map<string, Tracked>(); // by file path
  private bySessionId = new Map<string, Tracked>();
  private lastEvent = new Map<string, HookEvent>(); // per session and kind, to drop duplicates
  private pendingEvents: HookEvent[] = []; // events for sessions whose transcript is not tracked yet
  private eventsTailer: LineTailer;
  private dirty = new Set<string>();
  private eventsDirty = true;
  private timer: NodeJS.Timeout | null = null;
  private rescanTimer: NodeJS.Timeout | null = null;
  private fsWatcher: fs.FSWatcher | null = null;
  private eventsWatcher: fs.FSWatcher | null = null;
  private statusWatcher: fs.FSWatcher | null = null;
  private statusSnaps = new Map<string, StatusSnapshot>(); // by session id
  private statusMtimes = new Map<string, number>(); // file name -> mtime read
  private statusDirty = true;
  private stateWatcher: fs.FSWatcher | null = null;
  private tasksWatcher: fs.FSWatcher | null = null;
  private stateDirty = true;
  private tickets: TicketFile[] = [];
  private locks: LockFile[] = [];
  private awake: AwakeFile = { holders: [], saved: null, saved_at: null };
  private builders: BuildersView = { limit: 0, review_limit: null, session_limit: null, seq: 0, last_grant: {}, jobs: [], line: [] };
  private waits: WaitFile[] = [];
  private names: NameFile[] = [];
  private tags = new Map<string, string[]>(); // by session id
  private order: string[] | null = null;
  private ignored = new Set<string>();
  private reports: RoundView[] = [];
  private lastSnapshotKey = '';
  private clears = new ClearChain();

  constructor(readonly opts: WatcherOptions = defaultWatcherOptions()) {
    super();
    this.eventsTailer = new LineTailer(opts.eventsFile);
    // The /clear links of earlier runs: a tab reconnected after a restart may run a session cleared long ago.
    for (const [a, b] of Object.entries(readSuccessors(opts.fleetDir))) this.clears.next.set(a, b);
  }

  /** Started in the app, or by a /clear in a session that was. */
  private isOurs(sessionId: string): boolean {
    const ours = this.opts.isAppSession;
    if (!ours) return true;
    const seen = new Set<string>();
    for (let id: string | undefined = sessionId; id && !seen.has(id);) {
      if (ours(id)) return true;
      seen.add(id);
      const cur: string = id;
      id = undefined;
      for (const [from, to] of this.clears.next) if (to === cur) { id = from; break; }
    }
    return false;
  }
  /** Transcripts to read: our sessions', and the app's own messenger's (for the Messages tab). */
  private wanted(file: string): boolean {
    return POSTMAN_DIR.test(path.basename(path.dirname(file))) || this.isOurs(path.basename(file, '.jsonl'));
  }

  start(): void {
    this.rescan();
    try {
      // Recursive watch is supported on Windows and macOS. We only need to know which file changed.
      this.fsWatcher = fs.watch(this.opts.projectsDir, { recursive: true }, (_ev, name) => {
        if (!name) return;
        const rel = name.toString();
        if (!rel.endsWith('.jsonl')) return;
        // A subagent's transcript: only the parent's "Subagents working" can change; look again at most every 2 s.
        if (rel.includes('subagents')) { this.scheduleSubagents(); return; }
        const file = path.join(this.opts.projectsDir, rel);
        if (!this.wanted(file)) return;
        this.dirty.add(file);
        this.schedule();
      });
    } catch (e) {
      this.emit('warn', `fs.watch failed on ${this.opts.projectsDir}: ${e}`);
    }
    this.watchEvents();
    // Task lists change without a transcript line (TaskUpdate writes its file): look again at most every 2 s.
    if (this.opts.tasksDir) {
      try {
        fs.mkdirSync(this.opts.tasksDir, { recursive: true });
        this.tasksWatcher = fs.watch(this.opts.tasksDir, { recursive: true }, (_ev, name) => { if (name && String(name).endsWith('.json')) this.scheduleSubagents(); });
      } catch { this.tasksWatcher = null; }
    }
    this.rescanTimer = setInterval(() => this.rescan(), this.opts.rescanMs);
  }

  stop(): void {
    this.fsWatcher?.close();
    this.eventsWatcher?.close();
    this.statusWatcher?.close();
    this.stateWatcher?.close();
    this.tasksWatcher?.close();
    for (const f of this.watchedTodos) fs.unwatchFile(f);
    if (this.sprintWatched) fs.unwatchFile(path.join(this.opts.fleetDir, 'sprint.md'));
    if (this.timer) clearTimeout(this.timer);
    if (this.subagentTimer) clearTimeout(this.subagentTimer);
    if (this.rescanTimer) clearInterval(this.rescanTimer);
  }

  private watchEvents(): void {
    const dir = path.dirname(this.opts.eventsFile);
    try {
      this.eventsWatcher = fs.watch(dir, (_ev, name) => {
        if (name && name.toString() === path.basename(this.opts.eventsFile)) { this.eventsDirty = true; this.schedule(); }
      });
    } catch {
      // The fleet folder does not exist until a hook writes to it; rescan() retries.
      this.eventsWatcher = null;
    }
  }

  private watchState(): void {
    try {
      fs.mkdirSync(this.opts.fleetDir, { recursive: true });
      this.stateWatcher = fs.watch(this.opts.fleetDir, { recursive: true }, (_ev, name) => {
        const rel = name?.toString() ?? '';
        if (rel === (this.opts.orderFile ?? 'order.json') || rel === 'awake.json' || /^(tickets|locks|waits|names|tags|ignored|builders)[\\/][^.].*\.json$/.test(rel) ||
          /^reports[\\/]r-[^\\/]+[\\/][^.\\/][^\\/]*\.(json|md)$/.test(rel)) { this.stateDirty = true; this.schedule(); }
      });
    } catch {
      this.stateWatcher = null;
    }
  }

  private readState(): void {
    this.tickets = listTickets(this.opts.fleetDir);
    this.locks = listLocks(this.opts.fleetDir);
    const b = readBuilders(this.opts.fleetDir);
    this.builders = { ...b, line: lineOrder(b).map((j) => j.id) };
    this.awake = readAwake(this.opts.fleetDir);
    this.waits = listWaits(this.opts.fleetDir);
    this.names = listNames(this.opts.fleetDir);
    this.tags = new Map(listTags(this.opts.fleetDir).map((t) => [t.session_id, t.tags]));
    this.order = readOrder(this.opts.fleetDir, this.opts.orderFile);
    this.ignored = new Set(listIgnored(this.opts.fleetDir));
    this.reports = listRoundIds(this.opts.fleetDir).slice(0, 10).map((id) => readRoundView(this.opts.fleetDir, id)).filter((r): r is RoundView => r !== null);
  }

  private watchStatus(): void {
    try {
      this.statusWatcher = fs.watch(this.opts.statusDir, (_ev, name) => {
        if (name && name.toString().endsWith('.json')) { this.statusDirty = true; this.schedule(); }
      });
    } catch {
      this.statusWatcher = null; // created by the first status-line run; rescan() retries
    }
  }

  /** Read status snapshots whose files changed since the last read (small files; only changed ones are parsed). */
  private readStatus(now: number): void {
    let names: string[];
    try { names = fs.readdirSync(this.opts.statusDir); } catch { return; }
    for (const n of names) {
      if (!n.endsWith('.json')) continue;
      const f = path.join(this.opts.statusDir, n);
      let mtime: number;
      try { mtime = fs.statSync(f).mtimeMs; } catch { continue; }
      if (this.statusMtimes.get(n) === mtime || now - mtime > this.opts.activeWithinMs) continue;
      let raw: string;
      try { raw = fs.readFileSync(f, 'utf8'); } catch { continue; }
      const s = parseStatusSnapshot(raw);
      if (!s) continue;
      this.statusMtimes.set(n, mtime);
      this.statusSnaps.set(s.session_id, s);
    }
  }

  private subagentTimer: NodeJS.Timeout | null = null;
  private scheduleSubagents(): void {
    if (this.subagentTimer) return;
    this.subagentTimer = setTimeout(() => { this.subagentTimer = null; this.flush(); }, 2000);
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, this.opts.debounceMs);
  }

  /** Look for transcripts that became active, drop stale ones, refresh derived status. */
  rescan(): void {
    const now = Date.now();
    let dirs: string[] = [];
    try { dirs = fs.readdirSync(this.opts.projectsDir); } catch { dirs = []; }
    for (const slug of dirs) {
      const dir = path.join(this.opts.projectsDir, slug);
      let names: string[];
      try { names = fs.readdirSync(dir); } catch { continue; }
      for (const n of names) {
        if (!n.endsWith('.jsonl')) continue;
        const file = path.join(dir, n);
        if (this.sessions.has(file) || !this.wanted(file)) continue;
        try {
          const st = fs.statSync(file);
          if (now - st.mtimeMs <= this.opts.activeWithinMs) this.dirty.add(file);
        } catch { /* vanished */ }
      }
    }
    for (const [file, t] of this.sessions) {
      if (now - t.state.lastActivity > this.opts.activeWithinMs) {
        this.sessions.delete(file);
        this.bySessionId.delete(t.state.sessionId);
      }
    }
    if (!this.eventsWatcher) this.watchEvents();
    if (!this.statusWatcher) this.watchStatus();
    if (!this.stateWatcher) this.watchState();
    this.stateDirty = true;
    this.eventsDirty = true;
    this.statusDirty = true;
    this.flush(true);
  }

  private track(file: string): Tracked {
    let t = this.sessions.get(file);
    if (!t) {
      const sessionId = path.basename(file, '.jsonl');
      const slug = path.basename(path.dirname(file));
      t = { state: newSession(sessionId), tailer: new LineTailer(file), slug };
      this.sessions.set(file, t);
      this.bySessionId.set(sessionId, t);
    }
    return t;
  }

  private flush(force = false): void {
    const now = Date.now();
    for (const file of this.dirty) {
      const t = this.track(file);
      let mtime = now;
      try { mtime = fs.statSync(file).mtimeMs; } catch { /* ignore */ }
      const lines = t.tailer.read((ls) => ls.some((l) => HAS_TURN.test(l.slice(0, 800))));
      for (const l of lines) applyRawLine(t.state, l, mtime);
      if (t.state.lastActivity === 0) t.state.lastActivity = mtime;
      // Hook events that arrived before we knew the transcript.
      if (this.pendingEvents.length) {
        const mine = this.pendingEvents.filter((e) => e.session_id === t!.state.sessionId);
        if (mine.length) {
          for (const e of mine) applyHookEvent(t.state, e);
          this.pendingEvents = this.pendingEvents.filter((e) => e.session_id !== t!.state.sessionId);
        }
      }
    }
    this.dirty.clear();
    if (this.statusDirty) { this.statusDirty = false; this.readStatus(now); }
    if (this.stateDirty) { this.stateDirty = false; this.readState(); }
    if (this.eventsDirty) { this.eventsDirty = false; this.readEvents(now); }
    this.publish(now, force);
  }

  private readEvents(now: number): void {
    for (const raw of this.eventsTailer.read()) {
      let e: HookEvent;
      try { e = JSON.parse(raw); } catch { continue; }
      if (!e || typeof e.session_id !== 'string' || typeof e.ts !== 'number') continue;
      if (now - e.ts > this.opts.activeWithinMs) continue;
      const k = `${e.session_id}|${e.event}`;
      if (sameEvent(this.lastEvent.get(k), e)) continue;
      this.lastEvent.set(k, e);
      if (this.clears.feed(e)) writeSuccessors(this.opts.fleetDir, this.clears.next);
      if (!this.isOurs(e.session_id)) continue;
      const t = this.bySessionId.get(e.session_id);
      if (t) applyHookEvent(t.state, e);
      else {
        this.pendingEvents.push(e);
        if (this.pendingEvents.length > 2000) this.pendingEvents.splice(0, 1000);
        // A transcript we have not seen yet (new session): look for it now.
        if (e.transcript_path && fs.existsSync(e.transcript_path)) this.dirty.add(path.normalize(e.transcript_path));
      }
    }
    if (this.dirty.size) this.flush();
  }

  snapshot(now = Date.now()): Snapshot {
    const sessions: SessionView[] = [];
    const tickets: Ticket[] = [];
    const openAgent = new Map<string, TicketFile[]>();
    for (const t of this.tickets) if (t.status === 'open' && !t.derived_key) openAgent.set(t.session_id, [...(openAgent.get(t.session_id) ?? []), t]);
    const closedDerived = new Set(this.tickets.filter((t) => t.derived_key && t.status === 'closed').map((t) => t.derived_key!));
    const waitOf = new Map(this.waits.map((w) => [w.session_id, w]));
    const registry = this.opts.claudeSessionsDir ? readClaudeSessions(this.opts.claudeSessionsDir) : new Map();
    this.rememberAddresses(registry);
    // His names win over Claude Code's title, unless the session was renamed in Claude Code itself afterwards (its custom title
    // changed to something else than his name): then Claude Code's newer title wins and his entry is dropped.
    const nameOf = new Map<string, NameFile>();
    for (const n of this.names) {
      const st = this.bySessionId.get(n.session_id)?.state;
      const ct = st?.customTitle ?? null;
      if (ct && ct !== n.name && ct !== n.claude_before) { clearName(this.opts.fleetDir, n.session_id); continue; }
      nameOf.set(n.session_id, n);
    }
    this.names = [...nameOf.values()];
    const hosted = this.opts.hosted ? new Set([...this.opts.hosted()].map((id) => this.clears.current(id))) : null;
    const procs = this.opts.claudeProcesses?.() ?? null;
    for (const [file, t] of this.sessions) {
      const s = t.state;
      if (s.lastActivity === 0) continue;
      if (isPostman(s.cwd)) continue; // the app's own one-shot messenger (src/main/postman.ts): only its messages are shown
      if (this.isTest(s)) continue;
      // A known claude process that is gone means the session ended (also when it crashed and sent no SessionEnd).
      let liveness: Liveness = s.ended ? 'dead' : 'unknown';
      if (!s.ended && s.pid != null && this.opts.pidAlive) {
        const a = this.opts.pidAlive(s.pid, s.pidStarted);
        if (a === true) liveness = 'alive';
        if (a === false) { s.ended = true; s.endedAt = now; s.permission = null; liveness = 'dead'; }
      }
      if (hosted) {
        const here = hosted.has(s.sessionId);
        // No process recorded: its tab tells, else whether any claude process names the session.
        if (liveness === 'unknown') {
          if (here) liveness = 'alive';
          else if (procs && !procs.some((p) => p.cmd.includes(s.sessionId))) { s.ended = true; s.endedAt = now; s.permission = null; liveness = 'dead'; }
        }
        // Ours once, but running outside the app now: not managed here. (Ended ones stay: their locks are released and messages
        // sent to them flagged.)
        if (!here && !s.ended) continue;
      }
      let status: SessionView['status'] = deriveStatus(s, now, { stalledAfterMs: this.opts.stalledAfterMs });
      const asked = openAgent.get(s.sessionId) ?? [];
      const wait = waitOf.get(s.sessionId) ?? null;
      // Between turns: an open question from `ask` waits on the user; a wait_for / lock line waits on something else.
      let subagents = 0;
      if (s.phase === 'idle' && !s.ended && !s.permission) {
        if (asked.length) status = 'you';
        else if (wait) status = 'other';
        // Its own turn is over but its helpers still work: not Finished yet (a question for the user still comes first).
        subagents = countWorkingSubagents(file, now) + s.backgroundOther;
        if (subagents > 0 && (status === 'finished' || status === 'stalled')) status = 'subagents';
      }
      const context = pickContext(this.statusSnaps.get(s.sessionId), s.contextTokens, s.model, s.contextAt);
      sessions.push({
        sessionId: s.sessionId, file,
        project: s.cwd ? path.basename(s.cwd) : t.slug,
        cwd: s.cwd, title: nameOf.get(s.sessionId)?.name ?? s.title, claudeTitle: s.title, status, waitsOn: wait?.on ?? null, lastActivity: s.lastActivity, phaseSince: s.phaseSince,
        currentTool: s.currentTool, lastAssistantText: s.lastAssistantText, lastPrompt: s.lastPrompt,
        model: s.model, contextTokens: s.contextTokens, context, contextLevel: contextLevelFor(context?.pct), interrupted: s.interrupted,
        midTurn: !s.ended && (s.phase === 'working' || !!s.permission), backgroundTasks: s.backgroundTasks, subagents,
        tags: this.tags.get(s.sessionId) ?? [],
        tasks: this.opts.tasksDir && !s.ended ? openTasks(this.opts.tasksDir, s.sessionId) : [],
        address: registry.get(s.sessionId)?.name ?? null,
        addressSource: ((src: string | undefined) => (src === 'user' || src === 'derived' ? src : null))(registry.get(s.sessionId)?.nameSource),
        liveness, pid: s.pid,
      });
      // Tickets: the agent's own (from ask) win; otherwise the one derived from the transcript, unless he closed it.
      for (const a of asked) {
        tickets.push({ sessionId: s.sessionId, kind: a.kind === 'review' ? 'review' : 'decision', since: a.created, key: a.id, title: a.title,
          context: a.question, steps: s.steps.slice(), options: a.options, source: 'agent', ticketId: a.id });
      }
      const tk = ticketFor(s);
      if (tk && (tk.kind === 'permission' || (!asked.length && !closedDerived.has(tk.key)))) tickets.push(tk);
    }
    sessions.sort((a, b) => b.lastActivity - a.lastActivity);
    tickets.sort((a, b) => a.since - b.since); // longest wait first

    const qs: QSession[] = sessions.map((v) => {
      const st = this.bySessionId.get(v.sessionId)?.state;
      return { id: v.sessionId, name: v.title ?? v.project, aliases: [v.address, st?.title, st?.agentName, st?.customTitle, st?.aiTitle].filter((x): x is string => !!x), status: v.status };
    });
    const q = buildQueue(qs, this.waits, this.locks);
    for (const v of sessions) if (q.blocked.has(v.sessionId) && v.status !== 'ended') v.status = 'blocked';
    return { at: now, builders: this.builders, awake: this.awake, sessions, tickets, limits: accountLimits(this.statusSnaps.values(), now), chains: q.chains, resources: q.resources,
      names: this.names.map((n) => ({ sessionId: n.session_id, name: n.name, pending: n.claude === 'pending' })),
      messages: this.feed(sessions), order: this.order, repos: this.repos(sessions), sprint: this.sprint(), reports: this.reports, successors: Object.fromEntries(this.clears.next) };
  }

  /**
   * Every address seen for a session (a rename gives it a new one), kept in ~/.claude/fleet/addresses.json so the Messages tab can
   * still tell where a message to an old name went after the app restarts.
   */
  private addressBook: Map<string, string> | null = null;
  private rememberAddresses(registry: Map<string, { name: string }>): void {
    const file = path.join(this.opts.fleetDir, 'addresses.json');
    if (!this.addressBook) {
      this.addressBook = new Map();
      try { for (const [a, sid] of Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string>)) this.addressBook.set(a, sid); } catch { /* none yet */ }
    }
    let changed = false;
    for (const [sid, r] of registry) if (this.addressBook.get(r.name) !== sid) { this.addressBook.set(r.name, sid); changed = true; }
    if (!changed) return;
    while (this.addressBook.size > 2000) this.addressBook.delete(this.addressBook.keys().next().value!);
    try { fs.mkdirSync(this.opts.fleetDir, { recursive: true }); writeJson(file, Object.fromEntries(this.addressBook)); } catch { /* next time */ }
  }

  /** Messages between the sessions the app lists (their transcripts' SendMessage calls and peer messages). */
  /** An agent's test session (see WatcherOptions.showTestSessions); never true when test sessions are shown. */
  private isTest(s: SessionState): boolean {
    if (this.opts.showTestSessions) return false;
    if (s.test) return true;
    const cwd = s.cwd?.replace(/\\/g, '/').toLowerCase();
    return !!cwd && (this.opts.testFolders ?? []).some((f) => { const d = f.replace(/\\/g, '/').toLowerCase().replace(/\/$/, ''); return cwd === d || cwd.startsWith(d + '/'); });
  }

  private feed(sessions: SessionView[]): FeedItem[] {
    const logs = new Map<string, MsgLog>();
    const hidden = new Set<string>(); // test sessions' addresses: their messages are hidden too
    for (const t of this.sessions.values()) {
      if (this.isTest(t.state)) { for (const [a, sid] of this.addressBook ?? []) if (sid === t.state.sessionId) hidden.add(a); continue; }
      if (t.state.msgs.sent.length || t.state.msgs.received.length) logs.set(t.state.sessionId, t.state.msgs);
    }
    const fs_ = sessions.map((v) => ({ sessionId: v.sessionId, address: v.address, title: v.title ?? v.project, ended: v.status === 'ended' }));
    for (const t of this.sessions.values()) {
      if (isPostman(t.state.cwd)) fs_.push({ sessionId: t.state.sessionId, address: 'you, via the app', title: 'you, via the app', ended: true });
    }
    return buildFeed(logs, fs_, 200, this.addressBook ?? new Map()).filter((m) => !hidden.has(m.from.name) && !hidden.has(m.to.name))
      .map((m) => (this.ignored.has(m.key) ? { ...m, ignored: true } : m));
  }

  /** Repos of the running sessions (git root of their folder) and their TODO.md; each TODO.md is watched (polled) for changes. */
  private watchedTodos = new Set<string>();
  private repos(sessions: SessionView[]): RepoTodo[] {
    const roots: string[] = [];
    for (const v of sessions) {
      if (v.status === 'ended' || !v.cwd) continue;
      const r = gitRoot(v.cwd);
      if (r && !roots.includes(r)) roots.push(r);
    }
    for (const r of roots) {
      const f = path.join(r, 'TODO.md');
      if (!this.watchedTodos.has(f)) { this.watchedTodos.add(f); fs.watchFile(f, { interval: 1500 }, () => this.schedule()); }
    }
    return roots.map(readRepoTodo);
  }

  private sprintWatched = false;
  private sprint(): SprintView {
    const f = path.join(this.opts.fleetDir, 'sprint.md');
    if (!this.sprintWatched) { this.sprintWatched = true; fs.watchFile(f, { interval: 1500 }, () => this.schedule()); }
    return readSprint(f);
  }

  private publish(now: number, force: boolean): void {
    const snap = this.snapshot(now);
    // Skip identical snapshots (ignoring time) so the renderer only redraws on change; a forced publish
    // still goes out so "since" labels and the stalled clock move.
    const key = JSON.stringify(snap.sessions.map((s) => [s.sessionId, s.status, s.subagents, s.address, s.tags, s.tasks, s.liveness, s.lastActivity, s.title, s.currentTool, s.context?.tokens, s.context?.pct])) +
      JSON.stringify(snap.tickets.map((t) => [t.key, t.kind, t.since])) + JSON.stringify(snap.limits) + JSON.stringify(snap.names) + JSON.stringify(snap.order) + JSON.stringify(snap.repos.map((r) => [r.root, r.mtime])) + JSON.stringify(snap.sprint.mtime) + JSON.stringify(snap.reports.map((r) => [r.id, r.asked.map((a) => a.delivery), r.compile, r.replies.map((x) => x.at), r.report?.length])) + JSON.stringify(snap.messages.map((m) => [m.key, m.status, m.flags.length, !!m.ignored])) +
      JSON.stringify(snap.chains.map((c) => [c.from, c.verdict, c.steps.length])) + JSON.stringify(snap.resources.map((r) => [r.key, r.holderId, r.queue.length, r.stuck])) + JSON.stringify(snap.successors) + JSON.stringify(snap.builders) + JSON.stringify(snap.awake);
    if (!force && key === this.lastSnapshotKey) return;
    const prev = this.lastSnapshotKey;
    this.lastSnapshotKey = key;
    this.emit('snapshot', snap, prev === '');
  }

  /** Look up a session's state (for tests and the hosted-tab link). */
  get(sessionId: string): SessionState | undefined { return this.bySessionId.get(sessionId)?.state; }
}
