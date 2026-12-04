// "Auto-name": a short name suggested for a session from its transcript, by a one-shot Haiku call (`claude -p`, no tools, no MCP,
// no hooks, nothing saved), billed to his subscription (subscriptionEnv). The session itself is never interrupted. The renderer puts the
// suggestion in the rename box for him to accept or edit.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { findOnPath } from './ptyHost';
import { postmanDir, subscriptionEnv } from './postman';

const NOT_A_PROMPT = /^\s*(<task-notification>|<local-command|<command-name>|<system-reminder>|Another Claude session sent a message|Caveat:)/;

/** The first thing he asked in the session: the first user line with text, from the head of the transcript. */
export function firstPrompt(transcript: string): string | null {
  let head: string;
  try {
    const fd = fs.openSync(transcript, 'r');
    try { const buf = Buffer.alloc(512 * 1024); head = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0)); } finally { fs.closeSync(fd); }
  } catch { return null; }
  for (const line of head.split('\n')) {
    if (!line.includes('"type":"user"')) continue;
    try {
      const o = JSON.parse(line) as { isMeta?: boolean; isSidechain?: boolean; message?: { content?: unknown } };
      if (o.isMeta || o.isSidechain) continue;
      const c = o.message?.content;
      const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : '';
      if (text.trim() && !NOT_A_PROMPT.test(text)) return text.trim();
    } catch { /* partial line */ }
  }
  return null;
}

export interface NameContext { folder: string | null; title: string | null; first: string | null; latest: string | null; reply: string | null }

export function namePrompt(c: NameContext): string {
  const cut = (s: string | null, n: number) => (s ? (s.length > n ? s.slice(0, n) + ' …' : s) : '(none)');
  return [
    'Suggest a short name for a Claude Code session, 2 to 4 words, that says what it works on (examples: "Solcruz rails",',
    '"Intern Wrangler builder", "Gowai quest names"). Reply with the name only: no quotes, no full stop, nothing else.',
    '',
    `Folder: ${c.folder ?? '(unknown)'}`,
    `Title Claude Code gave it: ${c.title ?? '(none)'}`,
    `First request: ${cut(c.first, 1500)}`,
    `Latest request: ${cut(c.latest, 800)}`,
    `Latest reply: ${cut(c.reply, 1500)}`,
  ].join('\n');
}

export function suggestName(userData: string, c: NameContext, timeoutMs = 60_000): Promise<{ ok: boolean; name: string; detail: string }> {
  const cwd = postmanDir(userData);
  fs.mkdirSync(cwd, { recursive: true });
  const args = ['-p', '--model', 'haiku', '--tools', '', '--strict-mcp-config', '--no-session-persistence',
    '--settings', JSON.stringify({ disableAllHooks: true })];
  return new Promise((resolve) => {
    const child = spawn(findOnPath('claude'), args, { cwd, env: subscriptionEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, name: '', detail: e.message }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const line = out.split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? '';
      const name = line.replace(/^["'`*]+|["'`*.]+$/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
      if (!name || code !== 0) return resolve({ ok: false, name: '', detail: (err || out).trim().slice(0, 300) || `exit ${code}` });
      resolve({ ok: true, name, detail: '' });
    });
    child.stdin.end(namePrompt(c));
  });
}

export const autoNameFolder = (cwd: string | null) => (cwd ? path.basename(cwd) : null);
