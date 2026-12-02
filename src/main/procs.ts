// Is a claude process still running? Cheap check every time (process.kill(pid, 0)); its start time is checked against the
// process list now and then, because Windows reuses pids. The process list comes from one PowerShell query (~0.4 s on one
// core), run in the background, at most every `minGapMs` and only when there is a pid it has not verified yet.
import { execFile } from 'node:child_process';

export class PidChecker {
  private starts = new Map<number, number>(); // pid -> start time (ms), from the last process list
  private listedAt = 0;
  private running = false;
  private wanted = false;

  constructor(private minGapMs = 60_000, private onChange: () => void = () => {}) {}

  /** true / false, or null while it cannot tell. */
  alive = (pid: number, started: number | null): boolean | null => {
    try { process.kill(pid, 0); } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'EPERM' ? this.checkStart(pid, started) : false;
    }
    return this.checkStart(pid, started);
  };

  private checkStart(pid: number, started: number | null): boolean {
    if (started == null) return true;
    const known = this.starts.get(pid);
    if (known === undefined) { this.refresh(); return true; } // not verified yet: trust it until the list comes back
    return Math.abs(known - started) < 2000; // a different process got the pid
  }

  private refresh(): void {
    if (process.platform !== 'win32') return;
    this.wanted = true;
    if (this.running || Date.now() - this.listedAt < this.minGapMs) return;
    this.running = true;
    this.wanted = false;
    const ps = "Get-CimInstance Win32_Process -Property ProcessId,CreationDate | ForEach-Object { '{0},{1}' -f $_.ProcessId,([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }";
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 15_000 }, (err, out) => {
      this.running = false;
      this.listedAt = Date.now();
      if (err) return;
      const m = new Map<number, number>();
      for (const line of String(out).split(/\r?\n/)) {
        const [pid, st] = line.split(',');
        if (pid && st) m.set(Number(pid), Number(st));
      }
      this.starts = m;
      this.onChange();
      if (this.wanted) setTimeout(() => this.refresh(), this.minGapMs);
    });
  }
}
