// The session API (BETA, 2026-12-09): a session can start other hosted sessions as app tabs, type a prompt into the ones it
// started, read any session's last messages and wait until one is done. Modelled on herdr's agent API (docs/NOTES.md "Session API").
//
// Only the app can start or type into a tab (it holds the session host), so the MCP server (one per session) writes a request to
// ~/.claude/fleet/requests/<id>.json and polls for <id>.result.json, which the app writes (src/main/sessionApi.ts). Reading and
// waiting need no app action: they read transcripts and the roster. Node fs only, no Electron.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { readJson, writeJson } from './store';

/** Live sessions one session may have started at once, and across the fleet. */
export const MAX_PER_PARENT = 3;
export const MAX_TOTAL = 6;
/** A request the app has not answered by then is dropped (the app is closed or busy). */
export const REQUEST_TTL_MS = 60_000;

export type SessionOp = 'spawn' | 'prompt' | 'end';
export interface SessionRequest { id: string; from: string; op: SessionOp; args: Record<string, string>; at: number }
export interface SessionResult { ok: boolean; message: string; session?: string; at?: number }
export interface SpawnedEntry { child: string; parent: string; name: string; at: number }

/** Roster states in which a session's turn is over, so text typed into it is read at once. */
export const IDLE_STATES = ['finished', 'other', 'subagents'];

function reqDir(dir: string): string { const d = path.join(dir, 'requests'); fs.mkdirSync(d, { recursive: true }); return d; }

export function submitRequest(dir: string, from: string, op: SessionOp, args: Record<string, string>): SessionRequest {
  const r: SessionRequest = { id: `s-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`, from, op, args, at: Date.now() };
  writeJson(path.join(reqDir(dir), `${r.id}.json`), r);
  return r;
}

/** Wait for the app's answer to a request. Null on timeout (the request is then withdrawn, so it is never carried out late). */
export async function awaitResult(dir: string, id: string, timeoutMs = 30_000): Promise<SessionResult | null> {
  const file = path.join(reqDir(dir), `${id}.result.json`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = readJson<SessionResult>(file);
    if (r) { try { fs.unlinkSync(file); } catch { /* */ } return r; }
    await new Promise((res) => setTimeout(res, 250));
  }
  try { fs.unlinkSync(path.join(reqDir(dir), `${id}.json`)); } catch { /* the app took it after all */ }
  return readJson<SessionResult>(file);
}

/** The app: requests waiting to be carried out, oldest first. Stale ones are deleted. */
export function takeRequests(dir: string, now = Date.now()): SessionRequest[] {
  const d = reqDir(dir);
  const out: SessionRequest[] = [];
  for (const n of fs.readdirSync(d)) {
    if (!n.endsWith('.json') || n.endsWith('.result.json')) continue;
    const f = path.join(d, n);
    const r = readJson<SessionRequest>(f);
    try { fs.unlinkSync(f); } catch { continue; } // another app instance took it
    if (r && now - r.at < REQUEST_TTL_MS) out.push(r);
  }
  return out.sort((a, b) => a.at - b.at);
}

export function writeResult(dir: string, id: string, r: SessionResult): void { writeJson(path.join(reqDir(dir), `${id}.result.json`), r); }

// ---------- who started whom ----------

const spawnedFile = (dir: string) => path.join(dir, 'spawned.json');
export function listSpawned(dir: string): SpawnedEntry[] { return readJson<SpawnedEntry[]>(spawnedFile(dir)) ?? []; }
export function addSpawned(dir: string, e: SpawnedEntry): void { writeJson(spawnedFile(dir), [...listSpawned(dir).filter((x) => x.child !== e.child), e].slice(-500)); }
export function parentOf(dir: string, child: string): string | null { return listSpawned(dir).find((x) => x.child === child)?.parent ?? null; }

/** The first line of every prompt the API types, so the receiver knows it is from a session and not from the user. */
export function fromHeader(name: string, id: string): string {
  return `[Session API: from session "${name}" (${id.slice(0, 8)}), not from the user]`;
}

// ---------- reading a session ----------

/** A session's transcript file, searched in every project folder. */
export function transcriptOf(sessionId: string, projects = path.join(os.homedir(), '.claude', 'projects')): string | null {
  let dirs: string[] = [];
  try { dirs = fs.readdirSync(projects); } catch { return null; }
  for (const d of dirs) {
    const f = path.join(projects, d, `${sessionId}.jsonl`);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

/** The last `n` assistant text messages of a transcript, oldest first, each cut to `max` characters. */
export function lastMessages(file: string, n: number, max = 6000): string[] {
  let lines: string[];
  try { lines = fs.readFileSync(file, 'utf8').split('\n'); } catch { return []; }
  const out: string[] = [];
  for (let i = lines.length - 1; i >= 0 && out.length < n; i--) {
    const l = lines[i];
    if (!l.includes('"assistant"')) continue;
    try {
      const o = JSON.parse(l) as { type?: string; isSidechain?: boolean; message?: { content?: unknown } };
      if (o.type !== 'assistant' || o.isSidechain) continue;
      const c = o.message?.content;
      const text = Array.isArray(c) ? c.filter((b: { type?: string }) => b?.type === 'text').map((b: { text?: string }) => b.text ?? '').join('\n').trim() : '';
      if (text) out.push(text.length > max ? `${text.slice(0, max)}\n[... cut at ${max} characters]` : text);
    } catch { /* a half-written line */ }
  }
  return out.reverse();
}
