import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDerived, closeTickets, createTicket, listTickets, listWaits, lock, readLock, releaseSession, unlock, writeRoster } from '../src/fleet/store';
import { callTool, TOOLS } from '../src/fleet/mcp';
import { buildQueue, resolveAgent, type QSession } from '../src/core/queue';

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'out', 'fleet');
let dir: string;
beforeAll(() => { spawnSync(process.execPath, [path.join(ROOT, 'build.mjs')], { cwd: ROOT }); });
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ide-store-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
const env = () => ({ ...process.env, AGENT_IDE_FLEET_DIR: dir });

describe('locks', () => {
  it('first one gets it, the rest queue in order, unlock hands over to the next', () => {
    expect(lock(dir, 'Blender', 'A', 'install inn').granted).toBe(true);
    expect(lock(dir, 'blender', 'B', 'install hamlet')).toMatchObject({ granted: false, position: 1, holder: 'A', holderDoing: 'install inn' });
    expect(lock(dir, 'blender', 'C', 'x')).toMatchObject({ granted: false, position: 2 });
    expect(lock(dir, 'blender', 'B', 'again')).toMatchObject({ granted: false, position: 1 }); // asking again is safe
    expect(listWaits(dir).map((w) => w.session_id).sort()).toEqual(['B', 'C']);
    expect(unlock(dir, 'blender', 'A')).toEqual({ released: true, next: 'B' });
    const l = readLock(dir, 'blender')!;
    expect(l.holder).toBe('B');
    expect(l.doing).toBe('install hamlet');
    expect(l.queue.map((q) => q.session_id)).toEqual(['C']);
    expect(listWaits(dir).map((w) => w.session_id)).toEqual(['C']); // B's wait cleared on hand-over
    expect(unlock(dir, 'blender', 'C')).toEqual({ released: true, next: null }); // C leaves the line
    expect(unlock(dir, 'blender', 'B')).toEqual({ released: true, next: null });
    expect(readLock(dir, 'blender')!.holder).toBeNull();
    expect(unlock(dir, 'blender', 'Z').released).toBe(false);
  });
  it('force frees a stuck holder', () => {
    lock(dir, 'world', 'A', 'stamp');
    lock(dir, 'world', 'B', 'check');
    expect(unlock(dir, 'world', 'nobody', true).next).toBe('B');
  });
  it('six processes racing for one lock: one holder, everyone else in line exactly once', async () => {
    const runs = Array.from({ length: 6 }, (_, i) => new Promise<void>((resolve) => {
      const p = spawn(process.execPath, [path.join(OUT, 'cli.js'), 'lock', 'r', '--session', `S${i}`, '--doing', 'x'], { env: env(), stdio: 'ignore' });
      p.on('exit', () => resolve());
    }));
    await Promise.all(runs);
    const l = readLock(dir, 'r')!;
    const all = [l.holder, ...l.queue.map((q) => q.session_id)];
    expect(all).toHaveLength(6);
    expect(new Set(all).size).toBe(6);
    expect(fs.readdirSync(path.join(dir, 'locks')).filter((n) => n.includes('.mutex') || n.endsWith('.tmp'))).toEqual([]);
  }, 30_000);
});

describe('a session that ends', () => {
  it('gives its resources to the next in line and leaves every line', () => {
    lock(dir, 'a', 'X', 'x'); lock(dir, 'a', 'Y', 'y');
    lock(dir, 'b', 'Z', 'z'); lock(dir, 'b', 'X', 'x2');
    const r = releaseSession(dir, 'X');
    expect(r).toEqual([{ resource: 'a', held: true, next: 'Y' }, { resource: 'b', held: false, next: null }]);
    expect(readLock(dir, 'a')!.holder).toBe('Y');
    expect(readLock(dir, 'b')!.queue).toEqual([]);
    expect(listWaits(dir).map((w) => w.session_id)).not.toContain('X');
    expect(releaseSession(dir, 'X')).toEqual([]);
  });
});

describe('who', () => {
  it('lists the roster the app writes, marking the caller', () => {
    expect(callTool('who', {}, 'A', dir).content[0].text).toMatch(/not running/);
    writeRoster(dir, [
      { id: 'aaaaaaaa-1111', address: 'roads-agent', title: 'Roads', folder: 'C:/x', state: 'working', hosted: true, last_activity: 1 },
      { id: 'bbbbbbbb-2222', address: null, title: 'Rails', folder: 'C:/y', state: 'you', hosted: true, last_activity: 1 },
    ]);
    const t = callTool('who', {}, 'bbbbbbbb-2222', dir).content[0].text;
    expect(t).toMatch(/^2 sessions/);
    expect(t).toContain('aaaaaaaa  to: "roads-agent"  Roads  [working]  C:/x');
    expect(t).toContain('bbbbbbbb (you)  to: (unknown)  Rails');
  });
});

describe('rename tool', () => {
  it('writes the name file for the calling session', async () => {
    const { listNames } = await import('../src/fleet/store');
    expect(callTool('rename', { name: '  Solcruz   rails ' }, 'S9', dir).content[0].text).toMatch(/^Named "Solcruz rails"/);
    expect(listNames(dir)).toEqual([expect.objectContaining({ session_id: 'S9', name: 'Solcruz rails', claude: 'pending' })]);
    expect(callTool('rename', { name: 'a b c d e f g h' }, 'S9', dir).isError).toBe(true);
  });
});

describe('tags', () => {
  it('stores tags per session and who filters by one', async () => {
    const { setTags, listTags } = await import('../src/fleet/store');
    expect(setTags(dir, 'S1', [' Minecraft  builder ', 'minecraft builder', 'roads', ''])).toEqual(['Minecraft builder', 'roads']);
    expect(listTags(dir)).toEqual([expect.objectContaining({ session_id: 'S1', tags: ['Minecraft builder', 'roads'] })]);
    writeRoster(dir, [
      { id: 'aaaaaaaa-1', address: 'roads-a', title: 'Roads', folder: null, state: 'working', hosted: true, last_activity: 1, tags: ['Minecraft builder'] },
      { id: 'bbbbbbbb-2', address: 'quest-b', title: 'Quests', folder: null, state: 'finished', hosted: true, last_activity: 1, tags: ['story'] },
    ]);
    const t = callTool('who', { tag: 'minecraft BUILDER' }, 'bbbbbbbb-2', dir).content[0].text;
    expect(t).toMatch(/^1 sessions tagged "minecraft BUILDER"/);
    expect(t).toContain('to: "roads-a"  Roads  tags: Minecraft builder');
    expect(t).not.toContain('quest-b');
    expect(callTool('who', { tag: 'painters' }, 'bbbbbbbb-2', dir).content[0].text).toMatch(/No session has the tag "painters". Tags in use: "Minecraft builder", "story"/);
    expect(setTags(dir, 'S1', [])).toEqual([]);
    expect(listTags(dir)).toEqual([]);
  });
});

describe('tickets', () => {
  it('agents ask and close; the user can close too; derived closes are remembered', () => {
    const t = createTicket(dir, { session_id: 'A', kind: 'decision', title: 'Inn roof', question: 'Which?', options: ['a', 'b'] });
    createTicket(dir, { session_id: 'A', kind: 'review', title: 'Done', question: 'Look', options: [] });
    expect(listTickets(dir).filter((x) => x.status === 'open')).toHaveLength(2);
    expect(closeTickets(dir, 'A', 'user', t.id)).toEqual([t.id]);
    expect(closeTickets(dir, 'A', 'agent')).toHaveLength(1);
    expect(listTickets(dir).every((x) => x.status === 'closed')).toBe(true);
    closeDerived(dir, 'B', 'B:123', 'Should I?');
    expect(listTickets(dir).find((x) => x.derived_key === 'B:123')?.closed_by).toBe('user');
  });
});

describe('tag tool', () => {
  it('adds, removes and lists the calling session\'s own tags only', async () => {
    const { listTags } = await import('../src/fleet/store');
    expect(callTool('tag', {}, 'T1', dir).content[0].text).toBe('You have no tags.');
    expect(callTool('tag', { add: ['mc_listener', ' Builder '] }, 'T1', dir).content[0].text).toMatch(/^Your tags: mc_listener, Builder\./);
    callTool('tag', { add: ['x'] }, 'T2', dir);
    callTool('tag', { add: ['MC_LISTENER'] }, 'T1', dir); // duplicate ignoring case
    expect(listTags(dir).find((t) => t.session_id === 'T1')?.tags).toEqual(['mc_listener', 'Builder']);
    expect(callTool('tag', { remove: ['MC_listener'] }, 'T1', dir).content[0].text).toMatch(/^Your tags: Builder\./);
    expect(callTool('tag', {}, 'T1', dir).content[0].text).toBe('Your tags: Builder.');
    expect(listTags(dir).find((t) => t.session_id === 'T2')?.tags).toEqual(['x']);
    expect(callTool('tag', { remove: ['builder'] }, 'T1', dir).content[0].text).toMatch(/^You have no tags/);
    expect(listTags(dir).find((t) => t.session_id === 'T1')).toBeUndefined();
  });
});

describe('MCP tools', () => {
  it('lists the six tools', () => {
    expect(TOOLS.map((t) => t.name)).toEqual(['ask', 'close', 'rename', 'tag', 'who', 'wait_for', 'done_waiting', 'lock', 'unlock', 'keep_awake', 'allow_sleep', 'report', 'build_request', 'build_done', 'build_cancel', 'builders',
      'session_spawn', 'session_prompt', 'session_read', 'session_end']);
  });
  it('lock answers granted, or a place in line with the await command', () => {
    expect(callTool('lock', { resource: 'gradle', doing: 'tests' }, 'A', dir).content[0].text).toMatch(/^Granted/);
    const r = callTool('lock', { resource: 'gradle', doing: 'build' }, 'B', dir).content[0].text;
    expect(r).toMatch(/#1 in line/);
    expect(r).toMatch(/await gradle --session B/);
    expect(callTool('unlock', { resource: 'gradle' }, 'A', dir).content[0].text).toMatch(/went to session B/);
  });
  it('ask / close / wait_for / done_waiting, and errors', () => {
    expect(callTool('ask', { title: 'T', question: 'Q?', options: ['a. x', 'b. y'] }, 'A', dir).content[0].text).toMatch(/End your turn/);
    expect(listTickets(dir)[0]).toMatchObject({ session_id: 'A', title: 'T', options: ['a. x', 'b. y'], status: 'open' });
    expect(callTool('close', {}, 'A', dir).content[0].text).toMatch(/Closed/);
    callTool('wait_for', { agent: 'roads', why: 'the road plan' }, 'A', dir);
    expect(listWaits(dir)[0].on).toEqual({ type: 'agent', id: 'roads', why: 'the road plan' });
    expect(callTool('done_waiting', {}, 'A', dir).content[0].text).toBe('No longer waiting.');
    expect(callTool('ask', {}, 'A', dir).isError).toBe(true);
    expect(callTool('lock', { resource: 'x' }, '', dir).isError).toBe(true); // no --session
  });
});

describe('the built server and CLI', () => {
  it('speaks MCP over stdio', () => {
    const input = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'lock', arguments: { resource: 'server', doing: 'test' } } },
      { jsonrpc: '2.0', id: 4, method: 'nope' },
    ].map((m) => JSON.stringify(m)).join('\n') + '\n';
    const r = spawnSync(process.execPath, [path.join(OUT, 'mcp.js'), '--session', 'S1'], { input, env: env(), encoding: 'utf8' });
    const replies = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
    expect(replies.map((x) => x.id)).toEqual([1, 2, 3, 4]);
    expect(replies[0].result.protocolVersion).toBe('2025-06-18');
    expect(replies[1].result.tools).toHaveLength(20);
    expect(replies[2].result.content[0].text).toMatch(/^Granted/);
    expect(replies[3].error.code).toBe(-32601);
    expect(readLock(dir, 'server')!.holder).toBe('S1');
  });
  it('fleet await exits when the lock is handed over, and refuses a session not in line', async () => {
    lock(dir, 'res', 'A', 'a');
    lock(dir, 'res', 'B', 'b');
    const t0 = Date.now();
    const p = spawn(process.execPath, [path.join(OUT, 'cli.js'), 'await', 'res', '--session', 'B'], { env: env() });
    let text = '';
    p.stdout.on('data', (d) => { text += d; });
    setTimeout(() => unlock(dir, 'res', 'A'), 1500);
    const code = await new Promise<number>((resolve) => p.on('exit', (c) => resolve(c ?? -1)));
    expect(code).toBe(0);
    expect(text).toMatch(/is yours now/);
    expect(Date.now() - t0).toBeGreaterThan(1400);
    expect(spawnSync(process.execPath, [path.join(OUT, 'cli.js'), 'await', 'res', '--session', 'Z'], { env: env() }).status).toBe(2);
  }, 20_000);
});

describe('queue', () => {
  const S = (id: string, status: string): QSession => ({ id, name: id, aliases: [], status });
  const W = (session_id: string, on: object) => ({ session_id, since: 1, on }) as never;
  const L = (resource: string, holder: string | null, queue: string[] = []) => ({ resource, holder, since: 1, doing: 'd', queue: queue.map((q) => ({ session_id: q, since: 1, wants: 'w' })) });

  it('follows waits to the root; blocked when the root waits on the user', () => {
    const q = buildQueue([S('atlas', 'other'), S('map', 'you'), S('rails', 'other'), S('roads', 'working')],
      [W('atlas', { type: 'agent', id: 'map', why: 'map v32' }), W('rails', { type: 'agent', id: 'roads', why: 'road plan' })], []);
    const atlas = q.chains.find((c) => c.from === 'atlas')!;
    expect(atlas.verdict).toBe('you');
    expect(atlas.steps.map((s) => (s as { name: string }).name)).toEqual(['atlas', 'map']);
    expect(q.chains.find((c) => c.from === 'rails')!.verdict).toBe('moving');
    expect([...q.blocked]).toEqual(['atlas']);
    expect(q.chains[0].from).toBe('atlas'); // blocked lines first
  });
  it('through a resource to its holder; a stalled holder makes the line stuck', () => {
    const q = buildQueue([S('hamlets', 'other'), S('kitbash', 'stalled')], [W('hamlets', { type: 'resource', id: 'blender' })], [L('blender', 'kitbash', ['hamlets'])]);
    expect(q.chains[0].verdict).toBe('stalled');
    expect(q.resources[0]).toMatchObject({ key: 'blender', stuck: true });
    expect(q.resources[0].queue[0]).toMatchObject({ pos: 1, name: 'hamlets' });
  });
  it('loops are deadlocks; a working holder keeps it moving; a finished holder is stuck', () => {
    const dl = buildQueue([S('a', 'other'), S('b', 'other')], [W('a', { type: 'agent', id: 'b', why: 'x' }), W('b', { type: 'agent', id: 'a', why: 'y' })], []);
    expect(dl.chains.every((c) => c.verdict === 'deadlock')).toBe(true);
    const mv = buildQueue([S('a', 'other'), S('b', 'working')], [W('a', { type: 'resource', id: 'r' })], [L('r', 'b', ['a'])]);
    expect(mv.chains[0].verdict).toBe('moving');
    expect(mv.resources[0].stuck).toBe(false);
    const gone = buildQueue([S('a', 'other'), S('b', 'finished')], [W('a', { type: 'resource', id: 'r' })], [L('r', 'b', ['a'])]);
    expect(gone.chains[0].verdict).toBe('gone');
    expect(gone.resources[0].stuck).toBe(true);
  });
  it('resolves agents by id, id prefix, name or alias', () => {
    const ss = [{ id: '3e944127-f260', name: 'Tea or coffee', aliases: ['roads'], status: 'working' }];
    expect(resolveAgent(ss, '3e944127')?.id).toBe('3e944127-f260');
    expect(resolveAgent(ss, 'ROADS')?.id).toBe('3e944127-f260');
    expect(resolveAgent(ss, 'tea or coffee')?.id).toBe('3e944127-f260');
    expect(resolveAgent(ss, 'nobody')).toBeNull();
  });
});

describe('Claude Code session registry', () => {
  it('reads names from <pid>.json, never the key files, newest per session', async () => {
    const { readClaudeSessions } = await import('../src/core/claudeSessions');
    const { shortName } = await import('../src/core/shortName');
    const reg = path.join(dir, 'sessions');
    fs.mkdirSync(reg, { recursive: true });
    fs.writeFileSync(path.join(reg, '100.json'), JSON.stringify({ pid: 100, sessionId: 'S1', name: 'envtest-6e', nameSource: 'derived', status: 'idle', updatedAt: 1 }));
    fs.writeFileSync(path.join(reg, '200.json'), JSON.stringify({ pid: 200, sessionId: 'S1', name: 'alpha-test', nameSource: 'user', status: 'busy', updatedAt: 2 }));
    fs.writeFileSync(path.join(reg, '200.abc.key'), 'secret');
    const m = readClaudeSessions(reg);
    expect(m.get('S1')).toMatchObject({ name: 'alpha-test', nameSource: 'user', pid: 200 });
    expect(shortName('Fix terminal colours in Intern Wrangler', new Set())).toBe('fix-terminal-colours');
    expect(shortName('Fix terminal colours', new Set(['fix-terminal-colours']))).toBe('fix-terminal-colours-2');
    expect(shortName('Ünïcode — only?', new Set())).toBe('unicode-only');
  });
});

describe('/clear', () => {
  const ev = (event: string, session_id: string, ts: number, x: Record<string, unknown> = {}) => ({ event, session_id, ts, claude_pid: 2888, claude_started: 100, ...x });
  it('links the session that /clear ended to the one it started in the same process', async () => {
    const { ClearChain } = await import('../src/core/clears');
    const c = new ClearChain();
    expect(c.feed(ev('SessionEnd', 'A', 1000, { reason: 'clear' }))).toBe(false);
    expect(c.feed(ev('SessionStart', 'B', 1150, { source: 'clear' }))).toBe(true);
    c.feed(ev('SessionEnd', 'B', 5000, { reason: 'clear' }));
    c.feed(ev('SessionStart', 'C', 5100, { source: 'clear' }));
    expect(c.current('A')).toBe('C');
    expect(c.current('X')).toBe('X');
    // Another process, a plain exit, or a start long after: no link
    c.feed(ev('SessionEnd', 'D', 9000, { reason: 'clear' }));
    expect(c.feed(ev('SessionStart', 'E', 9100, { source: 'clear', claude_pid: 1 }))).toBe(false);
    c.feed(ev('SessionEnd', 'F', 9000, { reason: 'prompt_input_exit' }));
    expect(c.feed(ev('SessionStart', 'G', 9100, { source: 'clear' }))).toBe(false);
    c.feed(ev('SessionEnd', 'H', 10_000, { reason: 'clear' }));
    expect(c.feed(ev('SessionStart', 'I', 60_000, { source: 'clear' }))).toBe(false);
  });
  it('the MCP server acts as the session running in its process now', async () => {
    const { writeSuccessors } = await import('../src/core/clearsFile');
    const { listNames } = await import('../src/fleet/store');
    writeSuccessors(dir, new Map([['OLD', 'NEW']]));
    callTool('rename', { name: 'todo rework' }, 'OLD', dir);
    expect(listNames(dir).map((n) => n.session_id)).toEqual(['NEW']);
  });
});
