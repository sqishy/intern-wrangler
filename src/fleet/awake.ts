// Keep the PC awake (his ask, 2026-12-16): sessions join a shared "keep awake" list. The first one in turns Windows' idle sleep and
// hibernate timers off (after saving them in awake.json); when the last one leaves, the saved timers are put back. Shown on the
// Resources tab. Why timers and not SetThreadExecutionState: on his PC a keep-awake request did not stop idle sleep (15 Dec, the PC
// slept after its 2 h timer with the request held), while `powercfg /change` works without admin.
// File: <fleet>/awake.json, changed only under the mutex locks/._awake.mutex.
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { readJson, withMutex, writeJson } from './store';

/** Timer values in seconds (0 = never), as powercfg reports them. */
export interface SleepTimers { standby_ac: number; standby_dc: number; hibernate_ac: number; hibernate_dc: number }
export interface AwakeHolder { session_id: string; since: number; why: string }
export interface AwakeFile { holders: AwakeHolder[]; saved: SleepTimers | null; saved_at: number | null }

/** How the timers are read and set; tests pass a fake. */
export interface PowerApi { read(): SleepTimers; write(t: SleepTimers): void }

function powercfg(args: string[]): string {
  return execFileSync('powercfg', args, { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
}

function readSetting(alias: 'STANDBYIDLE' | 'HIBERNATEIDLE'): { ac: number; dc: number } {
  const out = powercfg(['/q', 'SCHEME_CURRENT', 'SUB_SLEEP', alias]);
  const ac = /Current AC Power Setting Index:\s*0x([0-9a-f]+)/i.exec(out);
  const dc = /Current DC Power Setting Index:\s*0x([0-9a-f]+)/i.exec(out);
  if (!ac || !dc) throw new Error(`powercfg: could not read ${alias}`);
  return { ac: parseInt(ac[1], 16), dc: parseInt(dc[1], 16) };
}

export const windowsPower: PowerApi = {
  read() {
    const s = readSetting('STANDBYIDLE');
    const h = readSetting('HIBERNATEIDLE');
    return { standby_ac: s.ac, standby_dc: s.dc, hibernate_ac: h.ac, hibernate_dc: h.dc };
  },
  write(t) {
    // Index values in seconds; setactive applies them to the scheme in use.
    powercfg(['/setacvalueindex', 'SCHEME_CURRENT', 'SUB_SLEEP', 'STANDBYIDLE', String(t.standby_ac)]);
    powercfg(['/setdcvalueindex', 'SCHEME_CURRENT', 'SUB_SLEEP', 'STANDBYIDLE', String(t.standby_dc)]);
    powercfg(['/setacvalueindex', 'SCHEME_CURRENT', 'SUB_SLEEP', 'HIBERNATEIDLE', String(t.hibernate_ac)]);
    powercfg(['/setdcvalueindex', 'SCHEME_CURRENT', 'SUB_SLEEP', 'HIBERNATEIDLE', String(t.hibernate_dc)]);
    powercfg(['/setactive', 'SCHEME_CURRENT']);
  },
};

const NEVER: SleepTimers = { standby_ac: 0, standby_dc: 0, hibernate_ac: 0, hibernate_dc: 0 };
const file = (dir: string) => path.join(dir, 'awake.json');

export function readAwake(dir: string): AwakeFile {
  return readJson<AwakeFile>(file(dir)) ?? { holders: [], saved: null, saved_at: null };
}

/** Join the keep-awake list. The first holder saves the timers and turns sleep off. Asking again only updates `why`. */
export function keepAwake(dir: string, sessionId: string, why: string, power: PowerApi = windowsPower): { holders: number; turnedOff: boolean; saved: SleepTimers | null } {
  return withMutex(dir, '_awake', () => {
    const a = readAwake(dir);
    let turnedOff = false;
    if (!a.saved) {
      a.saved = power.read();
      a.saved_at = Date.now();
      power.write(NEVER);
      turnedOff = true;
    }
    const mine = a.holders.find((x) => x.session_id === sessionId);
    if (mine) mine.why = why || mine.why;
    else a.holders.push({ session_id: sessionId, since: Date.now(), why: why || 'unspecified' });
    writeJson(file(dir), a);
    return { holders: a.holders.length, turnedOff, saved: a.saved };
  });
}

/** Leave the list (all of it with `all`, for the app's "restore now"). When nobody is left, the saved timers go back. */
export function releaseAwake(dir: string, sessionId: string | null, power: PowerApi = windowsPower): { released: boolean; restored: SleepTimers | null; left: number } {
  return withMutex(dir, '_awake', () => {
    const a = readAwake(dir);
    const before = a.holders.length;
    a.holders = sessionId === null ? [] : a.holders.filter((x) => x.session_id !== sessionId);
    const released = a.holders.length < before;
    let restored: SleepTimers | null = null;
    if (!a.holders.length && a.saved) {
      power.write(a.saved);
      restored = a.saved;
      a.saved = null;
      a.saved_at = null;
    }
    if (released || restored) writeJson(file(dir), a);
    return { released, restored, left: a.holders.length };
  });
}

/** "sleep after 2 h, hibernate after 4 h" (plugged in), for messages and the tab. */
export function describeTimers(t: SleepTimers): string {
  const d = (s: number) => (s === 0 ? 'never' : s % 3600 === 0 ? `${s / 3600} h` : `${Math.round(s / 60)} min`);
  return `sleep after ${d(t.standby_ac)}, hibernate after ${d(t.hibernate_ac)} (plugged in)`;
}
