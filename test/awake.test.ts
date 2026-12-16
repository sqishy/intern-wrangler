import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { describeTimers, keepAwake, readAwake, releaseAwake, type PowerApi, type SleepTimers } from '../src/fleet/awake';

let dir: string;
let timers: SleepTimers;
let writes: SleepTimers[];
const fake: PowerApi = { read: () => ({ ...timers }), write: (t) => { timers = { ...t }; writes.push({ ...t }); } };
const HIS: SleepTimers = { standby_ac: 7200, standby_dc: 0, hibernate_ac: 14400, hibernate_dc: 0 };

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ide-awake-')); timers = { ...HIS }; writes = []; });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('keep awake', () => {
  it('the first holder saves and turns sleep off; the last one out restores', () => {
    expect(keepAwake(dir, 'a', 'run', fake)).toMatchObject({ holders: 1, turnedOff: true });
    expect(timers).toEqual({ standby_ac: 0, standby_dc: 0, hibernate_ac: 0, hibernate_dc: 0 });
    expect(keepAwake(dir, 'b', 'render', fake)).toMatchObject({ holders: 2, turnedOff: false });
    expect(writes).toHaveLength(1);
    expect(readAwake(dir).saved).toEqual(HIS);
    expect(releaseAwake(dir, 'a', fake)).toMatchObject({ released: true, restored: null, left: 1 });
    expect(timers.standby_ac).toBe(0);
    expect(releaseAwake(dir, 'b', fake)).toMatchObject({ released: true, left: 0 });
    expect(timers).toEqual(HIS);
    expect(readAwake(dir)).toMatchObject({ holders: [], saved: null });
  });

  it('asking twice keeps one entry and updates why; releasing a non-holder changes nothing', () => {
    keepAwake(dir, 'a', 'one', fake);
    keepAwake(dir, 'a', 'two', fake);
    expect(readAwake(dir).holders).toEqual([expect.objectContaining({ session_id: 'a', why: 'two' })]);
    expect(releaseAwake(dir, 'zzz', fake)).toMatchObject({ released: false, restored: null, left: 1 });
    expect(timers.standby_ac).toBe(0);
  });

  it('release all (the app\'s "Restore sleep now") restores at once', () => {
    keepAwake(dir, 'a', 'x', fake);
    keepAwake(dir, 'b', 'y', fake);
    expect(releaseAwake(dir, null, fake)).toMatchObject({ released: true, left: 0 });
    expect(timers).toEqual(HIS);
  });

  it('describes timers in hours and minutes', () => {
    expect(describeTimers(HIS)).toBe('sleep after 2 h, hibernate after 4 h (plugged in)');
    expect(describeTimers({ ...HIS, standby_ac: 900, hibernate_ac: 0 })).toBe('sleep after 15 min, hibernate after never (plugged in)');
  });
});
