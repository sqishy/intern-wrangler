// Which claude processes are running. Cheap check for a known pid every time (process.kill(pid, 0)); the full list of
// claude.exe processes (pid, start time, command line) comes from one PowerShell query (~0.4 s on one core), run in the
// background at start and then every `everyMs`. The start time tells a reused pid apart; the list also lets the watcher
// account for sessions whose pid the hooks never recorded (see FleetWatcher, claudeProcesses).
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
    if (process.platform !== 'win32' || this.running) return;
    this.running = true;
    const ps = "Get-CimInstance Win32_Process -Property ProcessId,CreationDate,Name,CommandLine | ForEach-Object { " +
      "$c = if ($_.Name -eq 'claude.exe') { $_.CommandLine } else { '' }; " +
      "'{0}|{1}|{2}|{3}' -f $_.ProcessId,([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(),$_.Name,$c }";
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 20_000, maxBuffer: 8 * 1024 * 1024 }, (err, out) => {
      this.running = false;
      if (err) return;
      const starts = new Map<number, number>();
      const claude: ClaudeProc[] = [];
      for (const line of String(out).split(/\r?\n/)) {
        const [pid, st, name, ...cmd] = line.split('|');
        if (!pid || !st) continue;
        starts.set(Number(pid), Number(st));
        if (/^claude\.exe$/i.test(name)) claude.push({ pid: Number(pid), started: Number(st), cmd: cmd.join('|') });
      }
      this.starts = starts;
      this.claude = claude;
      this.onChange();
    });
  }
}
