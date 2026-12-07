// The week's sprint: ~/.claude/fleet/sprint.md, shown in the Sprint tab (his ask, 2026-12-07: "like queue but focused towards short
// term objectives. Maybe a weeks work so its kinda like a sprint tracker"; modelled on the Dauit page's To-do tab). Format in
// docs/SPRINT-FORMAT.md. Pure parser plus an mtime-cached reader; fs only.
import * as fs from 'node:fs';
import { parseTaskLine, type Misfit } from './todoFormat';

export type SprintState = 'done' | 'doing' | 'waits' | 'todo' | 'skip';
export interface SprintItem {
  title: string;
  state: SprintState;
  doing: string | null; // [doing: <session name>]
  waits: string | null; // [waits: user] / [waits: <someone>]
  cost: number | null; // [cost: 0.5] = rough share of a weekly usage limit, in percent
  details: string;
  line: number; // 1-based
}
export interface SprintGoal { name: string; items: SprintItem[] }
export interface SprintFile { title: string | null; goals: SprintGoal[]; misfits: Misfit[] }

const ITEM = /^- \[([ xX-])\] (.*)$/;

export function parseSprint(text: string): SprintFile {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: SprintFile = { title: null, goals: [], misfits: [] };
  let goal: SprintGoal | null = null;
  let item: SprintItem | null = null;
  const misfit = (i: number, why: string) => out.misfits.push({ line: i + 1, text: lines[i].slice(0, 200), why });
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim()) {
      if (item) { let j = i + 1; while (j < lines.length && !lines[j].trim()) j++; if (j >= lines.length || !/^ {2}/.test(lines[j])) item = null; else item.details += '\n\n'; }
      continue;
    }
    if (item && /^ {2}/.test(l)) { item.details += (item.details && !item.details.endsWith('\n\n') ? '\n' : '') + l.slice(2); continue; }
    item = null;
    if (/^# /.test(l) && !goal && out.title === null) { out.title = l.slice(2).trim(); continue; }
    if (/^## /.test(l)) { goal = { name: l.slice(3).trim(), items: [] }; out.goals.push(goal); continue; }
    if (/^#{3,} /.test(l)) { misfit(i, 'a deeper heading (only ## goals)'); continue; }
    const m = ITEM.exec(l);
    if (m) {
      const p = parseTaskLine(m[2], ['doing', 'waits', 'cost', 'since']);
      if (!goal) { misfit(i, 'an item before the first ## goal'); goal = { name: '(no goal)', items: [] }; out.goals.push(goal); }
      if (p.unknown.length) misfit(i, `unknown tag ${p.unknown.join(' ')}`);
      const str = (k: string) => (typeof p.tags[k] === 'string' && p.tags[k] ? (p.tags[k] as string) : null);
      const doing = str('doing'), waits = str('waits');
      const costText = str('cost');
      const cost = costText !== null && Number.isFinite(parseFloat(costText)) ? parseFloat(costText) : null;
      if (costText !== null && cost === null) misfit(i, `a cost that is not a number: ${costText}`);
      const box = m[1].toLowerCase();
      const state: SprintState = box === 'x' ? 'done' : box === '-' ? 'skip' : doing ? 'doing' : waits ? 'waits' : 'todo';
      item = { title: p.title, state, doing, waits, cost, details: '', line: i + 1 };
      goal.items.push(item);
      continue;
    }
    if (!goal) continue; // the intro
    misfit(i, /^ /.test(l) ? 'an indented line not under an item' : 'a line that is not an item inside a goal');
  }
  return out;
}

export interface SprintView { file: string; sprint: SprintFile | null; mtime: number }
let cache: SprintView | null = null;
export function readSprint(file: string): SprintView {
  let mtime = 0;
  try { mtime = fs.statSync(file).mtimeMs; } catch { /* none yet */ }
  if (cache && cache.file === file && cache.mtime === mtime) return cache;
  let sprint: SprintFile | null = null;
  if (mtime) { try { sprint = parseSprint(fs.readFileSync(file, 'utf8')); } catch { sprint = null; } }
  cache = { file, sprint, mtime };
  return cache;
}
