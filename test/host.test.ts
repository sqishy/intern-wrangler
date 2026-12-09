import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HostClient, installHost, startHost } from '../src/main/hostClient';

const ROOT = path.resolve(__dirname, '..');
let home: string;
const pipe = process.platform === 'win32'
  ? `\\\\.\\pipe\\agent-ide-host-test-${process.pid}`
  : path.join(os.tmpdir(), `agent-ide-host-test-${process.pid}.sock`);

beforeAll(() => {
  spawnSync(process.execPath, [path.join(ROOT, 'build.mjs')], { cwd: ROOT });
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ide-host-'));
  process.env.AGENT_IDE_HOST_HOME = home;
  process.env.AGENT_IDE_HOST_PIPE = pipe;
});
afterAll(() => {
  delete process.env.AGENT_IDE_HOST_HOME;
  delete process.env.AGENT_IDE_HOST_PIPE;
  try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* host may still be closing */ }
});

const until = async (f: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!f()) { if (Date.now() > end) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 50)); }
};

describe('session host', () => {
  it('installs into its own versioned folder, once', () => {
    const a = installHost(ROOT);
    const b = installHost(ROOT);
    expect(a).toEqual(b);
    expect(fs.existsSync(path.join(a.dir, 'node_modules', 'node-pty', 'lib', 'index.js'))).toBe(true);
    expect(a.dir.startsWith(home)).toBe(true);
  });

  it('keeps sessions and scrollback across clients, and stops on shutdown', async () => {
    const h = installHost(ROOT);
    startHost(process.execPath, h);
    const c1 = new HostClient();
    expect(await c1.connect(8000)).toBe(true);
    expect(c1.version).toBe(h.version);

    const env = { ...process.env } as Record<string, string>;
    const tab = await c1.spawn({ file: process.execPath, args: ['-e', 'let i=0; setInterval(() => console.log("tick " + (++i)), 100)'],
      cwd: home, env, cols: 80, rows: 24, sessionId: 'S1', resumed: false });
    expect(tab.alive).toBe(true);
    let seen = '';
    c1.on('data', (id: string, d: string) => { if (id === tab.id) seen += d; });
    await until(() => /tick 3/.test(seen));

    // The UI goes away; the session keeps running.
    c1.close();
    await new Promise((r) => setTimeout(r, 600));
    const c2 = new HostClient();
    expect(await c2.connect(3000)).toBe(true);
    expect(c2.tabs.find((t) => t.id === tab.id)?.alive).toBe(true);
    const replay = await c2.replay(tab.id);
    expect(replay).toMatch(/tick 3/);
    const n = Number(/tick (\d+)\s*$/.exec(replay.trim())?.[1]);
    expect(n).toBeGreaterThan(6); // it kept ticking while nobody was connected

    // A second host does not start while one runs.
    startHost(process.execPath, h);
    await new Promise((r) => setTimeout(r, 800));
    const c3 = new HostClient();
    expect(await c3.connect(2000)).toBe(true);
    expect(c3.pid).toBe(c2.pid);
    c3.close();

    let exited = false;
    c2.on('exit', (id: string) => { if (id === tab.id) exited = true; });
    c2.kill(tab.id);
    await until(() => exited);
    c2.shutdown();
    await until(() => !c2.connected);
    const c4 = new HostClient();
    expect(await c4.connect(500)).toBe(false);
    if (process.platform !== 'win32') expect(fs.existsSync(pipe)).toBe(false); // shutdown removes its socket file
  }, 40_000);

  it.skipIf(process.platform === 'win32')('starts over a socket file left by a dead host', async () => {
    // A host killed with SIGKILL leaves its socket file behind.
    const dead = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(pipe)}, () => console.log('up'))`]);
    await new Promise((r) => dead.stdout.once('data', r));
    dead.kill('SIGKILL');
    await new Promise((r) => dead.once('exit', r));
    expect(fs.existsSync(pipe)).toBe(true);
    const h = installHost(ROOT);
    startHost(process.execPath, h);
    const c = new HostClient();
    expect(await c.connect(8000)).toBe(true);
    c.shutdown();
    await until(() => !c.connected);
  }, 20_000);
});
