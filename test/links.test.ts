import { describe, expect, it } from 'vitest';
import { findLinks } from '../src/core/links';

const pick = (s: string) => findLinks(s).map((l) => ({ text: s.slice(l.start, l.end), target: l.target, kind: l.kind, relative: l.relative }));

describe('findLinks', () => {
  it('finds a Windows path in prose, without the full stop', () => {
    expect(pick('The quest is ready to read: C:/Users/me/IdeaProjects/cobblemon-adventure-world/docs/quests/gowai_ekans.md. It now')).toEqual([
      { text: 'C:/Users/me/IdeaProjects/cobblemon-adventure-world/docs/quests/gowai_ekans.md', target: 'C:/Users/me/IdeaProjects/cobblemon-adventure-world/docs/quests/gowai_ekans.md', kind: 'path', relative: false },
    ]);
  });
  it('handles backslashes, backticks, brackets and trailing punctuation', () => {
    expect(pick('see `C:\\x\\y.txt`, (C:/a/b.md) and [C:/c/d].').map((l) => l.target)).toEqual(['C:\\x\\y.txt', 'C:/a/b.md', 'C:/c/d']);
  });
  it('keeps spaces inside quotes', () => {
    expect(pick('open "C:/Program Files/App/x.exe" now').map((l) => l.target)).toEqual(['C:/Program Files/App/x.exe']);
  });
  it('strips :line:col for opening but links the whole thing', () => {
    expect(pick('at C:/src/a.ts:12:3: error')).toEqual([{ text: 'C:/src/a.ts:12:3', target: 'C:/src/a.ts', kind: 'path', relative: false }]);
  });
  it('turns Git Bash paths into drive paths', () => {
    expect(pick('cd /c/Users/me/x && ls').map((l) => l.target)).toEqual(['C:/Users/me/x']);
  });
  it('finds URLs and keeps balanced parentheses', () => {
    expect(pick('docs: https://en.wikipedia.org/wiki/Foo_(bar). Also (https://example.com/a).').map((l) => l.target))
      .toEqual(['https://en.wikipedia.org/wiki/Foo_(bar)', 'https://example.com/a']);
  });
  it('does not take URL pieces as paths', () => {
    expect(pick('https://code.claude.com/docs/en/hooks')).toHaveLength(1);
  });
  it('marks relative paths, skips versions', () => {
    expect(pick('edit docs/NOTES.md and src/core/links.ts:5, Claude Code v2.1.334, TODO.md')).toEqual([
      { text: 'docs/NOTES.md', target: 'docs/NOTES.md', kind: 'path', relative: true },
      { text: 'src/core/links.ts:5', target: 'src/core/links.ts', kind: 'path', relative: true },
      { text: 'TODO.md', target: 'TODO.md', kind: 'path', relative: true },
    ]);
  });
  it('finds home paths', () => {
    expect(pick('in ~/.claude/fleet/names/x.json').map((l) => l.target)).toEqual(['~/.claude/fleet/names/x.json']);
  });
  it('finds macOS absolute paths, not slash commands', () => {
    expect(pick('wrote /Users/me/IdeaProjects/x/docs/NOTES.md:12, then /clear').map((l) => l.target)).toEqual(['/Users/me/IdeaProjects/x/docs/NOTES.md']);
    expect(pick('open `/tmp/a b/c.txt` or (/var/log/x.log).').map((l) => l.target)).toContain('/var/log/x.log');
  });
});
