import { describe, expect, it } from 'vitest';
import { parseTodo } from '../src/core/todoFormat';

const SAMPLE = [
  '# To do',
  '',
  'Intro prose the app does not show.',
  '- even a list here is fine',
  '',
  '## Roads',
  '',
  '- [ ] Lay the Solcruz rails [doing: Solcruz builder] [since: 2026-12-01]',
  '  Details line one.',
  '  - sub-point',
  '',
  '  More details after a blank line.',
  '- [ ] Pick the bridge style [waits: user]',
  '- [ ] Old idea [waits: Solcruz builder] [parked]',
  '',
  '## Story',
  '- [ ] Gowai quest names',
  '- [x] Finished thing',
  '- loose bullet',
  '### Sub-area',
  'Some prose at column 0.',
  '- [ ] Odd [priority: high]',
].join('\n');

describe('parseTodo', () => {
  const t = parseTodo(SAMPLE);
  it('reads areas and tasks with tags and details', () => {
    expect(t.title).toBe('To do');
    expect(t.areas.map((a) => a.name)).toEqual(['Roads', 'Story']);
    const [rails, bridge, old] = t.areas[0].tasks;
    expect(rails).toMatchObject({ title: 'Lay the Solcruz rails', doing: 'Solcruz builder', since: '2026-12-01', parked: false, line: 8 });
    expect(rails.details).toBe('Details line one.\n- sub-point\n\nMore details after a blank line.');
    expect(bridge).toMatchObject({ title: 'Pick the bridge style', waits: 'user', doing: null });
    expect(old).toMatchObject({ title: 'Old idea', waits: 'Solcruz builder', parked: true });
    expect(t.areas[1].tasks.map((x) => x.title)).toEqual(['Gowai quest names', 'Odd']);
  });
  it('counts the lines that break the format', () => {
    expect(t.misfits.map((m) => [m.line, m.why])).toEqual([
      [18, 'a ticked task (delete finished tasks)'],
      [19, 'a list line that is not a task'],
      [20, 'a deeper heading (only ## areas)'],
      [21, 'prose at column 0 inside an area'],
      [22, 'unknown tag [priority: high]'],
    ]);
  });
  it('reads the old flat style as misfits, not as tasks lost', () => {
    const old = parseTodo('# Open work\n\n- [ ] A thing\n      wrapped continuation\n- [ ] B');
    expect(old.areas[0].name).toBe('(no area)');
    expect(old.areas[0].tasks.map((x) => x.title)).toEqual(['A thing', 'B']);
    expect(old.misfits.map((m) => m.why)).toEqual(['a task before the first ## area', 'a task before the first ## area']);
  });
});
