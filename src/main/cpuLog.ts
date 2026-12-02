// Logs CPU % of every app process once a second (app.getAppMetrics) to a CSV, with a free-text phase label
// so a test can mark "idle", "streaming", "typing".
import { app } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';

export class CpuLog {
  private timer: NodeJS.Timeout | null = null;
  phase = 'start';
  private t0 = Date.now();

  constructor(readonly file: string) {}

  start(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, 't_s,phase,pid,type,cpu_pct,idle_wakeups_per_s,working_set_mb\n');
    app.getAppMetrics(); // the first reading is a baseline
    this.timer = setInterval(() => this.sample(), 1000);
  }

  private sample(): void {
    const t = ((Date.now() - this.t0) / 1000).toFixed(1);
    const rows = app.getAppMetrics().map((m) =>
      [t, this.phase, m.pid, m.type, m.cpu.percentCPUUsage.toFixed(2), m.cpu.idleWakeupsPerSecond, (m.memory.workingSetSize / 1024).toFixed(1)].join(','));
    fs.appendFileSync(this.file, rows.join('\n') + '\n');
  }

  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
