import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { frequentFolders } from '../src/main/frequentFolders';

it('counts sessions per folder from transcripts, newest as tiebreak, leaving out excluded folders and old files', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-'));
  const put = (slug: string, id: string, cwd: string, ageDays = 0, entrypoint = 'cli') => {
    fs.mkdirSync(path.join(root, slug), { recursive: true });
    const f = path.join(root, slug, `${id}.jsonl`);
    fs.writeFileSync(f, JSON.stringify({ type: 'mode' }) + '\n' + JSON.stringify({ type: 'user', cwd, entrypoint }) + '\n');
    const t = new Date(Date.now() - ageDays * 86_400_000);
    fs.utimesSync(f, t, t);
  };
  put('C--a', '1', 'C:/work/a'); put('C--a', '2', 'C:/work/a', 2); put('C--a', '3', 'C:/work/a', 40);
  put('C--b', '4', 'C:/work/b', 1);
  put('C--c', '5', 'C:/work/c');
  for (const i of [7, 8, 9]) put('C--sdk', String(i), 'C:/scripts', 0, 'sdk-cli');
  put('home', '10', '/home/agent');
  put('C--t', '6', 'C:/repo/scratch/envtest');
  fs.mkdirSync(path.join(root, 'C--a', '1', 'subagents'), { recursive: true });
  const list = await frequentFolders({ projectsDir: root, exclude: ['C:/repo/scratch'] });
  expect(list.map((f) => [f.cwd, f.sessions])).toEqual([['C:/work/a', 2], ['C:/work/c', 1], ['C:/work/b', 1]]);
  fs.rmSync(root, { recursive: true, force: true });
});
