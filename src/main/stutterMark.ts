// "Mark stutter": he is chasing a rare audio stutter. Ctrl+Alt+M (global, while the app runs) or the header button appends a marker line
// to the CPU logger's file for today, E:/cpu-log/cpu-YYYY-MM-DD.csv (the logger writes per-second CPU there; columns
// time,process,pid,cpu_pct_of_one_core,mem_mb), so the moment can be found later. The line is written even when the logger is not running.
import * as fs from 'node:fs';
import * as path from 'node:path';

export const CPU_LOG_DIR = 'E:/cpu-log';
const two = (n: number) => String(n).padStart(2, '0');

export function markStutter(dir = CPU_LOG_DIR, now = new Date()): { ok: boolean; at: number; file: string; error: string } {
  const day = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
  const file = path.join(dir, `cpu-${day}.csv`);
  const time = `${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(file)) fs.writeFileSync(file, 'time,process,pid,cpu_pct_of_one_core,mem_mb\r\n');
    fs.appendFileSync(file, `${time},_MARK_,0,0,0\r\n`);
    return { ok: true, at: now.getTime(), file, error: '' };
  } catch (e) {
    return { ok: false, at: now.getTime(), file, error: (e as Error).message };
  }
}
