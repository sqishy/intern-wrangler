// Hosted sessions: one `claude` per tab in a pseudo-terminal (node-pty / ConPTY). Output is batched before it is
// sent to the renderer, so a fast stream costs one IPC message per frame, not one per chunk.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as pty from 'node-pty';

export interface HostedTab { id: string; sessionId: string; cwd: string; pid: number; alive: boolean; resumed: boolean }

interface Entry { tab: HostedTab; proc: pty.IPty; pending: string; timer: NodeJS.Timeout | null; recent: string }

export interface PtyHostOptions {
  defaultCwd: string;
  hookSettings: string | null; // a settings file passed with --settings, or null
  send: (channel: string, ...args: unknown[]) => void;
  /** More claude arguments for one session (its fleet MCP config, the agent rules). */
  sessionArgs?: (sessionId: string) => string[];
  /** Called whenever the set of live tabs changes (to remember them for the next start), except while quitting. */
  onTabsChanged?: (tabs: HostedTab[]) => void;
  /** Called when a tab's claude exits (also when the app quits). */
  onExit?: (tab: HostedTab) => void;
}

const FLUSH_MS = 8; // about one frame
const RECENT_MAX = 256 * 1024; // raw output kept per tab (dev checks; later the question pane)
const SUBMIT_DELAY_MS = 120; // pause between typing a message and pressing Enter

export function findOnPath(exe: string): string {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    for (const ext of exts) {
      const p = path.join(dir, exe + ext);
      try { if (fs.statSync(p).isFile()) return p; } catch { /* next */ }
    }
  }
  return exe;
}

// Variables a Claude Code session sets for its own children. If the app was started from inside a session
// (as in testing), passing them on makes the new claude think it is a child: it turns transcript saving off and
// talks to the parent's message socket. Strip them so every hosted session is a top-level session.
const SESSION_ENV = /^(CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|AI_AGENT|CLAUDE_CODE_(CHILD_SESSION|SESSION_ID|MESSAGING_SOCKET|MESSAGING_TOKEN|CHILD_NOTES_DIR|SESSION_ATTENDED|SSE_PORT|ENTRYPOINT|EXECPATH))$/;

export function childEnv(parent: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(parent)) if (v !== undefined && !SESSION_ENV.test(k)) env[k] = v;
  delete env.ELECTRON_RUN_AS_NODE;
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  return env;
}

export class PtyHost {
  private tabs = new Map<string, Entry>();
  private claude = findOnPath('claude');
  private n = 0;
  private quitting = false;

  constructor(private opts: PtyHostOptions) {}

  spawn(o: { cwd?: string; resume?: string; cols?: number; rows?: number; extraArgs?: string[] } = {}): HostedTab {
    const cwd = o.cwd && fs.existsSync(o.cwd) ? o.cwd : this.opts.defaultCwd;
    fs.mkdirSync(cwd, { recursive: true });
    const sessionId = o.resume ?? randomUUID();
    const args = o.resume ? ['--resume', o.resume] : ['--session-id', sessionId];
    if (this.opts.hookSettings) args.push('--settings', this.opts.hookSettings);
    if (this.opts.sessionArgs) args.push(...this.opts.sessionArgs(sessionId));
    if (o.extraArgs?.length) args.push(...o.extraArgs);
    const env = childEnv(process.env);
    const proc = pty.spawn(this.claude, args, { name: 'xterm-256color', cols: o.cols ?? 120, rows: o.rows ?? 36, cwd, env, useConpty: true });
    const id = `t${++this.n}`;
    const tab: HostedTab = { id, sessionId, cwd, pid: proc.pid, alive: true, resumed: !!o.resume };
    const e: Entry = { tab, proc, pending: '', timer: null, recent: '' };
    this.tabs.set(id, e);
    proc.onData((d) => {
      e.pending += d;
      e.recent = (e.recent + d).slice(-RECENT_MAX);
      if (!e.timer) e.timer = setTimeout(() => this.flush(e), FLUSH_MS);
    });
    proc.onExit(({ exitCode }) => {
      this.flush(e);
      tab.alive = false;
      this.opts.send('pty:exit', id, exitCode);
      this.opts.onExit?.(tab);
      this.changed();
    });
    this.changed();
    return tab;
  }

  private flush(e: Entry): void {
    if (e.timer) { clearTimeout(e.timer); e.timer = null; }
    if (!e.pending) return;
    this.opts.send('pty:data', e.tab.id, e.pending);
    e.pending = '';
  }

  write(id: string, data: string): void { const e = this.tabs.get(id); if (e?.tab.alive) e.proc.write(data); }
  resize(id: string, cols: number, rows: number): void {
    const e = this.tabs.get(id);
    if (e?.tab.alive && cols > 0 && rows > 0) { try { e.proc.resize(cols, rows); } catch { /* exited */ } }
  }
  kill(id: string): void {
    const e = this.tabs.get(id);
    if (!e) return;
    if (e.tab.alive) { try { e.proc.kill(); } catch { /* gone */ } }
    this.tabs.delete(id);
    this.changed();
  }
  /** On quit: end every session but keep the remembered list, so the next start can offer to resume them. */
  killAll(): void { this.quitting = true; for (const id of [...this.tabs.keys()]) this.kill(id); }
  private changed(): void { if (!this.quitting) this.opts.onTabsChanged?.(this.list().filter((t) => t.alive)); }
  list(): HostedTab[] { return [...this.tabs.values()].map((e) => e.tab); }
  recent(id: string): string { return this.tabs.get(id)?.recent ?? ''; }

  /**
   * Type a message into the session and press Enter, as the user would. Multi-line text goes in as a bracketed paste (so its
   * newlines do not submit early). Enter follows after a short pause: sent in the same write, the TUI takes it as part of a
   * paste and adds a newline instead of submitting.
   */
  send(id: string, text: string): boolean {
    const e = this.tabs.get(id);
    if (!e?.tab.alive) return false;
    const body = text.replace(/\r\n?/g, '\n');
    e.proc.write(body.includes('\n') ? `\x1b[200~${body}\x1b[201~` : body);
    setTimeout(() => { if (e.tab.alive) e.proc.write('\r'); }, SUBMIT_DELAY_MS);
    return true;
  }
}
