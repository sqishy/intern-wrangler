import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { listNames, listTags, writeRoster, listWaits, type RosterEntry } from '../src/fleet/store';
import { addSpawned, fromHeader, lastMessages, listSpawned, MAX_PER_PARENT, submitRequest, takeRequests } from '../src/fleet/sessions';
import { callSessionTool } from '../src/fleet/mcp';
import { handle, processRequests, type ApiSession, type ApiTab, type SessionApiDeps } from '../src/main/sessionApi';

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'out', 'fleet', 'cli.js');
const PARENT = 'aaaaaaaa-0000-0000-0000-000000000001';
let dir: string;
beforeAll(() => { spawnSync(process.execPath, [path.join(ROOT, 'build.mjs')], { cwd: ROOT }); });
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ide-sapi-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

/** A fake app: tabs it started, what was typed, the sessions' states. */
function fakeApp() {
  const tabs: ApiTab[] = [{ id: 'tab-p', sessionId: PARENT, alive: true }];
  const sessions: ApiSession[] = [{ sessionId: PARENT, title: 'Manager', status: 'working' }];
  const typed: { tab: string; text: string }[] = [];
  const spawns: { cwd: string; extraArgs: string[] }[] = [];
  let n = 0;
  const deps: SessionApiDeps = {
    dir,
    spawn: async (o) => {
      spawns.push(o);
      const t = { id: `tab-${++n}`, sessionId: `bbbbbbb${n}-0000-0000-0000-00000000000${n}`, alive: true };
      tabs.push(t);
      sessions.push({ sessionId: t.sessionId, title: `child ${n}`, status: 'working' });
      return t;
    },
    send: (id, text) => { typed.push({ tab: id, text }); return true; },
    kill: (id) => { const t = tabs.find((x) => x.id === id); if (t) t.alive = false; },
    tabs: () => tabs,
    sessions: () => sessions,
    log: () => {},
  };
  return { deps, tabs, sessions, typed, spawns };
}
const req = (op: 'spawn' | 'prompt' | 'end', args: Record<string, string>, from = PARENT) => ({ id: 'x', from, op, args, at: Date.now() });

describe('session API: the app side', () => {
  it('spawn starts a tab with the brief as its first prompt, names and tags it, and records the parent', async () => {
    const a = fakeApp();
    const r = await handle(a.deps, req('spawn', { name: 'Halcyra builder', cwd: dir, prompt: '-starts with a dash\nline two', model: 'sonnet' }));
    expect(r.ok).toBe(true);
    expect(a.spawns[0].cwd).toBe(dir);
    expect(a.spawns[0].extraArgs.slice(0, 2)).toEqual(['--model', 'sonnet']);
    expect(a.spawns[0].extraArgs[2]).toBe(`${fromHeader('Manager', PARENT)}\n-starts with a dash\nline two`);
    expect(listNames(dir).find((x) => x.session_id === r.session)?.name).toBe('Halcyra builder');
    expect(listTags(dir).find((x) => x.session_id === r.session)?.tags).toEqual(['spawned']);
    expect(listSpawned(dir)).toMatchObject([{ child: r.session, parent: PARENT, name: 'Halcyra builder' }]);
  });
  it('refuses a missing folder, a bad model, and more than the per-session limit', async () => {
    const a = fakeApp();
    expect((await handle(a.deps, req('spawn', { name: 'x', cwd: path.join(dir, 'nope'), prompt: 'p' }))).ok).toBe(false);
    expect((await handle(a.deps, req('spawn', { name: 'x', cwd: dir, prompt: 'p', model: 'opus; rm -rf' }))).ok).toBe(false);
    for (let i = 0; i < MAX_PER_PARENT; i++) expect((await handle(a.deps, req('spawn', { name: `w${i}`, cwd: dir, prompt: 'p' }))).ok).toBe(true);
    const over = await handle(a.deps, req('spawn', { name: 'one more', cwd: dir, prompt: 'p' }));
    expect(over.ok).toBe(false);
    expect(over.message).toMatch(/beta limit/);
    a.tabs[1].alive = false; // one ended: room again
    expect((await handle(a.deps, req('spawn', { name: 'again', cwd: dir, prompt: 'p' }))).ok).toBe(true);
  });
  it('prompt: only to its own children, only between turns, never while it waits on the user', async () => {
    const a = fakeApp();
    const child = (await handle(a.deps, req('spawn', { name: 'w', cwd: dir, prompt: 'p' }))).session!;
    const c = a.sessions.find((s) => s.sessionId === child)!;
    expect((await handle(a.deps, req('prompt', { session: child.slice(0, 8), text: 'more' }))).message).toMatch(/still working/);
    c.status = 'you';
    expect((await handle(a.deps, req('prompt', { session: child.slice(0, 8), text: 'more' }))).message).toMatch(/only the user/);
    c.status = 'finished';
    expect((await handle(a.deps, req('prompt', { session: child.slice(0, 8), text: 'more' }, 'cccccccc-0000-0000-0000-000000000000'))).message).toMatch(/not started by you/);
    const ok = await handle(a.deps, req('prompt', { session: child.slice(0, 8), text: 'more' }));
    expect(ok.ok).toBe(true);
    expect(a.typed).toEqual([{ tab: 'tab-1', text: `${fromHeader('Manager', PARENT)}\nmore` }]);
    expect((await handle(a.deps, req('prompt', { session: PARENT.slice(0, 8), text: 'x' }))).ok).toBe(false); // itself: not its child
  });
  it('end closes only its own children', async () => {
    const a = fakeApp();
    const child = (await handle(a.deps, req('spawn', { name: 'w', cwd: dir, prompt: 'p' }))).session!;
    expect((await handle(a.deps, req('end', { session: child.slice(0, 8) }, 'cccccccc-0000-0000-0000-000000000000'))).ok).toBe(false);
    expect((await handle(a.deps, req('end', { session: child.slice(0, 8) }))).ok).toBe(true);
    expect(a.tabs.find((t) => t.sessionId === child)!.alive).toBe(false);
  });
});

describe('session API: requests between a session and the app', () => {
  it('the tool waits for the app to carry the request out', async () => {
    const a = fakeApp();
    const loop = setInterval(() => { void processRequests(a.deps); }, 50);
    try {
      const r = await callSessionTool('session_spawn', { name: 'Halcyra builder', cwd: dir, prompt: 'Build it.' }, PARENT, dir);
      expect(r.isError).toBeUndefined();
      const t = r.content[0].text;
      expect(t).toMatch(/Started "Halcyra builder" \(bbbbbbb1\)/);
      expect(t).toMatch(/await-session bbbbbbb1 --since \d+ --session aaaaaaaa-/);
    } finally { clearInterval(loop); }
    expect(fs.readdirSync(path.join(dir, 'requests'))).toEqual([]);
  });
  it('with no app the request is withdrawn and nothing is done later', async () => {
    const res = (await import('../src/fleet/sessions')).awaitResult;
    const r = submitRequest(dir, PARENT, 'spawn', { name: 'x', cwd: dir, prompt: 'p' });
    expect(await res(dir, r.id, 300)).toBeNull();
    expect(takeRequests(dir)).toEqual([]);
  });
  it('stale requests are dropped', () => {
    submitRequest(dir, PARENT, 'end', { session: 'x' });
    expect(takeRequests(dir, Date.now() + 120_000)).toEqual([]);
  });
});

describe('session API: reading and waiting', () => {
  it('lastMessages takes the assistant text, skipping tool calls and sidechains', () => {
    const f = path.join(dir, 't.jsonl');
    const line = (o: unknown) => JSON.stringify(o);
    fs.writeFileSync(f, [
      line({ type: 'user', message: { content: 'go' } }),
      line({ type: 'assistant', message: { content: [{ type: 'text', text: 'first' }] } }),
      line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } }),
      line({ type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'subagent' }] } }),
      line({ type: 'assistant', message: { content: [{ type: 'text', text: 'second' }, { type: 'text', text: 'more' }] } }),
      '{"type":"assistant", half',
    ].join('\n'));
    expect(lastMessages(f, 1)).toEqual(['second\nmore']);
    expect(lastMessages(f, 5)).toEqual(['first', 'second\nmore']);
  });
  it('await-session exits when the child is done after --since, and shows the waiter meanwhile', async () => {
    const child = 'bbbbbbb1-0000-0000-0000-000000000001';
    const entry = (state: string, last: number): RosterEntry => ({ id: child, address: null, title: 'Halcyra builder', folder: dir, state, hosted: true, last_activity: last });
    const since = Date.now();
    writeRoster(dir, [entry('finished', since - 5000)]); // its old turn: not done yet
    const p = spawn(process.execPath, [CLI, 'await-session', 'bbbbbbb1', '--since', String(since), '--session', PARENT], { env: { ...process.env, AGENT_IDE_FLEET_DIR: dir } });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    const code = new Promise<number | null>((r) => p.on('exit', r));
    await new Promise((r) => setTimeout(r, 1500));
    expect(listWaits(dir).map((w) => w.session_id)).toEqual([PARENT]);
    writeRoster(dir, [entry('working', since + 100)]);
    await new Promise((r) => setTimeout(r, 2500));
    writeRoster(dir, [entry('finished', since + 900)]);
    expect(await code).toBe(0);
    expect(out).toMatch(/Halcyra builder \(bbbbbbb1\) is done/);
    expect(listWaits(dir)).toEqual([]);
  }, 20_000);
  it('await-session reports a child that ended', async () => {
    const child = 'bbbbbbb1-0000-0000-0000-000000000001';
    writeRoster(dir, [{ id: child, address: null, title: 'w', folder: dir, state: 'working', hosted: true, last_activity: Date.now() }]);
    const p = spawn(process.execPath, [CLI, 'await-session', 'bbbbbbb1', '--since', String(Date.now())], { env: { ...process.env, AGENT_IDE_FLEET_DIR: dir } });
    const code = new Promise<number | null>((r) => p.on('exit', r));
    await new Promise((r) => setTimeout(r, 1000));
    writeRoster(dir, []);
    expect(await code).toBe(6);
  }, 20_000);
  it('addSpawned keeps one entry per child', () => {
    addSpawned(dir, { child: 'c', parent: 'p1', name: 'a', at: 1 });
    addSpawned(dir, { child: 'c', parent: 'p2', name: 'b', at: 2 });
    expect(listSpawned(dir)).toEqual([{ child: 'c', parent: 'p2', name: 'b', at: 2 }]);
  });
});
