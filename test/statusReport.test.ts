import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listRoundIds, readRoundView, writeReport } from '../src/fleet/store';
import { callTool } from '../src/fleet/mcp';
import { compilePrompt, readyToCompile, requestText, startRound, tidyReport } from '../src/main/statusReport';
import type { Snapshot, SessionView } from '../src/core/fleetWatcher';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ide-reports-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const sess = (id: string, o: Partial<SessionView> = {}): SessionView =>
  ({ sessionId: id, title: id.toUpperCase(), project: 'p', cwd: 'C:/x', status: 'working', address: `addr-${id}`, tags: [], pid: 1, liveness: 'alive', ...o }) as unknown as SessionView;
const snapOf = (sessions: SessionView[]) => ({ sessions, names: [] }) as unknown as Snapshot;
const flush = () => new Promise((r) => setTimeout(r, 20));

describe('status report rounds', () => {
  it('asks the hosted sessions (or one tag), skips outside ones, records deliveries', async () => {
    const sent: string[] = [];
    const snap = snapOf([sess('aaa', { tags: ['Build'] }), sess('bbb'), sess('ccc', { tags: ['build'] }), sess('ddd', { address: null })]);
    const r = startRound({ fleetDir: dir, userData: dir, snap, hosted: new Set(['aaa', 'bbb', 'ddd']), log: () => {},
      send: async (to, text) => { sent.push(to); expect(text).toContain('[Status report r-'); return to === 'addr-bbb' ? { ok: false, detail: 'not reachable' } : { ok: true, detail: '' }; } }, null);
    expect(r.asked.map((a) => a.session_id)).toEqual(['aaa', 'bbb']);
    expect(r.skipped.map((s) => [s.session_id, s.why])).toEqual([['ccc', 'runs outside the app (no fleet tools)'], ['ddd', 'has no messaging address yet']]);
    await flush();
    expect(sent.sort()).toEqual(['addr-aaa', 'addr-bbb']);
    const v = readRoundView(dir, r.id)!;
    expect(v.asked.map((a) => a.delivery)).toEqual(['sent', 'failed']);

    const t = startRound({ fleetDir: dir, userData: dir, snap, hosted: new Set(['aaa', 'bbb', 'ccc']), log: () => {}, send: async () => ({ ok: true, detail: '' }) }, 'BUILD');
    expect(t.asked.map((a) => a.session_id)).toEqual(['aaa', 'ccc']);
    await flush();
    expect(listRoundIds(dir)[0]).toBe(t.id);
  });

  it('report tool: answers the newest round that asked it, links kept, a second call replaces the first', async () => {
    const r = startRound({ fleetDir: dir, userData: dir, snap: snapOf([sess('aaa'), sess('bbb')]), hosted: new Set(['aaa', 'bbb']), log: () => {}, send: async () => ({ ok: true, detail: '' }) }, null);
    await flush();
    expect(callTool('report', { text: 'first' }, 'zzz', dir).isError).toBe(true); // never asked
    expect(callTool('report', { text: 'Built the inn.', links: ['C:/shots/inn.png', { label: 'Deck', target: 'https://claude.ai/artifact/x' }, { label: 'bad' }] }, 'aaa', dir).isError).toBeUndefined();
    expect(callTool('report', { round: r.id, text: 'Built the inn and the well.' }, 'aaa', dir).isError).toBeUndefined();
    const v = readRoundView(dir, r.id)!;
    expect(v.replies).toHaveLength(1);
    expect(v.replies[0].text).toBe('Built the inn and the well.');
    expect(callTool('report', { round: 'r-nope-0000', text: 'x' }, 'aaa', dir).isError).toBe(true);
  });

  it('compiles when every delivered request is answered, or at the deadline', async () => {
    const r = startRound({ fleetDir: dir, userData: dir, snap: snapOf([sess('aaa'), sess('bbb'), sess('ccc')]), hosted: new Set(['aaa', 'bbb', 'ccc']), log: () => {},
      send: async (to) => ({ ok: to !== 'addr-ccc', detail: to === 'addr-ccc' ? 'gone' : '' }) }, null);
    await flush();
    callTool('report', { text: 'A done', links: [{ label: 'Inn', target: 'C:\\shots\\inn.png' }] }, 'aaa', dir);
    let v = readRoundView(dir, r.id)!;
    expect(readyToCompile(v, Date.now())).toBe(false); // bbb still owes a reply (ccc could not be reached: not waited for)
    expect(readyToCompile(v, r.deadline + 1)).toBe(true);
    callTool('report', { text: 'B stuck on the lock' }, 'bbb', dir);
    v = readRoundView(dir, r.id)!;
    expect(readyToCompile(v, Date.now())).toBe(true);
    const p = compilePrompt(v);
    expect(p).toContain('=== AAA');
    expect(p).toContain('- Inn: C:/shots/inn.png'); // backslashes do not survive a model
    expect(p).toContain('CCC (the request could not be delivered)');
    writeReport(dir, r.id, '## Moving\n- AAA');
    expect(readRoundView(dir, r.id)!.report).toContain('## Moving');
  });

  it('the request names the round', () => { expect(requestText('r-abc-1234')).toContain('round "r-abc-1234"'); });
  it('wraps local targets with spaces in <>', () => {
    expect(tidyReport('![Inn](C:/My Shots/inn.png) and [x](https://a.b/c d) [y](C:/a/b.png)')).toBe('![Inn](<C:/My Shots/inn.png>) and [x](https://a.b/c d) [y](C:/a/b.png)');
  });
});
