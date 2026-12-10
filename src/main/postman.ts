// The postman: delivers a message from the user to a session through Claude Code's own messaging, without typing into anyone's
// input. It runs a one-shot `claude -p` (Haiku) named "agent-ide-postman" in its own folder, whose only job is one SendMessage call
// with the exact text; the receiver sees a peer message from agent-ide-postman whose text says it comes from the user. Checked
// 2026-12-02: a print-mode session can SendMessage to an interactive one by address. Nothing global: no hooks (disableAllHooks), no
// settings written outside the app's folder.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { childEnv, findOnPath } from './ptyHost';

export const POSTMAN_NAME = 'agent-ide-postman';

/** `sent`: a SendMessage to the right address was made (true even when the text came out changed), so a caller can avoid sending twice. */
export interface PostResult { ok: boolean; detail: string; sent?: boolean }

/**
 * The env for the app's own `claude -p` helpers (postman, auto-name): billed to his subscription. With ANTHROPIC_API_KEY in the env a
 * print-mode claude uses the key (checked 2026-12-02 with --output-format stream-json: init `apiKeySource: "ANTHROPIC_API_KEY"`;
 * without it `apiKeySource: "none"`, the claude.ai login). Interactive sessions are different: he rejected the key once in Claude
 * Code (`customApiKeyResponses.rejected` in ~/.claude.json), so hosted tabs use his subscription with the key left in their env.
 */
export function subscriptionEnv(): Record<string, string> {
  const env = childEnv(process.env);
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX']) delete env[k];
  return env;
}

/** Where the postman runs (its transcripts land under ~/.claude/projects/<this folder's slug>). */
export function postmanDir(userData: string): string { return path.join(userData, POSTMAN_NAME); }

/** Find the SendMessage call in the postman's transcript, to check the text went out unchanged. */
function sentText(sessionId: string): { to: string; message: string } | null {
  const root = path.join(os.homedir(), '.claude', 'projects');
  let dirs: string[] = [];
  try { dirs = fs.readdirSync(root); } catch { return null; }
  for (const d of dirs) {
    const f = path.join(root, d, `${sessionId}.jsonl`);
    if (!fs.existsSync(f)) continue;
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      if (!line.includes('"SendMessage"')) continue;
      try {
        const o = JSON.parse(line) as { message?: { content?: { type?: string; name?: string; input?: { to?: string; message?: string } }[] } };
        for (const b of o.message?.content ?? []) if (b.type === 'tool_use' && b.name === 'SendMessage') return { to: b.input?.to ?? '', message: b.input?.message ?? '' };
      } catch { /* next */ }
    }
  }
  return null;
}

export function post(userData: string, to: string, text: string, timeoutMs = 120_000): Promise<PostResult> {
  const cwd = postmanDir(userData);
  fs.mkdirSync(cwd, { recursive: true });
  const sessionId = randomUUID();
  const prompt = [
    'You are a postman. Make exactly one SendMessage tool call (load it with ToolSearch first if it is not loaded), with',
    `to = ${JSON.stringify(to)}`,
    'and message = the text between the BEGIN and END lines below, character for character: no change, no summary, no added words.',
    'Then reply with the tool result only. Do nothing else.',
    'BEGIN',
    text,
    'END',
  ].join('\n');
  const args = ['-p', '--model', 'haiku', '--name', POSTMAN_NAME, '--session-id', sessionId,
    '--allowedTools', 'SendMessage,ToolSearch', '--settings', JSON.stringify({ disableAllHooks: true })];
  return new Promise((resolve) => {
    const child = spawn(findOnPath('claude'), args, { cwd, env: subscriptionEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { child.kill(); }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, detail: `could not start claude: ${e.message}` }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const sent = sentText(sessionId);
      if (!sent) return resolve({ ok: false, detail: `the postman sent nothing (exit ${code}): ${out.trim().slice(0, 300)}` });
      if (sent.to !== to) return resolve({ ok: false, detail: `the postman addressed ${sent.to} instead of ${to}` });
      const failed = /not reachable|No agent named|"success"\s*:\s*false/i.test(out);
      if (sent.message.trim() !== text.trim()) return resolve({ ok: false, sent: !failed, detail: 'the postman changed the text; check the Messages tab' });
      resolve({ ok: !failed, sent: !failed, detail: out.trim().slice(0, 300) });
    });
    child.stdin.end(prompt);
  });
}
