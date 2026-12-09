// The session host: owns the claude processes (pseudo-terminals) so they outlive the UI. Plain Node, no Electron.
// Tiny on purpose: spawn, keep a scrollback buffer, serve a local pipe. No UI logic, so it almost never needs updating.
//
//   node host.js --version <id>            run the host (listens on the pipe; exits if another host already does)
//   node host.js --detach --version <id>   start a host that is not a child of the caller, then exit at once
//
// Started by the app with --detach: the first process starts the real host detached and exits, so the host's parent is
// gone and it is neither in the app's process tree (taskkill /T) nor in its job. It stops by itself after 10 minutes with
// no live session and no client, or when a client sends `shutdown` (only the app's host update does, when all are idle).
import { spawn as spawnChild } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import * as pty from 'node-pty';
import { PROTOCOL, hostHome, pipePath, type ClientMsg, type HostMsg, type TabInfo } from './protocol';

const argv = process.argv.slice(2);
const opt = (n: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const VERSION = opt('version') ?? 'dev';

if (argv.includes('--detach')) {
  const rest = argv.filter((a) => a !== '--detach');
  const child = spawnChild(process.execPath, [__filename, ...rest], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  process.exit(0);
}

const SCROLLBACK = 4 * 1024 * 1024; // raw output kept per session for replay on reconnect
const FLUSH_MS = 8;
const IDLE_EXIT_MS = 10 * 60_000;

const LOG = path.join(hostHome(), 'host.log');
function log(line: string): void {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > 1_000_000) fs.renameSync(LOG, LOG + '.old');
    fs.appendFileSync(LOG, `${new Date().toISOString()} [${process.pid} ${VERSION}] ${line}\n`);
  } catch { /* logging must never stop the host */ }
}

interface Tab { info: TabInfo; proc: pty.IPty; chunks: string[]; size: number; pending: string; timer: NodeJS.Timeout | null }
const tabs = new Map<string, Tab>();
const clients = new Set<net.Socket>();
const started = Date.now();
let n = 0;
let idleSince = Date.now();

function send(sock: net.Socket, m: HostMsg): void { if (!sock.destroyed) sock.write(JSON.stringify(m) + '\n'); }
function broadcast(m: HostMsg): void { const s = JSON.stringify(m) + '\n'; for (const c of clients) if (!c.destroyed) c.write(s); }
const list = (): TabInfo[] => [...tabs.values()].map((t) => t.info);

function flush(t: Tab): void {
  if (t.timer) { clearTimeout(t.timer); t.timer = null; }
  if (!t.pending) return;
  broadcast({ t: 'data', id: t.info.id, data: t.pending });
  t.pending = '';
}

function keep(t: Tab, d: string): void {
  t.chunks.push(d);
  t.size += d.length;
  while (t.size > SCROLLBACK && t.chunks.length > 1) t.size -= t.chunks.shift()!.length;
}

function spawnTab(m: Extract<ClientMsg, { t: 'spawn' }>): TabInfo {
  const proc = pty.spawn(m.file, m.args, { name: 'xterm-256color', cols: m.cols, rows: m.rows, cwd: m.cwd, env: m.env, useConpty: true });
  const info: TabInfo = { id: `h${Date.now().toString(36)}${++n}`, sessionId: m.sessionId, cwd: m.cwd, pid: proc.pid, alive: true, exitCode: null,
    started: Date.now(), cols: m.cols, rows: m.rows, resumed: m.resumed };
  const t: Tab = { info, proc, chunks: [], size: 0, pending: '', timer: null };
  tabs.set(info.id, t);
  proc.onData((d) => {
    keep(t, d);
    t.pending += d;
    if (!t.timer) t.timer = setTimeout(() => flush(t), FLUSH_MS);
  });
  proc.onExit(({ exitCode }) => {
    flush(t);
    info.alive = false;
    info.exitCode = exitCode;
    log(`exit ${info.id} session ${info.sessionId} code ${exitCode}`);
    broadcast({ t: 'exit', id: info.id, code: exitCode });
    broadcast({ t: 'tabs', tabs: list() });
  });
  log(`spawn ${info.id} session ${info.sessionId} pid ${proc.pid} in ${m.cwd}`);
  return info;
}

function handle(sock: net.Socket, m: ClientMsg): void {
  const t = 'id' in m ? tabs.get(m.id) : undefined;
  switch (m.t) {
    case 'hello': return send(sock, { t: 'hello', protocol: PROTOCOL, version: VERSION, pid: process.pid, started, tabs: list() });
    case 'spawn':
      try { send(sock, { t: 'spawned', req: m.req, tab: spawnTab(m) }); broadcast({ t: 'tabs', tabs: list() }); } catch (e) {
        log(`spawn failed: ${e}`);
        send(sock, { t: 'spawned', req: m.req, tab: null, error: String(e) });
      }
      return;
    case 'write': if (t?.info.alive) t.proc.write(m.data); return;
    case 'resize':
      if (t?.info.alive && m.cols > 0 && m.rows > 0) { try { t.proc.resize(m.cols, m.rows); t.info.cols = m.cols; t.info.rows = m.rows; } catch { /* exited */ } }
      return;
    case 'kill':
      if (t?.info.alive) { try { t.proc.kill(); } catch { /* gone */ } }
      return;
    case 'forget':
      if (t && !t.info.alive) { tabs.delete(m.id); broadcast({ t: 'tabs', tabs: list() }); }
      return;
    case 'replay': return send(sock, { t: 'replay', req: m.req, id: m.id, data: t ? t.chunks.join('') : '' });
    case 'shutdown':
      log(`shutdown asked; ending ${list().filter((x) => x.alive).length} live sessions`);
      for (const x of tabs.values()) if (x.info.alive) { try { x.proc.kill(); } catch { /* */ } }
      setTimeout(() => quit(0), 500);
      return;
  }
}

const server = net.createServer((sock) => {
  clients.add(sock);
  sock.setEncoding('utf8');
  let buf = '';
  sock.on('data', (chunk: string) => {
    buf += chunk;
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      try { handle(sock, JSON.parse(line) as ClientMsg); } catch (e) { log(`bad message: ${e}`); }
    }
  });
  sock.on('close', () => { clients.delete(sock); idleSince = Date.now(); });
  sock.on('error', () => { clients.delete(sock); });
});

// A Unix socket file outlives its process; unlink it on the way out so the next host can listen.
let listening = false;
function quit(code: number): never {
  if (listening && process.platform !== 'win32') {
    try { fs.unlinkSync(pipePath()); } catch (e) { log(`unlink ${pipePath()}: ${e}`); }
  }
  process.exit(code);
}

server.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code !== 'EADDRINUSE') { log(`server error: ${e}`); process.exit(1); }
  if (process.platform === 'win32') { log('another host is running; exiting'); process.exit(0); }
  // On macOS/Linux the file may be left by a host that crashed or was killed: probe it before giving up.
  const probe = net.connect(pipePath());
  probe.once('connect', () => { probe.destroy(); log('another host is running; exiting'); process.exit(0); });
  probe.once('error', (pe: NodeJS.ErrnoException) => {
    if (pe.code !== 'ECONNREFUSED' && pe.code !== 'ENOENT') { log(`probe ${pipePath()}: ${pe}`); process.exit(1); }
    log(`removing stale socket ${pipePath()}`);
    try { fs.unlinkSync(pipePath()); } catch (ue) { log(`unlink ${pipePath()}: ${ue}`); process.exit(1); }
    server.listen(pipePath());
  });
});

server.on('listening', () => { listening = true; });

server.listen(pipePath(), () => {
  log(`listening on ${pipePath()} (protocol ${PROTOCOL})`);
  try { fs.writeFileSync(path.join(hostHome(), 'running.json'), JSON.stringify({ pid: process.pid, version: VERSION, started })); } catch { /* */ }
});

// Stop when nothing needs the host any more.
setInterval(() => {
  const live = [...tabs.values()].some((t) => t.info.alive);
  if (live || clients.size) { idleSince = Date.now(); return; }
  if (Date.now() - idleSince > IDLE_EXIT_MS) { log('idle: no sessions and no clients; exiting'); quit(0); }
}, 30_000).unref();

process.on('uncaughtException', (e) => log(`uncaught: ${e?.stack ?? e}`));
