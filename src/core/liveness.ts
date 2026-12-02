// Sessions whose claude process the hooks never recorded (they started before the hook did, and have had no event since):
// account for them with the list of running claude.exe processes. Pure.
//
// 1. A claude process whose command line names the session (claude --resume <id>, --session-id <id>) is that session.
// 2. Every other running claude process not already known to belong to a session could be any of the unknown sessions, so at
//    most that many of them can be running: the most recently active ones are kept, the rest are taken as gone.
// Errs towards showing: helper claude processes only make the count larger.

export interface UnknownSession { id: string; lastActivity: number }
export interface Proc { pid: number; cmd: string }

export function accountForUnknown(unknown: UnknownSession[], knownPids: Set<number>, procs: Proc[]): { alive: Map<string, number>; gone: Set<string> } {
  const alive = new Map<string, number>();
  const claimed = new Set(knownPids);
  for (const s of unknown) {
    const p = procs.find((x) => !claimed.has(x.pid) && x.cmd.includes(s.id));
    if (p) { alive.set(s.id, p.pid); claimed.add(p.pid); }
  }
  const free = procs.filter((p) => !claimed.has(p.pid)).length;
  const rest = unknown.filter((s) => !alive.has(s.id)).sort((a, b) => b.lastActivity - a.lastActivity);
  const gone = new Set(rest.slice(free).map((s) => s.id));
  return { alive, gone };
}
