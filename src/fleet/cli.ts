// fleet: command line for the shared fleet state.
//   node out/fleet/cli.js await <resource> --session <id> [--timeout-min 120]
//       Exits 0 as soon as <resource> is held by <id> (the lock hands over to the next in line on unlock). Meant to run as a
//       background command: Claude Code wakes the agent when it exits. Exits 2 if the session is neither holder nor in line,
//       3 on timeout.
//   node out/fleet/cli.js lock <resource> --session <id> [--doing text] / unlock <resource> --session <id>   (scripts, tests)
//   node out/fleet/cli.js await-build <job id> [--timeout-min 600]
//       Exits 0 as soon as the build job has a builder slot (src/fleet/builders.ts); 2 if the job is gone, 3 on timeout. Each poll
//       also brings the builder list up to date, so waiting jobs start without the app.
//   node out/fleet/cli.js await-session <id prefix> --since <ms epoch> [--session <waiting session id>] [--timeout-min 720]
//       Session API (beta, src/fleet/sessions.ts): exits once that session is done after --since: its turn ended (0), it waits on
//       the user (4), it looks stalled (5) or it ended (6); 2 if it never showed up, 3 on timeout. With --session the waiter is shown
//       on the Resources tab as waiting on it meanwhile.
//   node out/fleet/cli.js builders [--limit n] [--review-backlog n|off] [--per-session n|off]    show or change the builder limit
//   node out/fleet/cli.js keep-awake --session <id> --why <text> / allow-sleep --session <id> | --all
//       Join or leave the shared keep-awake list (src/fleet/awake.ts); the last to leave puts his sleep settings back.
//   node out/fleet/cli.js status                    locks, lines and waits, as JSON
//   node out/fleet/cli.js unlock <resource> --force  free a resource whose holder is stuck (gives it to the next in line)
import { describeTimers, keepAwake, readAwake, releaseAwake } from './awake';
import { readBuilders, setLimits, tickBuilders } from './builders';
import { clearWait, fleetDir, listLocks, listWaits, lock, readLock, readRoster, resourceKey, setWait, unlock } from './store';

const argv = process.argv.slice(2);
const opt = (name: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const dir = fleetDir();

function main(): void {
  const [cmd, what] = argv;
  if (cmd === 'await' && what) {
    const session = opt('session');
    if (!session) { console.error('fleet await: --session <id> is required'); process.exit(64); }
    const key = resourceKey(what);
    const deadline = Date.now() + Number(opt('timeout-min') ?? 120) * 60_000;
    const tick = () => {
      const l = readLock(dir, key);
      if (l?.holder === session) {
        console.log(`"${key}" is yours now. Do your work with it, then call unlock with resource "${key}".`);
        process.exit(0);
      }
      if (!l || !l.queue.some((q) => q.session_id === session)) {
        console.log(`You are not in line for "${key}" (holder: ${l?.holder ?? 'nobody'}). Call lock again.`);
        process.exit(2);
      }
      if (Date.now() > deadline) { console.log(`Still waiting for "${key}" after the timeout; holder ${l.holder}.`); process.exit(3); }
      setTimeout(tick, 1000);
    };
    tick();
    return;
  }
  if (cmd === 'keep-awake') {
    const session = opt('session');
    if (!session) { console.error('fleet keep-awake: --session <id> is required'); process.exit(64); }
    const r = keepAwake(dir, session, opt('why') ?? 'unspecified');
    console.log(`Kept awake by ${r.holders} session(s).${r.turnedOff && r.saved ? ` Sleep turned off; saved: ${describeTimers(r.saved)}.` : ''}`);
    return;
  }
  if (cmd === 'allow-sleep') {
    const all = argv.includes('--all');
    const session = opt('session');
    if (!all && !session) { console.error('fleet allow-sleep: --session <id> or --all is required'); process.exit(64); }
    const r = releaseAwake(dir, all ? null : session!);
    console.log(r.restored ? `Sleep settings restored: ${describeTimers(r.restored)}.` : r.released ? `Released; ${r.left} session(s) still keep the PC awake.` : 'Not in the keep-awake list.');
    return;
  }
  if (cmd === 'await-build' && what) {
    const deadline = Date.now() + Number(opt('timeout-min') ?? 600) * 60_000;
    const tick = () => {
      let j;
      try { j = tickBuilders(dir).jobs.find((x) => x.id === what); } catch { j = readBuilders(dir).jobs.find((x) => x.id === what); }
      if (j?.state === 'running') {
        console.log(`Build job ${what} ("${j.what}") has a builder slot now. Start the build. When it is finished call build_done with job "${what}" and its HTML review page.`);
        process.exit(0);
      }
      if (!j || j.state !== 'queued') { console.log(`Build job ${what} is not in line (cancelled, or its session ended). Call build_request again.`); process.exit(2); }
      if (Date.now() > deadline) { console.log(`Build job ${what} is still in line after the timeout. Run this command again to keep waiting.`); process.exit(3); }
      setTimeout(tick, 2000);
    };
    tick();
    return;
  }
  if (cmd === 'await-session' && what) {
    const since = Number(opt('since') ?? Date.now());
    const waiter = opt('session');
    const deadline = Date.now() + Number(opt('timeout-min') ?? 720) * 60_000;
    const started = Date.now();
    const prefix = what.toLowerCase();
    let seen: { id: string; title: string } | null = null;
    if (waiter) setWait(dir, waiter, { type: 'agent', id: prefix.slice(0, 8), why: 'its turn to finish (session API)' });
    const done = (code: number, msg: string) => { if (waiter) clearWait(dir, waiter); console.log(msg); process.exit(code); };
    const tick = () => {
      const e = readRoster(dir)?.sessions.find((x) => x.id.toLowerCase().startsWith(prefix));
      const name = e ? `${e.title} (${e.id.slice(0, 8)})` : seen ? `${seen.title} (${seen.id.slice(0, 8)})` : prefix;
      const read = `Call session_read with session "${prefix.slice(0, 8)}" for what it said.`;
      if (e) seen = { id: e.id, title: e.title };
      // The roster lists running sessions only: one that was there and is gone has ended.
      if (!e && seen) return done(6, `${name} has ended. ${read}`);
      if (!e && Date.now() - started > 3 * 60_000) return done(2, `No session "${prefix}" showed up in the roster in 3 minutes (is the app running? did it start?).`);
      if (e && e.last_activity >= since) {
        if (e.state === 'ended') return done(6, `${name} has ended. ${read}`);
        if (e.state === 'you') return done(4, `${name} is waiting on the user (a question or a permission prompt); only he answers those. ${read}`);
        if (e.state === 'stalled') return done(5, `${name} looks stalled: working, but nothing new for a while. ${read}`);
        if (e.state === 'finished' || e.state === 'other' || e.state === 'subagents') return done(0, `${name} is done with its turn${e.state === 'other' ? ' and now waits on something else' : e.state === 'subagents' ? ' (its subagents or background tasks still run)' : ''}. ${read}`);
      }
      if (Date.now() > deadline) return done(3, `${name} is still busy after the timeout. Run this command again to keep waiting.`);
      setTimeout(tick, 2000);
    };
    tick();
    return;
  }
  if (cmd === 'builders') {
    const o: { limit?: number; review_limit?: number | null; session_limit?: number | null } = {};
    if (opt('limit') !== undefined) o.limit = Number(opt('limit'));
    const rb = opt('review-backlog');
    if (rb !== undefined) o.review_limit = /^\d+$/.test(rb) && Number(rb) > 0 ? Number(rb) : null;
    const ps = opt('per-session');
    if (ps !== undefined) o.session_limit = /^\d+$/.test(ps) && Number(ps) > 0 ? Number(ps) : null;
    console.log(JSON.stringify(Object.keys(o).length ? setLimits(dir, o) : tickBuilders(dir), null, 1));
    return;
  }
  if (cmd === 'status') {
    console.log(JSON.stringify({ locks: listLocks(dir), waits: listWaits(dir), builders: readBuilders(dir), awake: readAwake(dir) }, null, 1));
    return;
  }
  if (cmd === 'lock' && what && opt('session')) {
    console.log(JSON.stringify(lock(dir, what, opt('session')!, opt('doing') ?? '')));
    return;
  }
  if (cmd === 'unlock' && what && opt('session')) {
    console.log(JSON.stringify(unlock(dir, what, opt('session')!)));
    return;
  }
  if (cmd === 'unlock' && what && argv.includes('--force')) {
    const l = readLock(dir, what);
    const r = unlock(dir, what, l?.holder ?? '', true);
    console.log(r.released ? `Freed "${resourceKey(what)}"; now held by ${r.next ?? 'nobody'}.` : `"${resourceKey(what)}" was not held.`);
    return;
  }
  console.error('usage: fleet await <resource> --session <id> | fleet status | fleet unlock <resource> --force');
  process.exit(64);
}

main();
