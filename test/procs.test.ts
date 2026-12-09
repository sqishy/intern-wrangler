import { describe, expect, it } from 'vitest';
import { parsePs } from '../src/main/procs';

describe('parsePs', () => {
  it('reads pids, start times and the claude processes from macOS ps output', () => {
    const out = [
      '    1 Mon Dec  7 08:00:01 2026     /sbin/launchd',
      '47605 Wed Dec  9 07:13:37 2026     claude --permission-mode auto',
      '62850 Wed Dec  9 07:36:49 2026     /Users/me/.local/bin/claude --session-id c3ca11f8-5d7a --settings /Users/me/Library/Application Support/x.json',
      '62900 Wed Dec  9 07:40:00 2026     /bin/zsh -c claude-code-helper',
      '63000 Wed Dec  9 07:41:00 2026     /Applications/Claude.app/Contents/MacOS/Claude',
      'garbage',
    ].join('\n');
    const r = parsePs(out);
    expect(r.starts.size).toBe(5);
    expect(r.starts.get(47605)).toBe(new Date(2026, 11, 9, 7, 13, 37).getTime());
    expect(r.claude.map((c) => c.pid)).toEqual([47605, 62850]);
    expect(r.claude[1].cmd).toContain('--session-id c3ca11f8-5d7a');
  });

  it('parses the real ps on this machine', () => {
    if (process.platform === 'win32') return;
    const { execFileSync } = require('node:child_process');
    const r = parsePs(execFileSync('ps', ['-axww', '-o', 'pid=,lstart=,args='], { env: { ...process.env, LC_ALL: 'C' }, encoding: 'utf8' }));
    expect(r.starts.get(process.pid)).toBeGreaterThan(0);
  });
});
