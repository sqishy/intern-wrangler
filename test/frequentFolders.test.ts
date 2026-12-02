import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { dayOf, frequentFolders } from '../src/main/frequentFolders';

it('ranks folders by days used in 30 days (start, last write, hook events), newest as tiebreak; leaves out excluded and print-mode', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-'));
  const DAY = 86_400_000;
  const now = Date.UTC(2026, 11, 2, 18);
  const put = (slug: string, id: string, cwd: string, startedDaysAgo: number, writtenDaysAgo: number, entrypoint = 'cli') => {
    fs.mkdirSync(path.join(root, slug), { recursive: true });
    const f = path.join(root, slug, `${id}.jsonl`);
    const ts = new Date(now - startedDaysAgo * DAY).toISOString();
    fs.writeFileSync(f, JSON.stringify({ type: 'mode' }) + '\n' + JSON.stringify({ type: 'user', cwd, entrypoint, timestamp: ts }) + '\n');
    const t = new Date(now - writtenDaysAgo * DAY);
    fs.utimesSync(f, t, t);
  };
  // One long-lived session in A: started 10 days ago, written today = 2 days. Plus hook events on 2 more days.
  put('C--a', '1', 'C:/work/a', 10, 0);
  // B: three short sessions on the same day = 1 day.
  put('C--b', '2', 'C:/work/b', 3, 3); put('C--b', '3', 'C:/work/b', 3, 3); put('C--b', '4', 'C:/work/b', 3, 3);
  // C: 1 day, more recent than B.
  put('C--c', '5', 'C:/work/c', 1, 1);
  put('C--t', '6', 'C:/repo/scratch/envtest', 0, 0);
  for (const i of [7, 8, 9]) put('C--sdk', String(i), 'C:/scripts', i, i, 'sdk-cli');
  put('home', '10', '/home/agent', 0, 0);
  const events = path.join(root, 'events.jsonl');
  fs.writeFileSync(events, [
    { ts: now - 5 * DAY, event: 'UserPromptSubmit', session_id: 's', cwd: 'C:\\work\\a' },
    { ts: now - 6 * DAY, event: 'SessionStart', session_id: 's', cwd: 'C:/work/a' },
    { ts: now - 2 * DAY, event: 'UserPromptSubmit', session_id: 't', cwd: 'C:/work/d', test: true },
    { ts: now - 2 * DAY, event: 'Stop', session_id: 's', cwd: 'C:/work/e' },
    { ts: now - 7 * DAY, event: 'UserPromptSubmit', session_id: 's', cwd: 'C:/work/a/Blender/kit' },
    { ts: now - 8 * DAY, event: 'UserPromptSubmit', session_id: 'u', cwd: 'C:/elsewhere/sub' },
  ].map((e) => JSON.stringify(e)).join('\n') + '\n');
  const history = path.join(root, 'history.jsonl');
  fs.writeFileSync(history, JSON.stringify({ display: 'hi', timestamp: now - 12 * DAY, project: 'C:/work/b', sessionId: 'x' }) + '\n');
  const list = await frequentFolders({ projectsDir: root, eventsFile: events, historyFile: history, exclude: ['C:/repo/scratch'], now });
  expect(list.map((f) => [f.cwd, f.days])).toEqual([['C:/work/a', 5], ['C:/work/b', 2], ['C:/work/c', 1]]);
  expect(dayOf(now)).toMatch(/^2026-12-0[23]$/);
  fs.rmSync(root, { recursive: true, force: true });
});
