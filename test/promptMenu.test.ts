import { describe, expect, it } from 'vitest';
import { parseMenu } from '../src/core/promptMenu';

// The bottom of a real permission prompt (Claude Code 2.1.334, 2026-12-02, 97 columns, screen text from xterm).
const REAL = [
  ' Bash command',
  ' Tip: auto mode handles these prompts for you - choose "switch to auto mode" below',
  ' Create perm-test-dir folder',
  '',
  ' mkdir perm-test-dir',
  '',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  '   2. Yes, and always allow access to',
  '      C:/Users/me/IdeaProjects/agent-ide/scratch from this project',
  '   3. Yes, and switch to auto mode · auto mode handles these prompts for',
  '      you',
  '   4. No',
  '',
  ' Esc to cancel · Tab to amend',
];

describe('parseMenu', () => {
  it('reads the permission prompt: question, numbered items, wrapped labels joined, the selected one', () => {
    const m = parseMenu(REAL)!;
    expect(m.question).toBe('Do you want to proceed?');
    expect(m.items.map((i) => i.n)).toEqual([1, 2, 3, 4]);
    expect(m.items[0]).toEqual({ n: 1, label: 'Yes', selected: true });
    expect(m.items[1].label).toBe('Yes, and always allow access to C:/Users/me/IdeaProjects/agent-ide/scratch from this project');
    expect(m.items[2].label).toBe('Yes, and switch to auto mode · auto mode handles these prompts for you');
    expect(m.items[3].label).toBe('No');
  });
  it('takes the last menu on screen, not a numbered list higher up', () => {
    const m = parseMenu(['Steps:', '1. read', '2. fix', '', ...REAL])!;
    expect(m.items).toHaveLength(4);
  });
  it('no menu: null', () => {
    expect(parseMenu(['> say hi', '', '● Hi there']))?.toBeNull();
    expect(parseMenu(['1. only one']))?.toBeNull();
  });
});
