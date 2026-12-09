import { describe, expect, it } from 'vitest';
import { joinPath, pathOfFileUrl } from '../src/renderer/mdViewer';

describe('Markdown viewer paths', () => {
  it('joins relative links on macOS and on Windows', () => {
    expect(joinPath('/Users/me/repo/docs', '../TODO.md')).toBe('/Users/me/repo/TODO.md');
    expect(joinPath('/Users/me/repo', './docs/NOTES.md')).toBe('/Users/me/repo/docs/NOTES.md');
    expect(joinPath('C:/repo/docs', '../TODO.md')).toBe('C:\\repo\\TODO.md');
  });
  it('reads file:/// links on both', () => {
    expect(pathOfFileUrl('file:///Users/me/a%20b.md')).toBe('/Users/me/a b.md');
    expect(pathOfFileUrl('file:///C:/repo/x.md')).toBe('C:/repo/x.md');
  });
});
