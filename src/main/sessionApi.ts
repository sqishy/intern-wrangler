// The app's half of the session API (BETA): carries out the spawn / prompt / end requests that sessions' fleet MCP servers write
// (src/fleet/sessions.ts). Kept free of Electron so tests can drive it with a fake host.
import * as fs from 'node:fs';
import { setName, setTags, listTags } from '../fleet/store';
import {
  IDLE_STATES, MAX_PER_PARENT, MAX_TOTAL, addSpawned, fromHeader, listSpawned, parentOf, takeRequests, writeResult,
  type SessionRequest, type SessionResult,
} from '../fleet/sessions';

export interface ApiTab { id: string; sessionId: string; alive: boolean }
export interface ApiSession { sessionId: string; title: string; status: string }
export interface SessionApiDeps {
  dir: string;
  spawn: (o: { cwd: string; extraArgs: string[] }) => Promise<ApiTab>;
  send: (tabId: string, text: string) => boolean;
  kill: (tabId: string) => void;
  tabs: () => ApiTab[];
  /** The sessions the app knows now (from its latest snapshot). */
  sessions: () => ApiSession[];
  log: (line: string) => void;
}

const MODEL = /^[A-Za-z0-9][A-Za-z0-9.\-[\]]{0,60}$/;

function nameOf(d: SessionApiDeps, id: string): string { return d.sessions().find((s) => s.sessionId === id)?.title ?? id.slice(0, 8); }

/** Find a session by full id or 8-character prefix. */
function resolve(d: SessionApiDeps, ref: string): string | null {
  const r = ref.trim().toLowerCase();
  if (!r) return null;
  const ids = new Set([...d.tabs().map((t) => t.sessionId), ...d.sessions().map((s) => s.sessionId)]);
  const hits = [...ids].filter((id) => id.toLowerCase() === r || (r.length >= 8 && id.toLowerCase().startsWith(r)));
  return hits.length === 1 ? hits[0] : null;
}

export async function handle(d: SessionApiDeps, r: SessionRequest): Promise<SessionResult> {
  const a = r.args;
  const live = new Map(d.tabs().filter((t) => t.alive).map((t) => [t.sessionId, t]));
  if (r.op === 'spawn') {
    if (!a.name || !a.prompt) return { ok: false, message: 'session_spawn needs name and prompt.' };
    if (!a.cwd || !fs.existsSync(a.cwd) || !fs.statSync(a.cwd).isDirectory()) return { ok: false, message: `No such folder: ${a.cwd || '(none given)'}. Give the full path of an existing folder.` };
    if (a.model && !MODEL.test(a.model)) return { ok: false, message: `Not a model name: ${a.model}` };
    const mine = listSpawned(d.dir).filter((s) => live.has(s.child));
    const own = mine.filter((s) => s.parent === r.from);
    if (own.length >= MAX_PER_PARENT) return { ok: false, message: `You already have ${own.length} running sessions you started (the beta limit is ${MAX_PER_PARENT}): ${own.map((s) => `${s.name} (${s.child.slice(0, 8)})`).join(', ')}. End one with session_end first.` };
    if (mine.length >= MAX_TOTAL) return { ok: false, message: `${mine.length} started sessions are running across the fleet (the beta limit is ${MAX_TOTAL}). Try again when one has ended.` };
    const extraArgs: string[] = [];
    if (a.model) extraArgs.push('--model', a.model);
    // The first prompt goes in as claude's prompt argument (exact, tested with quotes and newlines); the header keeps it from
    // starting with a dash.
    extraArgs.push(`${fromHeader(nameOf(d, r.from), r.from)}\n${a.prompt}`);
    let tab: ApiTab;
    try { tab = await d.spawn({ cwd: a.cwd, extraArgs }); } catch (e) { return { ok: false, message: `The app could not start it: ${e}` }; }
    if (!tab) return { ok: false, message: 'The app could not start it.' };
    setName(d.dir, tab.sessionId, a.name, null);
    const tags = listTags(d.dir).find((t) => t.session_id === tab.sessionId)?.tags ?? [];
    setTags(d.dir, tab.sessionId, [...tags, 'spawned']);
    addSpawned(d.dir, { child: tab.sessionId, parent: r.from, name: a.name, at: Date.now() });
    d.log(`${nameOf(d, r.from)} started the session "${a.name}" (session API, beta).`);
    return { ok: true, session: tab.sessionId, at: Date.now(), message: `Started "${a.name}" (${tab.sessionId.slice(0, 8)}) in ${a.cwd}.` };
  }
  const target = resolve(d, a.session ?? '');
  if (!target) return { ok: false, message: `No single session matches "${a.session ?? ''}". Use the 8-character id from session_spawn or who.` };
  if (parentOf(d.dir, target) !== r.from) return { ok: false, message: `${nameOf(d, target)} was not started by you. In the beta, session_prompt and session_end work only on the sessions you started.` };
  const tab = live.get(target);
  if (!tab) return { ok: false, message: `${nameOf(d, target)} is not running in the app.` };
  if (r.op === 'end') {
    d.kill(tab.id);
    d.log(`${nameOf(d, r.from)} ended the session "${nameOf(d, target)}" it had started.`);
    return { ok: true, session: target, message: `Ended ${nameOf(d, target)}.` };
  }
  // prompt
  if (!a.text) return { ok: false, message: 'session_prompt needs text.' };
  const st = d.sessions().find((s) => s.sessionId === target)?.status ?? 'unknown';
  if (!IDLE_STATES.includes(st)) {
    const why = st === 'you' ? 'it is waiting on the user (a question or a permission prompt): only the user answers those'
      : st === 'working' || st === 'stalled' ? 'it is still working; wait until it is done' : `its state is "${st}"`;
    return { ok: false, message: `Not sent to ${nameOf(d, target)}: ${why}.` };
  }
  const at = Date.now();
  if (!d.send(tab.id, `${fromHeader(nameOf(d, r.from), r.from)}\n${a.text}`)) return { ok: false, message: `${nameOf(d, target)}'s terminal did not take the text.` };
  return { ok: true, session: target, at, message: `Sent to ${nameOf(d, target)}.` };
}

let busy = false;
/** Carry out every waiting request (called on a timer). */
export async function processRequests(d: SessionApiDeps): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    for (const r of takeRequests(d.dir)) {
      let res: SessionResult;
      try { res = await handle(d, r); } catch (e) { res = { ok: false, message: `session API error: ${e}` }; }
      writeResult(d.dir, r.id, res);
    }
  } finally { busy = false; }
}
