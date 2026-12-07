import { describe, expect, it } from 'vitest';
import { parseSprint } from '../src/core/sprint';

const SAMPLE = [
  '# Sprint 7–13 Dec',
  '',
  'Intro.',
  '- a list in the intro is fine',
  '',
  '## Terrain',
  '- [x] Sea edge cure [cost: 0.3]',
  '- [ ] Moltres spire [doing: Dauit spire] [cost: 0.5]',
  '  Details one.',
  '',
  '  Details two.',
  '- [ ] Courtyard pick [waits: user]',
  '- [ ] Ondai arena [waits: Dauit spire] [cost: 0.8]',
  '- [-] Eternatus check [cost: 0.1]',
  '- [X] Backup',
  '',
  '## Rails',
  '- [ ] Junctions [cost: lots]',
  'prose here',
  '- [ ] Odd [priority: high]',
].join('\n');

describe('parseSprint', () => {
  const s = parseSprint(SAMPLE);
  it('reads the title and goals', () => {
    expect(s.title).toBe('Sprint 7–13 Dec');
    expect(s.goals.map((g) => g.name)).toEqual(['Terrain', 'Rails']);
  });
  it('derives states from the box and tags', () => {
    expect(s.goals[0].items.map((i) => i.state)).toEqual(['done', 'doing', 'waits', 'waits', 'skip', 'done']);
    expect(s.goals[0].items[1]).toMatchObject({ title: 'Moltres spire', doing: 'Dauit spire', cost: 0.5, details: 'Details one.\n\nDetails two.', line: 8 });
    expect(s.goals[0].items[2].waits).toBe('user');
    expect(s.goals[0].items[5].cost).toBeNull();
  });
  it('reports misfits', () => {
    expect(s.misfits.map((m) => m.why)).toEqual(['a cost that is not a number: lots', 'a line that is not an item inside a goal', 'unknown tag [priority: high]']);
    expect(s.goals[1].items.map((i) => i.title)).toEqual(['Junctions', 'Odd']);
  });
});
