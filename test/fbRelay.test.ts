import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FbRelay, formatMessage, listeners, modApi, RETRY_MS, SHOT_WAIT_MS, type Note, type RelayDeps, type RelaySession } from '../src/main/fbRelay';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ide-fb-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const T0 = 1_796_865_748_909;
function note(id: number, extra: Partial<Note> = {}): Note {
  return { id, t: T0 + id * 1000, time: `2026-12-09 6:2${id}:00 PM`, text: `note ${id}`, dim: 'minecraft:overworld', pos: [3120.36, 4.27, 1298.56], block: [3120, 4, 1298],
    yaw: -90.15, pitch: 9.75, facing: 'east', look_block: { pos: [3131, 4, 1298], state: 'minecraft:pearlescent_froglight[axis=y]', face: 'west', dist: 10.8 },
    shot: `fb_000${id}.png`, shot_path: `C:/game/screenshots/fb_000${id}.png`, shot_exists: true, seen: false, ...extra };
}
const sess = (id: string, extra: Partial<RelaySession> = {}): RelaySession =>
  ({ sessionId: id, address: `addr-${id}`, title: `S ${id}`, status: 'idle', running: true, tags: [], lastActivity: 1, ...extra });

/** A fake mod (its notes, the seen calls) and a fake postman. */
function rig(opts: { sessions: RelaySession[]; notes?: Note[]; game?: boolean; postOk?: boolean; postSent?: boolean }) {
  const notes = opts.notes ?? [];
  const posts: { to: string; text: string }[] = [];
  const calls: string[] = [];
  const logs: string[] = [];
  let now = T0 + 100_000;
  const s = { game: opts.game ?? true, postOk: opts.postOk ?? true, postSent: opts.postSent };
  const deps: RelayDeps = {
    fleetDir: dir,
    sessions: () => opts.sessions,
    api: async (method, route) => {
      calls.push(`${method} ${route}`);
      if (!s.game) throw new Error('ECONNREFUSED');
      if (route === '/status') return { world: 'cobblemon_adventure_133' };
      const seen = route.match(/^\/notes\/(\d+)\/seen$/);
      if (seen) { const n = notes.find((x) => x.id === Number(seen[1]))!; n.seen = true; return { id: n.id, seen: true }; }
      const u = new URL(`http://x${route}`);
      const since = Number(u.searchParams.get('since') ?? -1);
      const unseen = u.searchParams.get('unseen') === '1';
      return { notes: notes.filter((n) => n.id > since && (!unseen || !n.seen)) };
    },
    post: async (to, text) => { posts.push({ to, text }); return { ok: s.postOk, sent: s.postSent ?? s.postOk, detail: s.postOk ? 'ok' : 'not reachable' }; },
    log: (l) => logs.push(l),
    now: () => now,
  };
  return { relay: new FbRelay(deps), notes, posts, calls, logs, s, advance: (ms: number) => { now += ms; } };
}

describe('listeners', () => {
  it('picks running, addressed sessions with the tag (case ignored), most recently active first', () => {
    const ls = listeners([
      sess('a', { tags: ['mc_listener'], lastActivity: 5 }),
      sess('b', { tags: ['MC_Listener'], lastActivity: 9 }),
      sess('c', { tags: ['mc_listener'], running: false, lastActivity: 20 }),
      sess('d', { tags: ['mc_listener'], status: 'ended', lastActivity: 20 }),
      sess('e', { tags: ['mc_listener'], address: null, lastActivity: 20 }),
      sess('f', { tags: ['builder'], lastActivity: 30 }),
    ]);
    expect(ls.map((s) => s.sessionId)).toEqual(['b', 'a']);
  });
});

describe('FbRelay', () => {
  it('asks the game nothing when no session carries the tag', async () => {
    const r = rig({ sessions: [sess('a', { tags: ['builder'] })], notes: [note(1)] });
    expect(await r.relay.tick()).toBe('no listener');
    expect(r.calls).toEqual([]);
    expect(r.notes[0].seen).toBe(false);
  });

  it('does nothing when the game is closed', async () => {
    const r = rig({ sessions: [sess('a', { tags: ['mc_listener'] })], game: false });
    expect(await r.relay.tick()).toBe('no game');
    expect(r.posts).toEqual([]);
  });

  it('starts after the newest note of a world it has not seen, then delivers new ones and marks them seen', async () => {
    const r = rig({ sessions: [sess('a', { tags: ['mc_listener'] })], notes: [note(1), note(2)] });
    expect(await r.relay.tick()).toBe('started');
    expect(r.posts).toEqual([]);
    expect(await r.relay.tick()).toBe('nothing new');
    r.notes.push(note(3));
    expect(await r.relay.tick()).toBe('sent');
    expect(r.posts).toHaveLength(1);
    expect(r.posts[0].to).toBe('addr-a');
    expect(r.posts[0].text).toContain('[Minecraft playtest note from the game]');
    expect(r.posts[0].text).toContain('Note #3: "note 3"');
    expect(r.posts[0].text).toContain('Screenshot: C:/game/screenshots/fb_0003.png');
    expect(r.notes.map((n) => n.seen)).toEqual([false, false, true]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'fb_relay.json'), 'utf8')).worlds.cobblemon_adventure_133.last).toBe(3);
    expect(await r.relay.tick()).toBe('nothing new');
    expect(r.posts).toHaveLength(1);
  });

  it('sends several waiting notes in one message, to the most recently active listener', async () => {
    const r = rig({ sessions: [sess('a', { tags: ['mc_listener'], lastActivity: 1 }), sess('b', { tags: ['mc_listener'], lastActivity: 2 })] });
    await r.relay.tick();
    r.notes.push(note(1), note(2));
    expect(await r.relay.tick()).toBe('sent');
    expect(r.posts[0].to).toBe('addr-b');
    expect(r.posts[0].text).toContain('2 notes');
    expect(r.posts[0].text).toContain('most recently active of 2 tagged sessions');
    expect(r.posts[0].text.indexOf('Note #1')).toBeLessThan(r.posts[0].text.indexOf('Note #2'));
  });

  it('waits for the screenshot, but not for ever', async () => {
    const r = rig({ sessions: [sess('a', { tags: ['mc_listener'] })] });
    await r.relay.tick();
    const n = note(1, { shot_exists: false });
    r.advance(-100_000 + 1000 + 1000); // now = the note's time + 1 s
    r.notes.push(n);
    expect(await r.relay.tick()).toBe('waiting for a screenshot');
    r.advance(SHOT_WAIT_MS);
    expect(await r.relay.tick()).toBe('sent');
    expect(r.posts[0].text).toContain('(not written yet when sent)');
  });

  it('leaves the note unseen when delivery fails and tries again a minute later', async () => {
    const r = rig({ sessions: [sess('a', { tags: ['mc_listener'] })], postOk: false });
    await r.relay.tick();
    r.notes.push(note(1));
    expect(await r.relay.tick()).toBe('failed');
    expect(r.notes[0].seen).toBe(false);
    expect(await r.relay.tick()).toBe('waiting to retry');
    r.s.postOk = true;
    r.advance(RETRY_MS);
    expect(await r.relay.tick()).toBe('sent');
    expect(r.notes[0].seen).toBe(true);
  });

  it('counts a message the postman sent with changed text as delivered (no second copy)', async () => {
    const r = rig({ sessions: [sess('a', { tags: ['mc_listener'] })], postOk: false, postSent: true });
    await r.relay.tick();
    r.notes.push(note(1));
    expect(await r.relay.tick()).toBe('sent');
    expect(r.notes[0].seen).toBe(true);
  });

  it('skips notes another session already marked seen', async () => {
    const r = rig({ sessions: [sess('a', { tags: ['mc_listener'] })] });
    await r.relay.tick();
    r.notes.push(note(1, { seen: true }));
    expect(await r.relay.tick()).toBe('nothing new');
  });

  it('keeps a mark per world', async () => {
    const r = rig({ sessions: [sess('a', { tags: ['mc_listener'] })], notes: [note(4)] });
    await r.relay.tick();
    fs.writeFileSync(path.join(dir, 'fb_relay.json'), JSON.stringify({ worlds: { other: { last: 99 }, cobblemon_adventure_133: { last: 4 } } }));
    r.notes.push(note(5));
    expect(await r.relay.tick()).toBe('sent');
    const st = JSON.parse(fs.readFileSync(path.join(dir, 'fb_relay.json'), 'utf8'));
    expect(st.worlds.other.last).toBe(99);
    expect(st.worlds.cobblemon_adventure_133.last).toBe(5);
  });
});

describe('formatMessage', () => {
  it('names the entity looked at and keeps forward slashes', () => {
    const t = formatMessage([note(7, { look_block: undefined, look_entity: { type: 'cobblemon:pokemon', pos: [1, 2, 3], dist: 4.26, species: 'Eevee', level: 12 }, shot_path: 'C:\\g\\s\\fb.png' })], 'w', 0);
    expect(t).toContain('entity Eevee lv 12 at 1 2 3, 4.3 away');
    expect(t).toContain('Screenshot: C:/g/s/fb.png');
    expect(t).toContain('facing east (yaw -90.1, pitch 9.8)');
  });
});

describe('modApi', () => {
  it('talks plain http to a local server and rejects on errors', async () => {
    const srv = http.createServer((req, res) => {
      if (req.url === '/status') { res.end(JSON.stringify({ world: 'w' })); return; }
      res.statusCode = 404; res.end('{"error":"no"}');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;
    try {
      const api = modApi(port);
      expect(await api('GET', '/status')).toEqual({ world: 'w' });
      await expect(api('GET', '/nope')).rejects.toThrow(/404/);
    } finally { srv.close(); }
    await expect(modApi(port, 500)('GET', '/status')).rejects.toThrow();
  });
});
