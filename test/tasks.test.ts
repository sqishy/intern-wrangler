import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { openTasks } from '../src/core/tasks';

it("reads a session's open tasks and its team's, the one in progress first", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tasks-'));
  const put = (list: string, t: Record<string, unknown>) => { fs.mkdirSync(path.join(dir, list), { recursive: true }); fs.writeFileSync(path.join(dir, list, `${t.id}.json`), JSON.stringify(t)); };
  const sid = '78425ac7-2e0a-4dff-8488-61b39a66a4c9';
  put(sid, { id: '1', subject: 'Paint the fence', activeForm: 'Painting', status: 'completed', blocks: [], blockedBy: [] });
  put(sid, { id: '2', subject: 'Water the plants', activeForm: 'Watering the plants', status: 'pending', blocks: [], blockedBy: [] });
  put(sid, { id: '3', subject: 'Feed the cat', activeForm: 'Feeding the cat', status: 'in_progress', blocks: [], blockedBy: ['2'] });
  put('session-78425ac7', { id: '1', subject: 'Build the inn', status: 'in_progress', owner: 'builder-1', blocks: [], blockedBy: [] });
  fs.writeFileSync(path.join(dir, sid, '.highwatermark'), '3');
  const t = openTasks(dir, sid);
  expect(t.map((x) => [x.subject, x.status, x.owner])).toEqual([
    ['Feed the cat', 'in_progress', null], ['Build the inn', 'in_progress', 'builder-1'], ['Water the plants', 'pending', null],
  ]);
  expect(t[0].blockedBy).toEqual(['2']);
  fs.rmSync(dir, { recursive: true, force: true });
});
