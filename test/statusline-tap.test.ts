import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const PY = process.platform === 'win32' ? 'python' : 'python3';
const TAP = path.resolve(__dirname, '..', 'hooks', 'statusline_tap.py');
let dir: string;
let downstream: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ide-tap-'));
  // Stand-in for the user's statusline.py (same shape: json.load(sys.stdin), print without newline).
  downstream = path.join(dir, 'statusline.py');
  fs.writeFileSync(downstream, 'import sys, json\nd = json.load(sys.stdin)\nprint(f"{d[\'context_window\'][\'used_percentage\']}% - {sys.argv[0][-13:]}", end="")\n');
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const PAYLOAD = JSON.stringify({
  session_id: 'abc-123', transcript_path: 'C:\\x\\abc.jsonl', cwd: 'C:\\x', model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' },
  cost: { total_cost_usd: 1 }, prompt_cache: { warm: true },
  context_window: { context_window_size: 1000000, used_percentage: 22, current_usage: { input_tokens: 1, cache_read_input_tokens: 219999, cache_creation_input_tokens: 0 } },
  rate_limits: { seven_day: { used_percentage: 80, resets_at: 1796497200 } },
});
const run = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(PY, [TAP, ...args], { input: PAYLOAD, env: { ...process.env, AGENT_IDE_FLEET_DIR: path.join(dir, 'fleet'), ...env } });

describe('statusline_tap.py', () => {
  it('prints exactly what the real status line prints and saves a snapshot', () => {
    const direct = spawnSync(PY, [downstream], { input: PAYLOAD });
    const r = run([PY, downstream]);
    expect(r.status).toBe(0);
    expect(r.stdout.toString('utf8')).toBe(direct.stdout.toString('utf8'));
    expect(r.stdout.toString('utf8')).toContain('22%');
    const snap = JSON.parse(fs.readFileSync(path.join(dir, 'fleet', 'status', 'abc-123.json'), 'utf8'));
    expect(snap.context_window.used_percentage).toBe(22);
    expect(snap.rate_limits.seven_day.used_percentage).toBe(80);
    expect(snap.cost).toBeUndefined(); // only the fields the app reads
    expect(typeof snap.ts).toBe('number');
    expect(fs.readdirSync(path.join(dir, 'fleet', 'status'))).toEqual(['abc-123.json']); // no temp files left
  });

  it('keeps the status line working when the snapshot cannot be written', () => {
    const blocker = path.join(dir, 'not-a-folder');
    fs.writeFileSync(blocker, 'x');
    const r = run([PY, downstream], { AGENT_IDE_FLEET_DIR: blocker });
    expect(r.status).toBe(0);
    expect(r.stdout.toString('utf8')).toContain('22%');
  });

  it('runs a non-python downstream command as a child process, and nothing when none is given', () => {
    const r = run([process.execPath, '-e', 'process.stdin.on("data",d=>process.stdout.write("node:"+JSON.parse(d).session_id))']);
    expect(r.stdout.toString()).toBe('node:abc-123');
    expect(run([]).stdout.toString()).toBe('');
  });
});
