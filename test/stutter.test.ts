import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { markStutter } from '../src/main/stutterMark';

it('appends a marker line to the day file, with the header when the file is new', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-log-'));
  const at = new Date(2026, 11, 2, 14, 31, 7);
  expect(markStutter(dir, at).ok).toBe(true);
  markStutter(dir, new Date(2026, 11, 2, 14, 31, 9));
  expect(fs.readFileSync(path.join(dir, 'cpu-2026-12-02.csv'), 'utf8')).toBe('time,process,pid,cpu_pct_of_one_core,mem_mb\r\n14:31:07,_MARK_,0,0,0\r\n14:31:09,_MARK_,0,0,0\r\n');
  fs.rmSync(dir, { recursive: true, force: true });
});
