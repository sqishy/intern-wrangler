// The repos the running sessions work in (the git root above each session's folder) and their TODO.md, parsed in the format
// of docs/TODO-FORMAT.md. fs only; cached by the file's mtime.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseTodo, type TodoFile } from './todoFormat';

export interface RepoTodo { root: string; name: string; todo: TodoFile | null; mtime: number }

const rootCache = new Map<string, string | null>();
/** The folder holding .git (a folder, or a file for worktrees) at or above `dir`; null if none. */
export function gitRoot(dir: string): string | null {
  const key = path.resolve(dir).toLowerCase();
  if (rootCache.has(key)) return rootCache.get(key)!;
  let d = path.resolve(dir);
  let found: string | null = null;
  for (;;) {
    if (fs.existsSync(path.join(d, '.git'))) { found = d; break; }
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  rootCache.set(key, found);
  return found;
}

const todoCache = new Map<string, RepoTodo>();
export function readRepoTodo(root: string): RepoTodo {
  const file = path.join(root, 'TODO.md');
  let mtime = 0;
  try { mtime = fs.statSync(file).mtimeMs; } catch { /* none */ }
  const c = todoCache.get(root);
  if (c && c.mtime === mtime) return c;
  let todo: TodoFile | null = null;
  if (mtime) { try { todo = parseTodo(fs.readFileSync(file, 'utf8')); } catch { todo = null; } }
  const r: RepoTodo = { root, name: path.basename(root), todo, mtime };
  todoCache.set(root, r);
  return r;
}
