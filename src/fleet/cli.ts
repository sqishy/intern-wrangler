// fleet: command line for the shared fleet state.
//   node out/fleet/cli.js await <resource> --session <id> [--timeout-min 120]
//       Exits 0 as soon as <resource> is held by <id> (the lock hands over to the next in line on unlock). Meant to run as a
//       background command: Claude Code wakes the agent when it exits. Exits 2 if the session is neither holder nor in line,
//       3 on timeout.
//   node out/fleet/cli.js lock <resource> --session <id> [--doing text] / unlock <resource> --session <id>   (scripts, tests)
//   node out/fleet/cli.js status                    locks, lines and waits, as JSON
//   node out/fleet/cli.js unlock <resource> --force  free a resource whose holder is stuck (gives it to the next in line)
import { fleetDir, listLocks, listWaits, lock, readLock, resourceKey, unlock } from './store';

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
  if (cmd === 'status') {
    console.log(JSON.stringify({ locks: listLocks(dir), waits: listWaits(dir) }, null, 1));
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
