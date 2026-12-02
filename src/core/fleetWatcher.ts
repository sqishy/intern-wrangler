// Watches ~/.claude/projects/*/*.jsonl (read-only) and ~/.claude/fleet/events.jsonl, keeps a SessionState per
// session and emits a snapshot when something changes. Node only (fs, events); no Electron.
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { LineTailer } from './tail';
import {
  applyHookEvent, applyRawLine, deriveStatus, newSession, ticketFor,
  type HookEvent, type SessionState, type Status, type Ticket,
} from './transcript';

export interface WatcherOptions {
  projectsDir: string;
  eventsFile: string;
  /** Only sessions with activity this recent are tracked. */
  activeWithinMs: number;
  stalledAfterMs: number;
  /** Full rescan of the folder (new files missed by fs.watch, and the stalled clock). */
  rescanMs: number;
  /** Changed files are processed at most this often. */
  debounceMs: number;
}

export function defaultWatcherOptions(): WatcherOptions {
  const claude = path.join(os.homedir(), '.claude');
  return {
    projectsDir: path.join(claude, 'projects'),
    eventsFile: path.join(claude, 'fleet', 'events.jsonl'),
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
  title: string | null;
  status: Status;
  lastActivity: number;
  phaseSince: number;
  currentTool: string | null;
  lastAssistantText: string | null;
  lastPrompt: string | null;
  model: string | null;
  contextTokens: number | null;
  interrupted: boolean;
}

export interface Snapshot { at: number; sessions: SessionView[]; tickets: Ticket[] }

interface Tracked { state: SessionState; tailer: LineTailer; slug: string }

// A state-determining line: the first read widens its window until it has one.
const HAS_TURN = /"type":"(assistant|user)"/;

export class FleetWatcher extends EventEmitter {
  private sessions = new Map<string, Tracked>(); // by file path
  private bySessionId = new Map<string, Tracked>();
  private pendingEvents: HookEvent[] = []; // events for sessions whose transcript is not tracked yet
  private eventsTailer: LineTailer;
  private dirty = new Set<string>();
  private eventsDirty = true;
  private timer: NodeJS.Timeout | null = null;
  private rescanTimer: NodeJS.Timeout | null = null;
  private fsWatcher: fs.FSWatcher | null = null;
  private eventsWatcher: fs.FSWatcher | null = null;
  private lastSnapshotKey = '';

  constructor(readonly opts: WatcherOptions = defaultWatcherOptions()) {
    super();
    this.eventsTailer = new LineTailer(opts.eventsFile);
  }

  start(): void {
    this.rescan();
    try {
      // Recursive watch is supported on Windows and macOS. We only need to know which file changed.
      this.fsWatcher = fs.watch(this.opts.projectsDir, { recursive: true }, (_ev, name) => {
        if (!name) return;
        const rel = name.toString();
        if (!rel.endsWith('.jsonl') || rel.includes('subagents')) return;
        this.dirty.add(path.join(this.opts.projectsDir, rel));
        this.schedule();
      });
    } catch (e) {
      this.emit('warn', `fs.watch failed on ${this.opts.projectsDir}: ${e}`);
    }
    this.watchEvents();
    this.rescanTimer = setInterval(() => this.rescan(), this.opts.rescanMs);
  }

  stop(): void {
    this.fsWatcher?.close();
    this.eventsWatcher?.close();
    if (this.timer) clearTimeout(this.timer);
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
        if (this.sessions.has(file)) continue;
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
    this.eventsDirty = true;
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
    if (this.eventsDirty) { this.eventsDirty = false; this.readEvents(now); }
    this.publish(now, force);
  }

  private readEvents(now: number): void {
    for (const raw of this.eventsTailer.read()) {
      let e: HookEvent;
      try { e = JSON.parse(raw); } catch { continue; }
      if (!e || typeof e.session_id !== 'string' || typeof e.ts !== 'number') continue;
      if (now - e.ts > this.opts.activeWithinMs) continue;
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
    for (const [file, t] of this.sessions) {
      const s = t.state;
      if (s.lastActivity === 0) continue;
      const status = deriveStatus(s, now, { stalledAfterMs: this.opts.stalledAfterMs });
      sessions.push({
        sessionId: s.sessionId, file,
        project: s.cwd ? path.basename(s.cwd) : t.slug,
        cwd: s.cwd, title: s.title, status, lastActivity: s.lastActivity, phaseSince: s.phaseSince,
        currentTool: s.currentTool, lastAssistantText: s.lastAssistantText, lastPrompt: s.lastPrompt,
        model: s.model, contextTokens: s.contextTokens, interrupted: s.interrupted,
      });
      const tk = ticketFor(s);
      if (tk) tickets.push(tk);
    }
    sessions.sort((a, b) => b.lastActivity - a.lastActivity);
    tickets.sort((a, b) => a.since - b.since); // longest wait first
    return { at: now, sessions, tickets };
  }

  private publish(now: number, force: boolean): void {
    const snap = this.snapshot(now);
    // Skip identical snapshots (ignoring time) so the renderer only redraws on change; a forced publish
    // still goes out so "since" labels and the stalled clock move.
    const key = JSON.stringify(snap.sessions.map((s) => [s.sessionId, s.status, s.lastActivity, s.title, s.currentTool, s.contextTokens])) +
      JSON.stringify(snap.tickets.map((t) => [t.sessionId, t.kind, t.since]));
    if (!force && key === this.lastSnapshotKey) return;
    const prev = this.lastSnapshotKey;
    this.lastSnapshotKey = key;
    this.emit('snapshot', snap, prev === '');
  }

  /** Look up a session's state (for tests and the hosted-tab link). */
  get(sessionId: string): SessionState | undefined { return this.bySessionId.get(sessionId)?.state; }
}
