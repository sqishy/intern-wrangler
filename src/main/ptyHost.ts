// Hosted sessions, as the app sees them. The claude processes live in the session host (src/host/host.ts), a separate
// detached process, so they survive the app closing, crashing or updating. This class starts / connects to the host and
// forwards between it and the window.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HostClient, installHost, pruneHosts, startHost, type InstalledHost } from './hostClient';
import type { TabInfo } from '../host/protocol';

export type HostedTab = TabInfo;

export interface PtyHostOptions {
  root: string; // the repo (out/host/host.js and node_modules/node-pty are copied from here)
  defaultCwd: string;
  hookSettings: string | null; // a settings file passed with --settings, or null
  send: (channel: string, ...args: unknown[]) => void;
  /** More claude arguments for one session (its fleet MCP config, the agent rules). */
  sessionArgs?: (sessionId: string) => string[];
  /** Called whenever the set of live tabs changes (to remember them for a start after a crash or reboot). */
  onTabsChanged?: (tabs: HostedTab[]) => void;
  /** Called when a tab's claude exits. */
  onExit?: (tab: HostedTab) => void;
  /**
   * The session running in a tab now, from the id it was started with (they differ after /clear: core/clears.ts). Everything
   * PtyHost hands out carries the current id; the host itself keeps the first one.
   */
  currentSession?: (spawnId: string) => string;
  log?: (line: string) => void;
}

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
const SESSION_ENV = /^(AGENT_IDE_HOST_PIPE|AGENT_IDE_HOST_HOME|CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|AI_AGENT|CLAUDE_CODE_(CHILD_SESSION|SESSION_ID|MESSAGING_SOCKET|MESSAGING_TOKEN|CHILD_NOTES_DIR|SESSION_ATTENDED|SSE_PORT|ENTRYPOINT|EXECPATH))$/;

export function childEnv(parent: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(parent)) if (v !== undefined && !SESSION_ENV.test(k)) env[k] = v;
  delete env.ELECTRON_RUN_AS_NODE;
  // Colour: NO_COLOR (set by Claude Code's Bash tool, so present whenever an agent started the app) turns Claude Code's UI
  // monochrome; FORCE_COLOR could pin a lower level. Variables naming another terminal (IntelliJ's JediTerm, Windows Terminal,
  // mintty) would describe the wrong terminal to the session. This terminal is xterm.js with 24-bit colour.
  for (const k of ['NO_COLOR', 'FORCE_COLOR', 'CLICOLOR', 'CLICOLOR_FORCE', 'TERMINAL_EMULATOR', 'TERM_SESSION_ID', 'TERM_PROGRAM',
    'TERM_PROGRAM_VERSION', 'WT_SESSION', 'WT_PROFILE_ID', 'COLORFGBG']) delete env[k];
  // Claude Code's task list tools (TaskCreate / TaskUpdate / TaskList / TaskGet) are off unless this is set; the Work tab reads
  // their lists (src/core/tasks.ts) and agent rule 7 asks for one.
  env.CLAUDE_CODE_ENABLE_TODO_TOOLS = '1';
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  return env;
}

export class PtyHost {
  private client = new HostClient();
  private claude = findOnPath('claude');
  private node = findOnPath('node');
  private installed: InstalledHost | null = null;
  private forgetOnExit = new Set<string>();
  private reconnecting = false;

  constructor(private opts: PtyHostOptions) {
    this.client.on('data', (id: string, data: string) => this.opts.send('pty:data', id, data));
    this.client.on('exit', (id: string, code: number) => {
      this.opts.send('pty:exit', id, code);
      const t = this.client.tabs.find((x) => x.id === id);
      if (t) this.opts.onExit?.({ ...this.cur(t), alive: false });
      if (this.forgetOnExit.delete(id)) this.client.forget(id);
    });
    this.client.on('tabs', (raw: TabInfo[]) => {
      const tabs = raw.map((t) => this.cur(t));
      this.opts.send('host:tabs', tabs);
      this.opts.onTabsChanged?.(tabs.filter((t) => t.alive));
    });
    this.client.on('disconnected', () => { if (!this.reconnecting) void this.reconnect(); });
  }

  /** The host version this build would run (installed on first use). */
  get wantedVersion(): string { return this.installed?.version ?? ''; }
  /** The version of the host we are connected to. */
  get runningVersion(): string { return this.client.version; }
  get hostPid(): number { return this.client.pid; }

  /**
   * Connect to the running host, or start one. `fresh` is true when no host was running (first start, crash, reboot):
   * then the tabs that were open last time are gone and can only be resumed.
   */
  async start(): Promise<{ fresh: boolean }> {
    this.installed = installHost(this.opts.root);
    if (await this.client.connect(0)) {
      pruneHosts([this.installed.version, this.client.version]);
      this.opts.log?.(`[host] connected to running host ${this.client.version} (pid ${this.client.pid}); ${this.client.tabs.filter((t) => t.alive).length} live sessions`);
      return { fresh: false };
    }
    startHost(this.node, this.installed);
    if (!(await this.client.connect(10_000))) throw new Error('the session host did not start');
    pruneHosts([this.installed.version]);
    this.opts.log?.(`[host] started host ${this.client.version} (pid ${this.client.pid})`);
    return { fresh: true };
  }

  private async reconnect(): Promise<void> {
    this.reconnecting = true;
    const before = this.client.tabs;
    this.opts.log?.('[host] connection lost; reconnecting');
    for (;;) {
      try {
        const { fresh } = await this.start();
        if (fresh) {
          // The host itself went away (it crashed or was killed): its sessions ended with it.
          for (const t of before) if (t.alive) this.opts.send('pty:exit', t.id, -1);
          this.opts.send('host:restarted', before.filter((t) => t.alive).map((t) => ({ sessionId: this.cur(t).sessionId, cwd: t.cwd })));
        }
        break;
      } catch (e) {
        this.opts.log?.(`[host] could not reconnect: ${e}`);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    this.reconnecting = false;
  }

  async spawn(o: { cwd?: string; resume?: string; cols?: number; rows?: number; extraArgs?: string[] } = {}): Promise<HostedTab> {
    const cwd = o.cwd && fs.existsSync(o.cwd) ? o.cwd : this.opts.defaultCwd;
    fs.mkdirSync(cwd, { recursive: true });
    const sessionId = o.resume ?? randomUUID();
    const args = o.resume ? ['--resume', o.resume] : ['--session-id', sessionId];
    if (this.opts.hookSettings) args.push('--settings', this.opts.hookSettings);
    if (this.opts.sessionArgs) args.push(...this.opts.sessionArgs(sessionId));
    if (o.extraArgs?.length) args.push(...o.extraArgs);
    return this.client.spawn({ file: this.claude, args, cwd, env: childEnv(process.env), cols: o.cols ?? 120, rows: o.rows ?? 36, sessionId, resumed: !!o.resume });
  }

  write(id: string, data: string): void { this.client.write(id, data); }
  resize(id: string, cols: number, rows: number): void { if (cols > 0 && rows > 0) this.client.resize(id, cols, rows); }

  /** Close a tab: end its session (or drop it if it already ended). */
  kill(id: string): void {
    const t = this.client.tabs.find((x) => x.id === id);
    if (t?.alive) { this.forgetOnExit.add(id); this.client.kill(id); } else this.client.forget(id);
  }

  /**
   * Type a message into the session and press Enter, as the user would. Multi-line text goes in as a bracketed paste (so its
   * newlines do not submit early). Enter follows after a short pause: sent in the same write, the TUI takes it as part of a
   * paste and adds a newline instead of submitting.
   */
  send(id: string, text: string): boolean {
    const t = this.client.tabs.find((x) => x.id === id);
    if (!t?.alive) return false;
    const body = text.replace(/\r\n?/g, '\n');
    this.client.write(id, body.includes('\n') ? `\x1b[200~${body}\x1b[201~` : body);
    setTimeout(() => this.client.write(id, '\r'), SUBMIT_DELAY_MS);
    return true;
  }

  list(): HostedTab[] { return this.client.tabs.map((t) => this.cur(t)); }

  private cur(t: TabInfo): TabInfo {
    const id = this.opts.currentSession?.(t.sessionId) ?? t.sessionId;
    return id === t.sessionId ? t : { ...t, sessionId: id };
  }
  replay(id: string): Promise<string> { return this.client.replay(id); }

  /**
   * Replace the running host with this build's version. It ends the host's sessions, so it is only called when all are idle,
   * or when the user forces it. Returns the live tabs it had, for resuming.
   */
  async updateHost(): Promise<{ sessionId: string; cwd: string }[]> {
    const live = this.client.tabs.filter((t) => t.alive).map((t) => ({ sessionId: this.cur(t).sessionId, cwd: t.cwd }));
    const old = this.client.tabs;
    this.reconnecting = true; // this disconnect is planned
    const gone = new Promise<void>((r) => this.client.once('disconnected', () => r()));
    this.client.shutdown();
    await Promise.race([gone, new Promise((r) => setTimeout(r, 5000))]);
    for (const t of old) if (t.alive) this.opts.send('pty:exit', t.id, -1);
    this.client.tabs = [];
    await new Promise((r) => setTimeout(r, 700)); // the old host closes its pipe and exits
    try { await this.start(); } finally { this.reconnecting = false; }
    return live;
  }
}
