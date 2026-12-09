import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { unfinishedSubagents } from '../src/core/subagents';

let dir: string;
let main: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ide-idle-')); main = path.join(dir, 'S.jsonl'); fs.mkdirSync(path.join(dir, 'S', 'subagents'), { recursive: true }); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
const sub = (name: string, lines: unknown[], meta?: unknown) => {
  fs.writeFileSync(path.join(dir, 'S', 'subagents', `${name}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  if (meta) fs.writeFileSync(path.join(dir, 'S', 'subagents', `${name}.meta.json`), JSON.stringify(meta));
};

describe('the host update waits for subagents (his condition 2026-12-09)', () => {
  it('counts a subagent between turns that waits on its own background job', () => {
    sub('agent-a', [{ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'render started, waiting' }] } }]);
    expect(unfinishedSubagents(main)).toBe(1);
  });
  it('counts a working one', () => {
    sub('agent-a', [{ type: 'assistant', message: { stop_reason: 'tool_use', content: [] } }]);
    expect(unfinishedSubagents(main)).toBe(1);
  });
  it('does not count one that handed back, finished, or went quiet over 30 min ago', () => {
    sub('agent-a', [{ type: 'user', toolEndsTurn: true, message: { content: [] } }]);
    sub('agent-b', [{ type: 'assistant', message: { stop_reason: 'end_turn', content: [] } }], { finished: true });
    sub('agent-c', [{ type: 'assistant', message: { stop_reason: 'tool_use', content: [] } }]);
    const old = new Date(Date.now() - 31 * 60_000);
    fs.utimesSync(path.join(dir, 'S', 'subagents', 'agent-c.jsonl'), old, old);
    expect(unfinishedSubagents(main)).toBe(0);
  });
  it('no subagents folder: none', () => { expect(unfinishedSubagents(path.join(dir, 'X.jsonl'))).toBe(0); });
});
