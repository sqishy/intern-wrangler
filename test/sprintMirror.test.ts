import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { decide, hashText, readMirrorConfig, snapshotText } from '../src/main/sprintMirror';
import { parseSprint } from '../src/core/sprint';

describe('sprint push decisions (the app checks, not Haiku)', () => {
  const st = { hash: hashText('a'), at: 1_000_000, ok: true, detail: '' };
  it('does nothing when the file is unchanged or a push is running', () => {
    expect(decide({ hash: hashText('a'), state: st, now: 9e12, minMinutes: 15, running: false })).toEqual({ kind: 'none' });
    expect(decide({ hash: hashText('b'), state: st, now: 9e12, minMinutes: 15, running: true })).toEqual({ kind: 'none' });
  });
  it('waits out minMinutes since the last push, then pushes', () => {
    expect(decide({ hash: hashText('b'), state: st, now: st.at + 60_000, minMinutes: 15, running: false })).toEqual({ kind: 'wait', until: st.at + 15 * 60_000 });
    expect(decide({ hash: hashText('b'), state: st, now: st.at + 15 * 60_000, minMinutes: 15, running: false })).toEqual({ kind: 'push' });
  });
});

describe('sprint push config and snapshot', () => {
  it('is off without a config file', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-'));
    expect(readMirrorConfig(d)).toBeNull();
    fs.writeFileSync(path.join(d, 'sprint-mirror.json'), JSON.stringify({ artifact: ' abc ' }));
    expect(readMirrorConfig(d)).toEqual({ artifact: 'abc', url: null, minMinutes: 15 });
  });
  it('adds a pushed line the parser ignores', () => {
    const s = snapshotText('# Sprint\n\n## G\n- [ ] One', new Date(2026, 11, 7, 8, 5), 75);
    expect(s.split('\n')[0]).toMatch(/^<!-- pushed: .*; week left: 75 -->$/);
    const p = parseSprint(s);
    expect(p.title).toBe('Sprint');
    expect(p.goals[0].items).toHaveLength(1);
  });
});
