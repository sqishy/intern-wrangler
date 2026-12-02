import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const HOOK = path.resolve(__dirname, '..', 'hooks', 'fleet-hook.mjs');
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ide-hook-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function runHook(input: string) {
  const r = spawnSync(process.execPath, [HOOK], { input, env: { ...process.env, AGENT_IDE_FLEET_DIR: dir }, encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
const lines = () => {
  const f = path.join(dir, 'events.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
};

describe('fleet-hook.mjs', () => {
  it('appends one line per payload with the fields the app reads, and stays silent', () => {
    const payload = {
      session_id: 'abc', transcript_path: 'C:\\Users\\x\\.claude\\projects\\p\\abc.jsonl', cwd: 'C:\\Users\\x\\proj',
      hook_event_name: 'Notification', permission_mode: 'default',
      message: 'Claude needs your permission to use Bash', notification_type: 'permission_prompt',
      tool_input: { command: 'rm -rf /' }, // not kept
    };
    const r = runHook(JSON.stringify(payload));
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('');
    runHook(JSON.stringify({ session_id: 'abc', hook_event_name: 'UserPromptSubmit', prompt: 'x'.repeat(1000) }));
    const got = lines();
    expect(got).toHaveLength(2);
    expect(got[0]).toMatchObject({ event: 'Notification', session_id: 'abc', cwd: 'C:\\Users\\x\\proj', notification_type: 'permission_prompt', transcript_path: payload.transcript_path });
    expect(got[0].tool_input).toBeUndefined();
    expect(typeof got[0].ts).toBe('number');
    expect(got[1].prompt).toHaveLength(300);
  });

  it('ignores garbage and empty input, still exiting 0', () => {
    expect(runHook('not json').code).toBe(0);
    expect(runHook('').code).toBe(0);
    expect(runHook('{"no_session":1}').code).toBe(0);
    expect(lines()).toEqual([]);
  });

  it('records every lifecycle event it is wired to', () => {
    for (const ev of ['SessionStart', 'UserPromptSubmit', 'Notification', 'Stop', 'SessionEnd']) {
      runHook(JSON.stringify({ session_id: 's', hook_event_name: ev, source: 'startup', reason: 'other' }));
    }
    expect(lines().map((l) => l.event)).toEqual(['SessionStart', 'UserPromptSubmit', 'Notification', 'Stop', 'SessionEnd']);
  });
});

describe('fleet-hook.mjs: Stop background tasks', () => {
  it('keeps a short form of background_tasks, and never loses the event over odd values', () => {
    runHook(JSON.stringify({ session_id: 's', hook_event_name: 'Stop', background_tasks: [
      { id: 'b1', type: 'shell', command: 'x'.repeat(500), nested: { a: 1 }, running: true }, 'plain', 7, null,
    ] }));
    const [e] = lines();
    expect(e.event).toBe('Stop');
    expect(e.background_tasks).toHaveLength(4);
    expect(e.background_tasks[0]).toEqual({ id: 'b1', type: 'shell', command: 'x'.repeat(200), running: true });
    expect(e.background_tasks.slice(1)).toEqual(['plain', 7, null]);
  });
});
