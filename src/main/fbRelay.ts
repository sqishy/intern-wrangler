// The playtest relay: his in-game notes (/fb or the N key of the dauit-playtest mod) go to the session he tagged "mc_listener".
// His words (2026-12-09): "Is there a way to hook fb up so it messages an agent directly and I can somehow register which agent I
// want that to be?", then "Build it lets make it a special tag. mc_listener".
//
// How: every few seconds, and only while a running session carries the tag, the app asks the mod's local API (127.0.0.1:25599) for
// unseen notes newer than the last one it delivered, sends them with the postman (a SendMessage, so a busy session gets them in its
// inbox when its turn ends: queued, never dropped), and marks them seen in the mod. No listener, or the game is closed: nothing is
// asked and nothing is marked, so the notes stay unseen in the world's log as before. Kept free of Electron so tests can drive it.
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { hasTag } from '../fleet/store';
import type { PostResult } from './postman';

export const LISTENER_TAG = 'mc_listener';
export const DEFAULT_PORT = 25599;
/** A note waits this long for its screenshot to be written before it goes without one. */
export const SHOT_WAIT_MS = 15_000;
/** After a failed send, wait this long before trying again. */
export const RETRY_MS = 60_000;

export interface RelaySession { sessionId: string; address: string | null; title: string; status: string; running: boolean; tags: string[]; lastActivity: number }

export interface Note {
  id: number; t: number; time?: string; text: string; player?: string; dim?: string;
  pos?: number[]; block?: number[]; yaw?: number; pitch?: number; facing?: string;
  look_block?: { pos: number[]; state: string; face?: string; dist?: number };
  look_fluid?: { pos: number[]; state: string; dist?: number };
  look_entity?: { type: string; name?: string; pos: number[]; dist?: number; species?: string; level?: number; shiny?: boolean; owned?: boolean };
  shot?: string; shot_path?: string; shot_exists?: boolean; seen?: boolean;
}

export interface RelayDeps {
  fleetDir: string;
  sessions: () => RelaySession[];
  /** A call on the mod's API; rejects when the game is not up. */
  api: (method: 'GET' | 'POST', route: string) => Promise<unknown>;
  post: (to: string, text: string) => Promise<PostResult>;
  log: (line: string) => void;
  now?: () => number;
}

interface WorldState { last: number }
interface StateFile { worlds: Record<string, WorldState> }

const stateFile = (dir: string) => path.join(dir, 'fb_relay.json');
function readState(dir: string): StateFile {
  try { const o = JSON.parse(fs.readFileSync(stateFile(dir), 'utf8')) as StateFile; if (o && typeof o.worlds === 'object') return o; } catch { /* none yet */ }
  return { worlds: {} };
}
function writeState(dir: string, s: StateFile): void {
  fs.mkdirSync(dir, { recursive: true });
  const f = stateFile(dir);
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(s, null, 2));
  fs.renameSync(`${f}.tmp`, f);
}

/** The running sessions with the tag and a messaging address, most recently active first. */
export function listeners(sessions: RelaySession[]): RelaySession[] {
  return sessions.filter((s) => s.running && s.status !== 'ended' && !!s.address && hasTag(s.tags, LISTENER_TAG))
    .sort((a, b) => b.lastActivity - a.lastActivity);
}

const xyz = (a: number[] | undefined) => (a ?? []).map((v) => (Number.isInteger(v) ? String(v) : v.toFixed(2))).join(' ');
const r1 = (v: number | undefined) => (v == null ? '?' : (Math.round(v * 10) / 10).toString());

function lookLines(n: Note): string[] {
  const out: string[] = [];
  const b = n.look_block;
  if (b) out.push(`block ${xyz(b.pos)} ${b.state}${b.face ? ` (${b.face} face` : ' ('}${b.dist != null ? `, ${r1(b.dist)} away)` : ')'}`);
  const f = n.look_fluid;
  if (f) out.push(`through fluid ${xyz(f.pos)} ${f.state}`);
  const e = n.look_entity;
  if (e) {
    const what = e.species ? `${e.species} lv ${e.level ?? '?'}${e.shiny ? ' shiny' : ''}${e.owned ? ' (owned)' : ''}` : `${e.type}${e.name ? ` "${e.name}"` : ''}`;
    out.push(`entity ${what} at ${xyz(e.pos)}${e.dist != null ? `, ${r1(e.dist)} away` : ''}`);
  }
  return out;
}

/** One note as plain lines. Paths keep forward slashes (the postman's Haiku drops backslashes). */
export function formatNote(n: Note, world: string): string {
  const look = lookLines(n);
  const shot = n.shot_path ? n.shot_path.replace(/\\/g, '/') : null;
  return [
    `Note #${n.id}: "${n.text}"`,
    `Time: ${n.time ?? new Date(n.t).toLocaleString()}`,
    `Where: ${world}, ${n.dim ?? '?'}, block ${xyz(n.block)} (exact ${xyz(n.pos)}), facing ${n.facing ?? '?'} (yaw ${r1(n.yaw)}, pitch ${r1(n.pitch)})`,
    `Looking at: ${look.length ? look.join('; ') : 'nothing within 40 blocks'}`,
    `Screenshot: ${shot ? (n.shot_exists === false ? `${shot} (not written yet when sent)` : shot) : 'none'}`,
  ].join('\n');
}

export function formatMessage(notes: Note[], world: string, others: number): string {
  const head = `[Minecraft playtest note${notes.length > 1 ? 's' : ''} from the game] The owner wrote ${notes.length > 1 ? `${notes.length} notes` : 'this'} in Minecraft (dauit-playtest /fb or the N key). The Agent IDE sent ${notes.length > 1 ? 'them' : 'it'} here because this session is tagged ${LISTENER_TAG}${others ? ` (the most recently active of ${others + 1} tagged sessions)` : ''}, and marked ${notes.length > 1 ? 'them' : 'it'} seen in the mod.`;
  return [head, ...notes.map((n) => formatNote(n, world))].join('\n\n');
}

export class FbRelay {
  private busy = false;
  private retryAt = 0;
  constructor(private d: RelayDeps) {}

  private now(): number { return this.d.now ? this.d.now() : Date.now(); }

  /** One look: returns what it did (for tests and the log). */
  async tick(): Promise<string> {
    if (this.busy) return 'busy';
    if (this.now() < this.retryAt) return 'waiting to retry';
    const ls = listeners(this.d.sessions());
    if (!ls.length) return 'no listener';
    this.busy = true;
    try {
      let status: { world?: string };
      try { status = (await this.d.api('GET', '/status')) as { world?: string }; } catch { return 'no game'; }
      const world = status?.world || '(unknown world)';
      const state = readState(this.d.fleetDir);
      if (!state.worlds[world]) {
        // First sight of this world: start after its newest note, so older notes are not flooded into the session.
        const all = (await this.d.api('GET', '/notes')) as { notes?: Note[] };
        const last = Math.max(0, ...(all?.notes ?? []).map((n) => n.id));
        state.worlds[world] = { last };
        writeState(this.d.fleetDir, state);
        this.d.log(`Playtest relay: watching ${world} for new notes (after #${last}).`);
        return 'started';
      }
      const last = state.worlds[world].last;
      const got = (await this.d.api('GET', `/notes?since=${last}&unseen=1`)) as { notes?: Note[] };
      const fresh = (got?.notes ?? []).filter((n) => n.id > last && !n.seen).sort((a, b) => a.id - b.id);
      // In order, up to the first note still waiting for its picture.
      const ready: Note[] = [];
      for (const n of fresh) { if (n.shot && n.shot_exists === false && this.now() - n.t < SHOT_WAIT_MS) break; ready.push(n); }
      if (!ready.length) return fresh.length ? 'waiting for a screenshot' : 'nothing new';
      const to = ls[0];
      const text = formatMessage(ready, world, ls.length - 1);
      let r: PostResult;
      try { r = await this.d.post(to.address!, text); } catch (e) { r = { ok: false, detail: String(e) }; }
      const ids = ready.map((n) => `#${n.id}`).join(', ');
      if (!r.ok && !r.sent) {
        this.retryAt = this.now() + RETRY_MS;
        this.d.log(`Playtest relay: note ${ids} not delivered to ${to.title} (${r.detail}); trying again in a minute.`);
        return 'failed';
      }
      for (const n of ready) { try { await this.d.api('POST', `/notes/${n.id}/seen`); } catch { /* still counted as delivered */ } }
      state.worlds[world].last = ready[ready.length - 1].id;
      writeState(this.d.fleetDir, state);
      this.d.log(`Playtest relay: note ${ids} sent to ${to.title}${ls.length > 1 ? ` (most recently active of ${ls.length} sessions tagged ${LISTENER_TAG})` : ''}${r.ok ? '' : ` (${r.detail})`}.`);
      return 'sent';
    } catch (e) {
      return `error: ${e}`;
    } finally { this.busy = false; }
  }
}

/** The mod's API over plain http on the loopback (no proxy, short timeout). */
export function modApi(port = DEFAULT_PORT, timeoutMs = 4000): RelayDeps['api'] {
  return (method, route) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: route, method, timeout: timeoutMs, headers: { Host: '127.0.0.1' } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if ((res.statusCode ?? 500) >= 400) return reject(new Error(`HTTP ${res.statusCode}: ${body.slice(0, 200)}`));
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}
