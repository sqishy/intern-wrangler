// The app's side of the session host: installs the host's files outside the repo, starts it detached when it is not
// running, and talks to it over its pipe. Node only (no Electron), so it can be tested and reused.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { PROTOCOL, hostHome, pipePath, type ClientMsg, type HostMsg, type TabInfo } from '../host/protocol';

export interface InstalledHost { version: string; dir: string; script: string }

const PTY_PARTS = ['package.json', 'lib', path.join('prebuilds', `${process.platform}-${process.arch}`), 'build'];

/**
 * Copy the built host (out/host/host.js) and node-pty into <hostHome>/v-<version>/, where version is a hash of both.
 * A running host keeps its own folder, so rebuilding or pulling the repo never changes the files it has open.
 */
export function installHost(root: string): InstalledHost {
  const built = path.join(root, 'out', 'host', 'host.js');
  const ptyDir = path.join(root, 'node_modules', 'node-pty');
  const ptyVersion = JSON.parse(fs.readFileSync(path.join(ptyDir, 'package.json'), 'utf8')).version as string;
  const version = createHash('sha1').update(fs.readFileSync(built)).update(ptyVersion).digest('hex').slice(0, 10);
  const dir = path.join(hostHome(), `v-${version}`);
  const script = path.join(dir, 'host.js');
  if (!fs.existsSync(path.join(dir, '.complete'))) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(built, script);
    for (const part of PTY_PARTS) {
      const from = path.join(ptyDir, part);
      if (fs.existsSync(from)) fs.cpSync(from, path.join(dir, 'node_modules', 'node-pty', part), { recursive: true });
    }
    fs.writeFileSync(path.join(dir, '.complete'), new Date().toISOString());
  }
  // node-pty 1.1.0's darwin prebuilds ship spawn-helper without the execute bit; without it every spawn fails (posix_spawnp).
  if (process.platform !== 'win32') {
    const helper = path.join(dir, 'node_modules', 'node-pty', 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper');
    try { if (fs.existsSync(helper)) fs.chmodSync(helper, 0o755); } catch (e) { console.warn(`[host] chmod ${helper}: ${e}`); }
  }
  return { version, dir, script };
}

/** Delete installed host versions other than `keep` (a running host's folder fails to delete and is skipped). */
export function pruneHosts(keep: string[]): void {
  let names: string[] = [];
  try { names = fs.readdirSync(hostHome()); } catch { return; }
  for (const n of names) {
    if (!n.startsWith('v-') || keep.includes(n.slice(2))) continue;
    try { fs.rmSync(path.join(hostHome(), n), { recursive: true, force: true }); } catch { /* in use */ }
  }
}

/** Start a host detached from this process (it outlives the app). `node` is the system Node, not Electron. */
export function startHost(node: string, h: InstalledHost): void {
  const child = spawn(node, [h.script, '--detach', '--version', h.version], { detached: true, stdio: 'ignore', windowsHide: true, cwd: h.dir });
  child.unref();
}

export class HostClient extends EventEmitter {
  private sock: net.Socket | null = null;
  private buf = '';
  private req = 0;
  private waiting = new Map<number, (m: HostMsg) => void>();
  tabs: TabInfo[] = [];
  version = '';
  pid = 0;

  /** Connect, retrying for up to `ms` (a host that was just started needs a moment). Resolves false if there is none. */
  async connect(ms = 0): Promise<boolean> {
    const until = Date.now() + ms;
    for (;;) {
      const ok = await this.tryConnect();
      if (ok) return true;
      if (Date.now() >= until) return false;
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  private tryConnect(): Promise<boolean> {
    return new Promise((resolve) => {
      const s = net.connect(pipePath());
      let settled = false;
      s.setEncoding('utf8');
      s.once('error', () => { if (!settled) { settled = true; resolve(false); } });
      s.once('connect', () => {
        this.sock = s;
        this.buf = '';
        s.on('data', (c: string) => this.onData(c));
        s.on('close', () => { if (this.sock === s) { this.sock = null; this.emit('disconnected'); } });
        s.on('error', () => { /* close follows */ });
        this.send({ t: 'hello', protocol: PROTOCOL });
        this.once('hello', () => { settled = true; resolve(true); });
      });
    });
  }

  get connected(): boolean { return !!this.sock; }

  private onData(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let m: HostMsg;
      try { m = JSON.parse(line); } catch { continue; }
      switch (m.t) {
        case 'hello': this.version = m.version; this.pid = m.pid; this.tabs = m.tabs; this.emit('hello', m); this.emit('tabs', this.tabs); break;
        case 'tabs': this.tabs = m.tabs; this.emit('tabs', this.tabs); break;
        case 'data': this.emit('data', m.id, m.data); break;
        case 'exit': this.emit('exit', m.id, m.code); break;
        case 'spawned': case 'replay': { const f = this.waiting.get(m.req); this.waiting.delete(m.req); f?.(m); break; }
      }
    }
  }

  private send(m: ClientMsg): void { this.sock?.write(JSON.stringify(m) + '\n'); }

  private ask<T extends HostMsg>(m: ClientMsg & { req: number }): Promise<T> {
    return new Promise((resolve, reject) => {
      if (!this.sock) return reject(new Error('session host not connected'));
      const timer = setTimeout(() => { this.waiting.delete(m.req); reject(new Error('session host did not answer')); }, 15_000);
      this.waiting.set(m.req, (r) => { clearTimeout(timer); resolve(r as T); });
      this.send(m);
    });
  }

  async spawn(o: { file: string; args: string[]; cwd: string; env: Record<string, string>; cols: number; rows: number; sessionId: string; resumed: boolean }): Promise<TabInfo> {
    const r = await this.ask<Extract<HostMsg, { t: 'spawned' }>>({ t: 'spawn', req: ++this.req, ...o });
    if (!r.tab) throw new Error(r.error ?? 'spawn failed');
    return r.tab;
  }
  async replay(id: string): Promise<string> {
    return (await this.ask<Extract<HostMsg, { t: 'replay' }>>({ t: 'replay', req: ++this.req, id })).data;
  }
  write(id: string, data: string): void { this.send({ t: 'write', id, data }); }
  resize(id: string, cols: number, rows: number): void { this.send({ t: 'resize', id, cols, rows }); }
  kill(id: string): void { this.send({ t: 'kill', id }); }
  forget(id: string): void { this.send({ t: 'forget', id }); }
  shutdown(): void { this.send({ t: 'shutdown' }); }
  close(): void { this.sock?.end(); this.sock = null; }
}
