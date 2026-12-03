// Status reports (the Reports tab): he presses "Ask for updates" (every running session, or one tag). The postman sends each session
// in the app a request (SendMessage, so it arrives when the session's turn ends and nothing is interrupted: his choice 1a, 2026-12-03);
// each answers with the fleet `report` tool (free Markdown plus links to images, artifacts and files: his choice 2b). When every reply
// is in, or at the deadline, one `claude -p` (Haiku, no tools) compiles them into reports/<round>/report.md. Sessions outside the app
// have no fleet tools, so they are listed as not asked.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { isRunning } from '../core/transcript';
import type { Snapshot } from '../core/fleetWatcher';
import { hasTag, listRoundIds, newRoundId, readRound, readRoundView, writeReport, writeRound, type RoundFile, type RoundView } from '../fleet/store';
import { findOnPath } from './ptyHost';
import { post, postmanDir, subscriptionEnv, type PostResult } from './postman';

export const ROUND_DEADLINE_MS = 15 * 60_000;
const SEND_AT_ONCE = 3; // postman runs in parallel (each is a claude process)

export function requestText(roundId: string): string {
  return [
    `[Status report ${roundId}] The user asks every session for a short status update.`,
    `Finish the step you are on first (do not drop your work), then call the fleet tool \`report\` with round "${roundId}":`,
    'what you finished, what you are doing now, what comes next, and anything stuck or waiting on him or on another session,',
    'in Markdown, written for him. Put images, screenshots, artifacts, docs or files worth looking at in `links` (full C:/ paths or URLs).',
    'Then carry on with your work; no other reply is needed.',
  ].join(' ');
}

export interface StartDeps {
  fleetDir: string;
  userData: string;
  snap: Snapshot;
  hosted: Set<string>;
  log: (line: string) => void;
  /** For tests: how a message is sent. */
  send?: (to: string, text: string) => Promise<PostResult>;
}

/** Make a round, then send the requests in the background. Returns the round as first written. */
export function startRound(d: StartDeps, tag: string | null): RoundFile {
  const running = d.snap.sessions.filter((s) => isRunning(s, d.hosted.has(s.sessionId) ? true : null) && s.status !== 'ended');
  const chosen = tag ? running.filter((s) => hasTag(s.tags, tag)) : running;
  const name = (s: Snapshot['sessions'][number]) => d.snap.names.find((n) => n.sessionId === s.sessionId)?.name ?? s.title ?? s.project;
  const round: RoundFile = { id: newRoundId(), created: Date.now(), tag, asked: [], skipped: [], deadline: Date.now() + ROUND_DEADLINE_MS, compile: { state: 'waiting' } };
  for (const s of chosen) {
    if (!d.hosted.has(s.sessionId)) round.skipped.push({ session_id: s.sessionId, name: name(s), why: 'runs outside the app (no fleet tools)' });
    else if (!s.address) round.skipped.push({ session_id: s.sessionId, name: name(s), why: 'has no messaging address yet' });
    else round.asked.push({ session_id: s.sessionId, name: name(s), address: s.address, delivery: 'sending', detail: '' });
  }
  writeRound(d.fleetDir, round);
  d.log(`Status report ${round.id}: asking ${round.asked.length} session${round.asked.length === 1 ? '' : 's'}${tag ? ` tagged "${tag}"` : ''}.`);
  void sendAll(d, round.id);
  return round;
}

async function sendAll(d: StartDeps, roundId: string): Promise<void> {
  const send = d.send ?? ((to: string, text: string) => post(d.userData, to, text));
  const first = readRound(d.fleetDir, roundId);
  if (!first) return;
  const queue = first.asked.map((a) => a.session_id);
  const one = async (): Promise<void> => {
    for (let sid = queue.shift(); sid; sid = queue.shift()) {
      const a = first.asked.find((x) => x.session_id === sid)!;
      let r: PostResult;
      try { r = await send(a.address, requestText(roundId)); } catch (e) { r = { ok: false, detail: String(e) }; }
      // Re-read before each write: only this function changes deliveries, but compile state may have moved.
      const cur = readRound(d.fleetDir, roundId);
      if (!cur) return;
      const x = cur.asked.find((y) => y.session_id === sid);
      if (x) { x.delivery = r.ok ? 'sent' : 'failed'; x.detail = r.ok ? '' : r.detail.slice(0, 300); }
      writeRound(d.fleetDir, cur);
      if (!r.ok) d.log(`Status report: could not reach ${a.name}: ${r.detail.slice(0, 160)}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(SEND_AT_ONCE, queue.length) }, one));
}

/** Ready to compile: nothing still sending, and every delivered request answered, or the deadline passed. */
export function readyToCompile(r: RoundView, now: number): boolean {
  if (r.compile.state !== 'waiting') return false;
  if (r.asked.some((a) => a.delivery === 'sending')) return now > r.deadline + 5 * 60_000; // a stuck postman does not hold it forever
  const replied = new Set(r.replies.map((x) => x.session_id));
  const expected = r.asked.filter((a) => a.delivery === 'sent');
  if (expected.length && expected.every((a) => replied.has(a.session_id))) return true;
  return now > r.deadline;
}

export function compilePrompt(r: RoundView): string {
  const nameOf = (sid: string) => r.asked.find((a) => a.session_id === sid)?.name ?? sid.slice(0, 8);
  const replied = new Set(r.replies.map((x) => x.session_id));
  const replies = r.replies.map((x) => [
    `=== ${nameOf(x.session_id)} (replied ${new Date(x.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}) ===`,
    x.text.trim(),
    ...(x.links.length ? ['Links:', ...x.links.map((l) => `- ${l.label || '(no label)'}: ${slashes(l.target)}`)] : []),
  ].join('\n'));
  // Sessions not asked (outside the app) are listed by the tab itself, not in the report.
  const silent = r.asked.filter((a) => !replied.has(a.session_id)).map((a) => `${a.name} (${a.delivery === 'failed' ? 'the request could not be delivered' : 'no reply yet'})`);
  return [
    'Compile a status report for the user, who runs several Claude Code sessions at once. Below are the sessions\' own replies.',
    'Write it in Markdown, for him to read in a minute:',
    '- First `## Needs you`: anything waiting on his decision, review or action, naming the session. Then `## Stuck`: blocked, failing,',
    '  or waiting on another session. Then `## Moving`: one line per session, what it is doing and what is next. Leave out an empty section.',
    '- Then `## Sessions`: for each session that replied, `### <its name>` and 1 to 4 short bullet points, then its links.',
    '- Use every link given, with its target copied exactly: images (.png .jpg .jpeg .gif .webp .svg) as',
    '  `![label](<target>)` on their own line, everything else as `[label](<target>)`. Keep the angle brackets.',
    '- Last, if any: `## No reply`, one line each.',
    'Use only what the replies say; do not guess or add advice. No preamble and no closing remark. Short plain sentences.',
    '',
    ...replies,
    ...(silent.length ? ['', '=== Not answered ===', ...silent] : []),
  ].join('\n');
}

/** Windows paths with forward slashes (a model drops or mangles backslashes: "C:\Users\rails.png" came back as "C:Usersails.png"). */
export const slashes = (t: string) => (/^https?:/i.test(t) ? t : t.replace(/\\/g, '/'));

/** The compiled Markdown, made safe to render: local link targets with spaces get the <...> form Markdown needs. */
export function tidyReport(md: string): string {
  return md.replace(/\]\(([A-Za-z]:\/[^()<>\n]*\s[^()<>\n]*)\)/g, '](<$1>)');
}

const compiling = new Set<string>();

/** Compile one round now (also his "Compile now"). */
export function compileRound(fleetDir: string, userData: string, roundId: string, log: (l: string) => void, timeoutMs = 180_000): Promise<boolean> {
  if (compiling.has(roundId)) return Promise.resolve(false);
  const r = readRoundView(fleetDir, roundId);
  if (!r) return Promise.resolve(false);
  const set = (compile: RoundFile['compile']) => { const cur = readRound(fleetDir, roundId); if (cur) writeRound(fleetDir, { ...cur, compile }); };
  if (!r.replies.length) {
    set({ state: 'failed', at: Date.now(), detail: 'No session replied.' });
    return Promise.resolve(false);
  }
  compiling.add(roundId);
  set({ state: 'compiling', at: Date.now() });
  const cwd = postmanDir(userData);
  fs.mkdirSync(cwd, { recursive: true });
  const args = ['-p', '--model', 'haiku', '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--settings', JSON.stringify({ disableAllHooks: true })];
  return new Promise((resolve) => {
    const done = (ok: boolean, detail: string, md?: string) => {
      compiling.delete(roundId);
      if (ok && md) writeReport(fleetDir, roundId, md);
      set(ok ? { state: 'done', at: Date.now() } : { state: 'failed', at: Date.now(), detail: detail.slice(0, 300) });
      log(ok ? `Status report ${roundId} is ready.` : `Status report ${roundId}: compiling failed: ${detail.slice(0, 160)}`);
      resolve(ok);
    };
    let child;
    try { child = spawn(findOnPath('claude'), args, { cwd, env: subscriptionEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); } catch (e) { done(false, String(e)); return; }
    let out = '', err = '';
    child.stdout.on('data', (b) => { out += b; });
    child.stderr.on('data', (b) => { err += b; });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); done(false, e.message); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const md = out.trim();
      if (code !== 0 || !md) done(false, (err || out).trim() || `exit ${code}`);
      else done(true, '', tidyReport(md) + '\n');
    });
    child.stdin.end(compilePrompt(r));
  });
}

/** Called on every snapshot and now and then: compile the rounds that are ready; a "compiling" left by a quit app goes back to waiting. */
export function checkRounds(fleetDir: string, userData: string, log: (l: string) => void, now = Date.now()): void {
  for (const id of listRoundIds(fleetDir).slice(0, 3)) {
    let r = readRoundView(fleetDir, id);
    if (!r) continue;
    if (r.compile.state === 'compiling' && !compiling.has(id)) { writeRound(fleetDir, { ...readRound(fleetDir, id)!, compile: { state: 'waiting' } }); r = readRoundView(fleetDir, id)!; }
    if (readyToCompile(r, now)) void compileRound(fleetDir, userData, id, log);
  }
}
