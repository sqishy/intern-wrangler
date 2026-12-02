import { describe, expect, it } from 'vitest';
import { accountForUnknown } from '../src/core/liveness';

describe('sessions with no recorded process', () => {
  it('a command line that names the session ties it to that process', () => {
    const r = accountForUnknown([{ id: 'abc-123', lastActivity: 1 }], new Set(), [{ pid: 7, cmd: 'claude.exe --resume abc-123 --settings x' }]);
    expect(r.alive.get('abc-123')).toBe(7);
    expect(r.gone.size).toBe(0);
  });
  it('only as many unknown sessions can run as there are unaccounted claude processes; the most recent are kept', () => {
    const unknown = [{ id: 'old', lastActivity: 1 }, { id: 'new', lastActivity: 9 }, { id: 'mid', lastActivity: 5 }];
    const procs = [{ pid: 1, cmd: 'claude.exe' }, { pid: 2, cmd: 'claude.exe' }, { pid: 3, cmd: 'claude.exe' }];
    const r = accountForUnknown(unknown, new Set([1]), procs); // pid 1 belongs to a known session
    expect([...r.gone]).toEqual(['old']);
    expect(accountForUnknown(unknown, new Set([1, 2, 3]), procs).gone.size).toBe(3);
    expect(accountForUnknown(unknown, new Set(), procs).gone.size).toBe(0);
  });
});
