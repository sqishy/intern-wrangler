// Electron main process: window, hosted Claude Code sessions in pseudo-terminals, the fleet watcher,
// desktop notifications, CPU log, and (with --dev-control) a localhost control port for automated checks.
import { app, BrowserWindow, ipcMain, Notification, dialog } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { FleetWatcher, defaultWatcherOptions, type Snapshot } from '../core/fleetWatcher';
import { PtyHost } from './ptyHost';
import { CpuLog } from './cpuLog';
import { startDevControl } from './devControl';

const ROOT = path.resolve(__dirname, '..'); // project folder (out/ is one level down)
const SCRATCH = path.join(ROOT, 'scratch');
const argv = process.argv;
const flag = (name: string) => argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
const flagValue = (name: string) => flag(name)?.split('=').slice(1).join('=');

// Renderer choice for the terminal: webgl (default) or dom, for comparing CPU.
const termRenderer = flagValue('renderer') ?? 'webgl';

let win: BrowserWindow | null = null;
let lastSnapshot: Snapshot | null = null;
const notified = new Set<string>(); // tickets already announced: sessionId + since

function writeHookSettings(): string {
  const hook = path.join(ROOT, 'hooks', 'fleet-hook.mjs').replace(/\\/g, '/');
  const entry = [{ hooks: [{ type: 'command', command: `node "${hook}"`, timeout: 10 }] }];
  const settings = { hooks: { SessionStart: entry, UserPromptSubmit: entry, Notification: entry, Stop: entry, SessionEnd: entry } };
  const file = path.join(app.getPath('userData'), 'fleet-hooks.settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2));
  return file;
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1600, height: 960, backgroundColor: '#141517', title: 'Agent IDE', show: !flag('hidden'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'), { query: { renderer: termRenderer } });
  win.on('closed', () => { win = null; });
}

function notifyNewTickets(snap: Snapshot, initial: boolean): void {
  for (const t of snap.tickets) {
    const key = `${t.sessionId}:${t.since}`;
    if (notified.has(key)) continue;
    notified.add(key);
    if (initial || !Notification.isSupported()) continue; // do not announce what was already waiting at start-up
    const s = snap.sessions.find((x) => x.sessionId === t.sessionId);
    const name = s?.title ?? s?.project ?? t.sessionId.slice(0, 8);
    const n = new Notification({
      title: `${name} is waiting on you`,
      body: (t.kind === 'permission' ? 'Permission: ' : '') + t.title.slice(0, 200),
    });
    n.on('click', () => {
      if (!win) return;
      if (win.isMinimized()) win.restore();
      win.show(); win.focus();
      win.webContents.send('ui:openTicket', t.sessionId);
    });
    n.show();
    console.log(`[notify] ${name}: ${t.title.slice(0, 80)}`);
  }
}

app.whenReady().then(() => {
  app.setAppUserModelId('agent-ide'); // Windows needs this for notifications
  const ptys = new PtyHost({
    defaultCwd: SCRATCH,
    // Hosted sessions get the fleet hooks through --settings (per process; nothing global is touched).
    hookSettings: flag('no-hooks') ? null : writeHookSettings(),
    send: (channel, ...args) => win?.webContents.send(channel, ...args),
  });
  createWindow();

  const watcher = new FleetWatcher({ ...defaultWatcherOptions(), stalledAfterMs: Number(flagValue('stalled-min') ?? 10) * 60_000 });
  watcher.on('snapshot', (snap: Snapshot, initial: boolean) => {
    lastSnapshot = snap;
    notifyNewTickets(snap, initial);
    win?.webContents.send('fleet:snapshot', snap);
  });
  watcher.on('warn', (m) => console.warn(m));
  watcher.start();

  const cpuFile = flagValue('cpu-log');
  const cpu = cpuFile ? new CpuLog(path.resolve(cpuFile)) : null;
  cpu?.start();

  ipcMain.handle('fleet:get', () => lastSnapshot);
  ipcMain.handle('pty:spawn', (_e, opts: { cwd?: string; resume?: string; cols?: number; rows?: number; extraArgs?: string[] }) => ptys.spawn(opts));
  ipcMain.handle('pty:list', () => ptys.list());
  ipcMain.on('pty:write', (_e, id: string, data: string) => ptys.write(id, data));
  ipcMain.on('pty:resize', (_e, id: string, cols: number, rows: number) => ptys.resize(id, cols, rows));
  ipcMain.on('pty:kill', (_e, id: string) => ptys.kill(id));
  ipcMain.on('log', (_e, msg: string) => console.log(msg));
  ipcMain.handle('dialog:folder', async () => {
    if (!win) return null;
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'], defaultPath: SCRATCH });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('app:defaults', () => ({ cwd: SCRATCH, renderer: termRenderer }));

  const port = flagValue('dev-control');
  if (port && win) startDevControl(Number(port), { win, ptys, cpu, shotsDir: path.join(SCRATCH, 'shots') });

  app.on('before-quit', () => { ptys.killAll(); cpu?.stop(); watcher.stop(); });
  app.on('window-all-closed', () => app.quit());
});
