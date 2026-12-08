import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bumpBuild, cancelBuild, finishBuild, lineOrder, readBuilders, releaseBuilds, requestBuild, setLimits, tickBuilders } from '../src/fleet/builders';
import { closeTickets, listTickets } from '../src/fleet/store';
import { callTool } from '../src/fleet/mcp';

const ROOT = path.resolve(__dirname, '..');
let dir: string;
let page: string;
beforeAll(() => { spawnSync(process.execPath, [path.join(ROOT, 'build.mjs')], { cwd: ROOT }); });
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ide-builders-'));
  page = path.join(dir, 'review.html');
  fs.writeFileSync(page, '<html></html>');
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const states = () => Object.fromEntries(readBuilders(dir).jobs.map((j) => [j.what, j.state]));
const line = () => lineOrder(readBuilders(dir)).map((j) => j.what);
const req = (s: string, what: string, pri = false) => requestBuild(dir, s, what, pri, pri ? 'urgent' : '');
/** Finish the running job called `what` with no review, and say which job started in its place. */
const done = (what: string) => {
  const before = new Set(readBuilders(dir).jobs.filter((j) => j.state === 'running').map((j) => j.id));
  const r = finishBuild(dir, readBuilders(dir).jobs.find((j) => j.what === what)!.id, { noReview: true });
  expect(r.ok).toBe(true);
  return readBuilders(dir).jobs.filter((j) => j.state === 'running' && !before.has(j.id)).map((j) => j.what);
};

describe('builder limit', () => {
  it('starts at 4 builders and a review backlog of 8; grants up to the limit, then queues', () => {
    expect(readBuilders(dir)).toMatchObject({ limit: 4, review_limit: 8 });
    for (const n of [1, 2, 3, 4]) expect(req('A', `a${n}`).granted).toBe(true);
    expect(req('A', 'a5')).toMatchObject({ granted: false, position: 1, running: 4, limit: 4, paused: 'limit' });
  });

  it('his example: A queues four, B one later: A B A A A', () => {
    setLimits(dir, { limit: 1 });
    req('C', 'c1'); // someone else holds the slot
    for (const n of [1, 2, 3, 4]) req('A', `a${n}`);
    req('B', 'b1');
    expect(line()).toEqual(['a1', 'b1', 'a2', 'a3', 'a4']);
    const order: string[] = [];
    let cur = 'c1';
    for (let i = 0; i < 5; i++) { [cur] = done(cur); order.push(cur); }
    expect(order).toEqual(['a1', 'b1', 'a2', 'a3', 'a4']);
  });

  it('a session with nothing running goes ahead of one that has builds running', () => {
    setLimits(dir, { limit: 2 });
    req('A', 'a1'); req('A', 'a2'); req('A', 'a3'); req('A', 'a4');
    req('B', 'b1');
    expect(line()).toEqual(['b1', 'a3', 'a4']);
    expect(done('a1')).toEqual(['b1']);
  });

  it('B adding jobs one at a time does not starve A', () => {
    setLimits(dir, { limit: 1 });
    req('A', 'a1'); req('A', 'a2'); req('A', 'a3');
    req('B', 'b1');
    expect(done('a1')).toEqual(['b1']); // neither has a build running; A started one more recently
    req('B', 'b2');
    expect(done('b1')).toEqual(['a2']);
    req('B', 'b3');
    expect(done('a2')).toEqual(['b2']);
    expect(done('b2')).toEqual(['a3']);
  });

  it('priority goes to the front; the user can bump a queued job', () => {
    setLimits(dir, { limit: 1 });
    req('A', 'a1'); req('A', 'a2'); req('B', 'b1');
    const p = req('C', 'c-urgent', true);
    expect(p.position).toBe(1);
    expect(line()[0]).toBe('c-urgent');
    expect(bumpBuild(dir, readBuilders(dir).jobs.find((j) => j.what === 'a2')!.id)).toBe(true);
    expect(line().slice(0, 2)).toEqual(['c-urgent', 'a2']); // first come first served among priority jobs
  });

  it('lowering the limit stops nothing; raising it starts waiting jobs', () => {
    for (const n of [1, 2, 3, 4, 5, 6]) req('A', `a${n}`);
    setLimits(dir, { limit: 2 });
    expect(Object.values(states()).filter((s) => s === 'running')).toHaveLength(4);
    expect(done('a1')).toEqual([]); // 3 running, limit 2: nothing starts
    expect(done('a2')).toEqual([]);
    expect(done('a3')).toEqual(['a5']); // 1 running: room again
    setLimits(dir, { limit: 3 });
    expect(states().a6).toBe('running');
  });

  it('build_done needs an HTML review page, makes a review ticket, and the backlog pauses new starts until it is closed', () => {
    setLimits(dir, { limit: 1, review_limit: 1 });
    const a = req('A', 'a1').job.id;
    const b = req('B', 'b1').job.id;
    expect(finishBuild(dir, a, {})).toMatchObject({ ok: false });
    expect(finishBuild(dir, a, { page: path.join(dir, 'pictures') })).toMatchObject({ ok: false });
    expect(finishBuild(dir, a, { page: path.join(dir, 'missing.html') })).toMatchObject({ ok: false });
    expect(finishBuild(dir, b, { page })).toMatchObject({ ok: false }); // still in line
    const r = finishBuild(dir, a, { page, question: 'Which roof?' });
    expect(r).toMatchObject({ ok: true, started: [] }); // one review waiting = the backlog: b1 does not start
    const t = listTickets(dir)[0];
    expect(t).toMatchObject({ session_id: 'A', kind: 'review', status: 'open' });
    expect(t.question).toContain('Which roof?');
    expect(t.question).toContain(page.replace(/\\/g, '/'));
    expect(states()).toEqual({ a1: 'review', b1: 'queued' });
    closeTickets(dir, 'A', 'agent', t.id); // he reviewed; the session closed its ticket
    tickBuilders(dir);
    expect(states()).toEqual({ b1: 'running' });
  });

  it('with the review backlog off, builds keep starting', () => {
    setLimits(dir, { limit: 1, review_limit: null });
    const a = req('A', 'a1').job.id;
    req('A', 'a2');
    expect(finishBuild(dir, a, { page })).toMatchObject({ ok: true });
    expect(states()).toEqual({ a1: 'review', a2: 'running' });
  });

  it('cancel leaves the line or gives up the slot; an ended session is taken off', () => {
    setLimits(dir, { limit: 1 });
    const a = req('A', 'a1').job.id;
    const a2 = req('A', 'a2').job.id;
    req('B', 'b1');
    expect(cancelBuild(dir, a2)?.state).toBe('queued');
    expect(cancelBuild(dir, a)?.state).toBe('running');
    expect(states()).toEqual({ b1: 'running' });
    expect(releaseBuilds(dir, 'B')).toHaveLength(1);
    expect(readBuilders(dir).jobs).toEqual([]);
    expect(cancelBuild(dir, 'b-nope')).toBeNull();
  });

  it('the tools: request, queue with the await command, limits, done', () => {
    const say = (name: string, a: Record<string, unknown>, s = 'A') => callTool(name, a, s, dir).content[0].text;
    expect(say('builders', { limit: 1, review_backlog: 'off' })).toContain('0 of 1 running');
    expect(readBuilders(dir).review_limit).toBeNull();
    const g = say('build_request', { what: 'inn' });
    expect(g).toContain('Granted');
    const id = /b-[a-z0-9]+-[0-9a-f]+/.exec(g)![0];
    const q = say('build_request', { what: 'well' }, 'B');
    expect(q).toContain('#1 in line');
    expect(q).toContain('await-build');
    expect(say('build_done', { job: id })).toContain('Not done');
    expect(say('build_done', { job: id, page })).toContain('Slot freed');
    expect(say('builders', {})).toMatch(/running\s+b-\S+\s+\S+\s+well/);
    expect(say('builders', { review_backlog: 5 })).toContain('of 5');
  });

  it('per-session cap: 6 builders, at most 4 per session; a capped session waits and the slot goes to the next session', () => {
    setLimits(dir, { limit: 6, session_limit: 4 });
    for (const n of [1, 2, 3, 4]) expect(req('A', `a${n}`).granted).toBe(true);
    const r = req('A', 'a5');
    expect(r).toMatchObject({ granted: false, paused: null, session_running: 4, session_limit: 4 });
    expect(r.position).toBe(1);
    expect(req('B', 'b1').granted).toBe(true); // A is at its cap, so B goes past a5
    expect(line()).toEqual(['a5']);
    expect(done('a1')).toEqual(['a5']);
    expect(String(callTool('builders', { per_session: 'off' }, 'A', dir).content[0].text)).not.toMatch(/per session/);
    expect(readBuilders(dir).session_limit).toBeNull();
    expect(String(callTool('builders', { per_session: 3 }, 'A', dir).content[0].text)).toMatch(/at most 3 per session/);
  });

  it('per-session cap: capped jobs come last in the shown line; priority waits for its session too', () => {
    setLimits(dir, { limit: 2, session_limit: 1 });
    req('A', 'a1'); req('B', 'b1');
    req('A', 'a2', true); req('C', 'c1'); req('B', 'b2');
    expect(states()).toMatchObject({ a1: 'running', b1: 'running', a2: 'queued' });
    expect(line()[0]).toBe('c1');
    expect(line()).toHaveLength(3);
    expect(done('b1')).toEqual(['c1']);
  });

  it('fleet await-build exits when the job gets its slot', async () => {
    setLimits(dir, { limit: 1 });
    const a = req('A', 'a1').job.id;
    const b = req('B', 'b1').job.id;
    const p = spawn(process.execPath, [path.join(ROOT, 'out', 'fleet', 'cli.js'), 'await-build', b], { env: { ...process.env, AGENT_IDE_FLEET_DIR: dir } });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    const exit = new Promise<number | null>((res) => p.on('exit', res));
    await new Promise((r) => setTimeout(r, 800));
    finishBuild(dir, a, { noReview: true });
    expect(await exit).toBe(0);
    expect(out).toContain('has a builder slot now');
  }, 20_000);
});
