// Which claude processes are running. Cheap check for a known pid every time (process.kill(pid, 0)); the full list of
// claude processes (pid, start time, command line) comes from one PowerShell query on Windows (~0.4 s on one core) or `ps` elsewhere, run in the
// background at start and then every `everyMs`. The start time tells a reused pid apart; the list also lets the watcher
// tell whether a session whose pid the hooks never recorded has ended (see FleetWatcher, claudeProcesses).
import { execFile } from 'node:child_process';

export interface ClaudeProc { pid: number; started: number; cmd: string }

export class PidChecker {
  private starts = new Map<number, number>(); // pid -> start time (ms), all processes, from the last list
  private claude: ClaudeProc[] | null = null;
  private running = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(private everyMs = 120_000, private onChange: () => void = () => {}) {}

  start(): void {
    this.refresh();
    this.timer = setInterval(() => this.refresh(), this.everyMs);
    this.timer.unref();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); }

  /** true / false, or null while it cannot tell. */
  alive = (pid: number, started: number | null): boolean | null => {
    try { process.kill(pid, 0); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EPERM') return false;
    }
    if (started == null) return true;
    const known = this.starts.get(pid);
    if (known === undefined) return true; // started after the last list: trust it until the next one
    return Math.abs(known - started) < 2000; // otherwise a different process got the pid
  };

  /** The claude.exe processes from the last list (null before the first one). */
  claudeProcesses = (): ClaudeProc[] | null => this.claude;

  private refresh(): void {
    if (this.running) return;
    this.running = true;
    const done = (list: { starts: Map<number, number>; claude: ClaudeProc[] } | null) => {
      this.running = false;
      if (!list) return;
      this.starts = list.starts;
      this.claude = list.claude;
      this.onChange();
    };
    if (process.platform !== 'win32') {
      execFile('ps', ['-axww', '-o', 'pid=,lstart=,args='], { env: { ...process.env, LC_ALL: 'C' }, timeout: 20_000, maxBuffer: 16 * 1024 * 1024 }, (err, out) => {
        if (err) console.warn(`[procs] ps: ${err}`);
        done(err ? null : parsePs(String(out)));
      });
      return;
    }
    const ps = "Get-CimInstance Win32_Process -Property ProcessId,CreationDate,Name,CommandLine | ForEach-Object { " +
      "$c = if ($_.Name -eq 'claude.exe') { $_.CommandLine } else { '' }; " +
      "'{0}|{1}|{2}|{3}' -f $_.ProcessId,([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(),$_.Name,$c }";
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 20_000, maxBuffer: 8 * 1024 * 1024 }, (err, out) => {
      if (err) { console.warn(`[procs] powershell: ${err}`); done(null); return; }
      const starts = new Map<number, number>();
      const claude: ClaudeProc[] = [];
      for (const line of String(out).split(/\r?\n/)) {
        const [pid, st, name, ...cmd] = line.split('|');
        if (!pid || !st) continue;
        starts.set(Number(pid), Number(st));
        if (/^claude\.exe$/i.test(name)) claude.push({ pid: Number(pid), started: Number(st), cmd: cmd.join('|') });
      }
      done({ starts, claude });
    });
  }
}

/** macOS/Linux: `ps -axww -o pid=,lstart=,args=` under LC_ALL=C, e.g. `47605 Wed Dec  9 07:13:37 2026     claude --resume <id>`. */
export function parsePs(out: string): { starts: Map<number, number>; claude: ClaudeProc[] } {
  const starts = new Map<number, number>();
  const claude: ClaudeProc[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const started = Date.parse(m[2]);
    if (Number.isNaN(started)) continue;
    starts.set(pid, started);
    const cmd = m[3].trim();
    if (/(^|\/)claude$/.test(cmd.split(' ')[0])) claude.push({ pid, started, cmd });
  }
  return { starts, claude };
}
