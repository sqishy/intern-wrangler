import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FleetWatcher, type Snapshot } from '../src/core/fleetWatcher';

let root: string;
let w: FleetWatcher | null = null;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ide-fleet-')); });
afterEach(() => { w?.stop(); w = null; fs.rmSync(root, { recursive: true, force: true }); });

const now = () => new Date().toISOString();
const userLine = (t: string) => JSON.stringify({ parentUuid: null, isSidechain: false, type: 'user', message: { role: 'user', content: t }, timestamp: now(), cwd: 'C:/x/demo' });
const endLine = (t: string) => JSON.stringify({ parentUuid: 'p', isSidechain: false, type: 'assistant', message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: t }], stop_reason: 'end_turn' }, timestamp: now(), cwd: 'C:/x/demo' });

function nextSnapshot(watcher: FleetWatcher, pred: (s: Snapshot) => boolean, ms = 4000): Promise<Snapshot> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    const on = (s: Snapshot) => { if (pred(s)) { clearTimeout(timer); watcher.off('snapshot', on); resolve(s); } };
    watcher.on('snapshot', on);
  });
}

describe('FleetWatcher', () => {
  it('finds sessions, follows appended lines, and merges hook events', async () => {
    const projects = path.join(root, 'projects');
    const proj = path.join(projects, 'C--x-demo');
    fs.mkdirSync(proj, { recursive: true });
    fs.mkdirSync(path.join(proj, 'S1', 'subagents'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'S1', 'subagents', 'agent-a.jsonl'), userLine('sub') + '\n');
    const f = path.join(proj, 'S1.jsonl');
    fs.writeFileSync(f, userLine('go') + '\n');
    const old = path.join(proj, 'OLD.jsonl');
    fs.writeFileSync(old, userLine('ancient') + '\n');
    const twoDaysAgo = new Date(Date.now() - 48 * 3600_000);
    fs.utimesSync(old, twoDaysAgo, twoDaysAgo);
    const events = path.join(root, 'fleet', 'events.jsonl');
    const statusDir = path.join(root, 'fleet', 'status');

    w = new FleetWatcher({ projectsDir: projects, eventsFile: events, statusDir, fleetDir: path.join(root, 'fleet'), activeWithinMs: 24 * 3600_000, stalledAfterMs: 600_000, rescanMs: 500, debounceMs: 20 });
    const first = nextSnapshot(w, (s) => s.sessions.length > 0);
    w.start();
    let snap = await first;
    expect(snap.sessions.map((s) => s.sessionId)).toEqual(['S1']);
    expect(snap.sessions[0].status).toBe('working');
    expect(snap.sessions[0].project).toBe('demo');

    const asked = nextSnapshot(w, (s) => s.tickets.length === 1);
    fs.appendFileSync(f, endLine('Should I commit it?') + '\n');
    snap = await asked;
    expect(snap.sessions[0].status).toBe('you');
    expect(snap.tickets[0].title).toBe('Should I commit it?');

    // A hook event for the session (the fleet folder appears only now; the rescan picks it up).
    const working = nextSnapshot(w, (s) => s.sessions[0]?.status === 'working');
    fs.mkdirSync(path.dirname(events), { recursive: true });
    fs.appendFileSync(events, JSON.stringify({ ts: Date.now() + 1000, event: 'UserPromptSubmit', session_id: 'S1' }) + '\n');
    snap = await working;
    expect(snap.tickets).toEqual([]);

    // A status-line snapshot gives the exact context figure and the account limits.
    const withCtx = nextSnapshot(w, (s) => s.sessions[0]?.context?.source === 'statusline');
    fs.mkdirSync(statusDir, { recursive: true });
    fs.writeFileSync(path.join(statusDir, 'S1.json'), JSON.stringify({ ts: Date.now() + 5000, session_id: 'S1',
      context_window: { context_window_size: 1000000, used_percentage: 75, current_usage: { input_tokens: 750000 } },
      rate_limits: { seven_day: { used_percentage: 80, resets_at: Math.floor(Date.now() / 1000) + 86400 } } }));
    snap = await withCtx;
    expect(snap.sessions[0].context!.pct).toBe(75);
    expect(snap.sessions[0].contextLevel).toBe('red');
    expect(snap.limits.map((l) => [l.label, l.pct])).toEqual([['Week', 80]]);

    // The claude process: alive while pidAlive says so; when it dies the session has ended and its question goes.
    w.stop();
    let alive = true;
    const w2 = new FleetWatcher({ ...w.opts, pidAlive: () => alive });
    w = w2;
    fs.appendFileSync(events, JSON.stringify({ ts: Date.now() + 9000, event: 'Stop', session_id: 'S1', claude_pid: 4242, claude_started: 1, last_assistant_message: 'Tea or coffee?' }) + '\n');
    const live = nextSnapshot(w2, (s) => s.sessions[0]?.liveness === 'alive');
    w2.start();
    snap = await live;
    expect(snap.tickets).toHaveLength(1);
    alive = false;
    const dead = nextSnapshot(w2, (s) => s.sessions[0]?.liveness === 'dead');
    w2.rescan();
    snap = await dead;
    expect(snap.sessions[0].status).toBe('ended');
    expect(snap.tickets).toEqual([]);
  });
});

describe('session names', () => {
  it('shows his name over Claude Code title, and lets a later /rename in the session win', async () => {
    const { setName, markNameSynced, listNames } = await import('../src/fleet/store');
    const projects = path.join(root, 'projects');
    const proj = path.join(projects, 'C--x-demo');
    fs.mkdirSync(proj, { recursive: true });
    const f = path.join(proj, 'S1.jsonl');
    const title = (t: string) => JSON.stringify({ type: 'custom-title', customTitle: t, sessionId: 'S1' });
    fs.writeFileSync(f, userLine('go') + '\n' + title('claude-name') + '\n');
    const fleet = path.join(root, 'fleet');
    w = new FleetWatcher({ projectsDir: projects, eventsFile: path.join(fleet, 'events.jsonl'), statusDir: path.join(fleet, 'status'), fleetDir: fleet, activeWithinMs: 24 * 3600_000, stalledAfterMs: 600_000, rescanMs: 500, debounceMs: 20 });
    const first = nextSnapshot(w, (s) => s.sessions.length > 0);
    w.start();
    expect((await first).sessions[0].title).toBe('claude-name');

    const named = nextSnapshot(w, (s) => s.sessions[0]?.title === 'Mine');
    setName(fleet, 'S1', '  Mine \n', 'claude-name');
    let snap = await named;
    expect(snap.sessions[0].claudeTitle).toBe('claude-name');
    expect(snap.names).toEqual([{ sessionId: 'S1', name: 'Mine', pending: true }]);

    // The app's /rename lands: Claude Code's title becomes his name; still his.
    markNameSynced(fleet, 'S1', 'Mine');
    fs.appendFileSync(f, title('Mine') + '\n');
    snap = await nextSnapshot(w, (s) => s.names[0]?.pending === false && s.sessions[0]?.claudeTitle === 'Mine');
    expect(snap.sessions[0].title).toBe('Mine');

    // He renames it in the session itself: Claude Code's newer title wins and his entry goes.
    const other = nextSnapshot(w, (s) => s.sessions[0]?.title === 'typed-in-claude');
    fs.appendFileSync(f, title('typed-in-claude') + '\n');
    snap = await other;
    expect(snap.names).toEqual([]);
    expect(listNames(fleet)).toEqual([]);
  });
});

describe('only the app\'s own sessions', () => {
  it('reads and lists sessions started in the app, /clear successors included; never others', async () => {
    const projects = path.join(root, 'projects');
    const proj = path.join(projects, 'C--x-demo');
    fs.mkdirSync(proj, { recursive: true });
    const ids = ['TAB', 'CLEARED', 'OUTSIDE', 'MOVED', 'GONE'];
    for (const id of ids) fs.writeFileSync(path.join(proj, `${id}.jsonl`), userLine('go') + '\n' + endLine('Tea or coffee?') + '\n');
    const fleet = path.join(root, 'fleet');
    fs.mkdirSync(fleet, { recursive: true });
    fs.writeFileSync(path.join(fleet, 'successors.json'), JSON.stringify({ FIRST: 'CLEARED' })); // cleared in an earlier run of the app
    const ours = new Set(['TAB', 'FIRST', 'MOVED', 'GONE']);
    w = new FleetWatcher({ projectsDir: projects, eventsFile: path.join(fleet, 'events.jsonl'), statusDir: path.join(fleet, 'status'), fleetDir: fleet,
      activeWithinMs: 24 * 3600_000, stalledAfterMs: 600_000, rescanMs: 500, debounceMs: 20,
      isAppSession: (id) => ours.has(id), hosted: () => ['TAB', 'FIRST'],
      claudeProcesses: () => [{ pid: 1, cmd: 'claude.exe --resume MOVED' }, { pid: 2, cmd: 'claude.exe' }] });
    const first = nextSnapshot(w, (s) => s.sessions.length > 0);
    w.start();
    const snap = await first;
    // MOVED runs in another terminal now: left out. GONE has ended: kept as ended, so its locks are released.
    expect(Object.fromEntries(snap.sessions.map((s) => [s.sessionId, s.status]))).toEqual({ TAB: 'you', CLEARED: 'you', GONE: 'ended' });
    expect(snap.tickets.map((t) => t.sessionId).sort()).toEqual(['CLEARED', 'TAB']);
    expect(w.get('OUTSIDE')).toBeUndefined();
    // New activity outside is not picked up either; a session started in the app later is.
    ours.add('NEW');
    fs.appendFileSync(path.join(proj, 'OUTSIDE.jsonl'), userLine('more') + '\n');
    fs.writeFileSync(path.join(proj, 'NEW.jsonl'), userLine('go') + '\n');
    await new Promise((r) => setTimeout(r, 700));
    expect(w.get('OUTSIDE')).toBeUndefined();
    expect(w.get('NEW')).toBeDefined();
  });
});

describe('test sessions', () => {
  it('are left out unless shown, by folder or by the hook marker', async () => {
    const projects = path.join(root, 'projects');
    const proj = path.join(projects, 'C--x');
    fs.mkdirSync(proj, { recursive: true });
    const line = (cwd: string, t: string) => JSON.stringify({ parentUuid: null, isSidechain: false, type: 'user', message: { role: 'user', content: t }, timestamp: now(), cwd });
    fs.writeFileSync(path.join(proj, 'REAL.jsonl'), line('C:/work/real', 'go') + '\n');
    fs.writeFileSync(path.join(proj, 'SCR.jsonl'), line('C:/repo/scratch/envtest', 'go') + '\n');
    fs.writeFileSync(path.join(proj, 'MARK.jsonl'), line('C:/work/other', 'go') + '\n');
    const fleet = path.join(root, 'fleet');
    fs.mkdirSync(fleet, { recursive: true });
    fs.writeFileSync(path.join(fleet, 'events.jsonl'), JSON.stringify({ ts: Date.now(), event: 'SessionStart', session_id: 'MARK', test: true }) + '\n');
    const opts = { projectsDir: projects, eventsFile: path.join(fleet, 'events.jsonl'), statusDir: path.join(fleet, 'status'), fleetDir: fleet, activeWithinMs: 24 * 3600_000, stalledAfterMs: 600_000, rescanMs: 500, debounceMs: 20, testFolders: ['C:/Repo/scratch/'] };
    w = new FleetWatcher(opts);
    const first = nextSnapshot(w, (s) => s.sessions.length > 0);
    w.start();
    expect((await first).sessions.map((s) => s.sessionId)).toEqual(['REAL']);
    w.stop();
    w = new FleetWatcher({ ...opts, showTestSessions: true });
    const all = nextSnapshot(w, (s) => s.sessions.length === 3);
    w.start();
    expect((await all).sessions.map((s) => s.sessionId).sort()).toEqual(['MARK', 'REAL', 'SCR']);
  });
});
