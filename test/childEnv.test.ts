import { describe, expect, it } from 'vitest';
import { childEnv } from '../src/main/ptyHost';

describe('childEnv', () => {
  it('gives hosted sessions full colour whatever the app inherited', () => {
    const env = childEnv({
      PATH: 'x', NO_COLOR: '1', FORCE_COLOR: '0', TERMINAL_EMULATOR: 'JetBrains-JediTerm', TERM_SESSION_ID: 'a', WT_SESSION: 'b',
      TERM: 'dumb', CLAUDECODE: '1', CLAUDE_CODE_CHILD_SESSION: '1',
    });
    expect(env).toEqual({ PATH: 'x', TERM: 'xterm-256color', COLORTERM: 'truecolor', CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' });
  });
});
