// Prints what the watcher derives from the real ~/.claude folder (read-only), then exits. For checking by hand.
import { FleetWatcher, defaultWatcherOptions } from '../src/core/fleetWatcher';

const t0 = Date.now();
const w = new FleetWatcher({ ...defaultWatcherOptions(), rescanMs: 3_600_000 });
w.once('snapshot', (snap) => {
  const ms = Date.now() - t0;
  console.log(`first snapshot in ${ms} ms, ${snap.sessions.length} sessions, ${snap.tickets.length} waiting`);
  for (const s of snap.sessions) {
    const ago = Math.round((snap.at - s.lastActivity) / 60_000);
    console.log(`${s.status.padEnd(8)} ${String(ago).padStart(5)}m  ${s.project.padEnd(28)} ${(s.title ?? '').slice(0, 40).padEnd(40)} ${s.currentTool ?? ''}`);
  }
  for (const t of snap.tickets) console.log(`TICKET ${t.kind} ${t.sessionId.slice(0, 8)}: ${t.title.slice(0, 100)}`);
  console.log(`rss ${Math.round(process.memoryUsage().rss / 1e6)} MB`);
  w.stop();
  process.exit(0);
});
w.start();
