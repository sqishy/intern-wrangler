// Electron main process: window, hosted Claude Code sessions in pseudo-terminals, the fleet watcher,
// desktop notifications, CPU log, and (with --dev-control) a localhost control port for automated checks.
import { app, BrowserWindow, ipcMain, Notification, dialog, shell } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { FleetWatcher, defaultWatcherOptions, type Snapshot } from '../core/fleetWatcher';
import { PtyHost, type HostedTab } from './ptyHost';
import { closeDerived, closeTickets, fleetDir, pruneTickets, readLock, releaseSession, unlock, writeRoster, type RosterEntry } from '../fleet/store';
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

/** His global settings (read-only). */
function userSettings(): { statusLine?: { type?: string; command?: string }; hooks?: unknown } {
  try { return JSON.parse(fs.readFileSync(path.join(app.getPath('home'), '.claude', 'settings.json'), 'utf8')); } catch { return {}; }
}

// Settings passed to hosted sessions with --settings (per process). The fleet hooks and the status-line tap are installed
// globally now (2026-12-02); adding them here too would make every event fire twice, so each is added only when his
// global settings do not already have it (a machine without the global install still gets them per tab).
function writeHookSettings(): string {
  const fwd = (p: string) => p.replace(/\\/g, '/');
  const hook = fwd(path.join(ROOT, 'hooks', 'fleet-hook.mjs'));
  const tap = fwd(path.join(ROOT, 'hooks', 'statusline_tap.py'));
  const user = userSettings();
  const globalHooks = JSON.stringify(user.hooks ?? {}).includes('fleet-hook.mjs');
  const userLine = user.statusLine?.type === 'command' ? String(user.statusLine.command ?? '') : '';
  const globalTap = userLine.includes('statusline_tap.py');
  // async: logging must never hold a session up.
  const entry = [{ hooks: [{ type: 'command', command: `node "${hook}"`, async: true, timeout: 10 }] }];
  const settings: Record<string, unknown> = {
    // The fleet tools may be used without a prompt (they only touch ~/.claude/fleet).
    permissions: { allow: ['mcp__fleet'] },
  };
  if (!globalHooks) settings.hooks = { SessionStart: entry, UserPromptSubmit: entry, Notification: entry, Stop: entry, SessionEnd: entry };
  if (!globalTap) settings.statusLine = { type: 'command', command: `python "${tap}"${userLine ? ' ' + userLine : ''}` };
  console.log(`[settings] per-tab hooks: ${globalHooks ? 'no (global)' : 'yes'}; per-tab status-line tap: ${globalTap ? 'no (global)' : 'yes'}`);
  const file = path.join(app.getPath('userData'), 'fleet-hooks.settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2));
  return file;
}

/** Per-session: the fleet MCP server (it must know which session it serves) and the agent rules. */
function sessionArgs(sessionId: string): string[] {
  const fwd = (p: string) => p.replace(/\\/g, '/');
  const file = path.join(app.getPath('userData'), 'mcp', `${sessionId}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const server = { type: 'stdio', command: 'node', args: [fwd(path.join(__dirname, 'fleet', 'mcp.js')), '--session', sessionId] };
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { fleet: server } }, null, 2));
  return ['--mcp-config', file, '--append-system-prompt-file', path.join(ROOT, 'docs', 'agent-rules.md')];
}

// The tabs that were open, so the next start can offer to resume them.
const openTabsFile = () => path.join(app.getPath('userData'), 'open-tabs.json');
function rememberTabs(tabs: HostedTab[]): void {
  try { fs.writeFileSync(openTabsFile(), JSON.stringify(tabs.map((t) => ({ sessionId: t.sessionId, cwd: t.cwd })), null, 1)); } catch { /* */ }
}
function previousTabs(): { sessionId: string; cwd: string }[] {
  try { return JSON.parse(fs.readFileSync(openTabsFile(), 'utf8')); } catch { return []; }
}

/** Tell the window's Sent list (and the console) what the app did on its own. */
function logToUi(line: string): void {
  console.log(`[fleet] ${line}`);
  win?.webContents.send('ui:log', line);
}

/** A session ended: its resources go to the next in line, and it leaves every line. */
function releaseEnded(sessionId: string, name: string): void {
  for (const r of releaseSession(fleetDir(), sessionId)) {
    if (r.held) logToUi(`${name} ended holding ${r.resource}: released${r.next ? ' to the next in line' : ''}.`);
    else logToUi(`${name} ended while in line for ${r.resource}: taken out of the line.`);
  }
}

let rosterKey = '';
/** The fleet's sessions for the `who` tool, written when they change. */
function updateRoster(snap: Snapshot, hosted: Set<string>): void {
  const sessions: RosterEntry[] = snap.sessions.filter((s) => s.status !== 'ended').map((s) => ({
    id: s.sessionId, title: s.title ?? s.project, folder: s.cwd, state: s.status, hosted: hosted.has(s.sessionId), last_activity: s.lastActivity,
  }));
  const key = JSON.stringify(sessions.map((s) => [s.id, s.title, s.state, s.hosted]));
  if (key === rosterKey) return;
  rosterKey = key;
  try { writeRoster(fleetDir(), sessions); } catch (e) { console.warn(`roster: ${e}`); }
}

/**
 * Windows shows toasts from an unpackaged app only if a Start-menu shortcut carries its AppUserModelID. Create (or fix) the
 * "Agent IDE" shortcut: it starts this app, and lets its notifications show.
 */
const APP_ID = 'agent-ide';
function ensureStartMenuShortcut(): void {
  if (process.platform !== 'win32') return;
  const link = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Agent IDE.lnk');
  const want = { target: process.execPath, args: `"${ROOT}"`, cwd: ROOT, appUserModelId: APP_ID, description: 'Agent IDE: many Claude Code sessions at once' };
  try {
    const have = fs.existsSync(link) ? shell.readShortcutLink(link) : null;
    if (have && have.target === want.target && have.args === want.args && have.appUserModelId === APP_ID) return;
    const ok = shell.writeShortcutLink(link, have ? 'replace' : 'create', want);
    console.log(`[notify] Start-menu shortcut ${ok ? 'written' : 'could not be written'}: ${link}`);
  } catch (e) {
    console.warn(`[notify] shortcut: ${e}`);
  }
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1600, height: 960, backgroundColor: '#141517', title: 'Agent IDE', show: !flag('hidden'),
    // --hidden: test runs paint off screen (capturePage still works) instead of popping a window over his work.
    paintWhenInitiallyHidden: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: !flag('hidden') },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'), { query: { renderer: termRenderer } });
  win.on('closed', () => { win = null; });
  win.on('focus', () => win?.flashFrame(false));
}

function notifyNewTickets(snap: Snapshot, initial: boolean): void {
  let fresh = false;
  for (const t of snap.tickets) {
    const key = t.key;
    if (notified.has(key)) continue;
    notified.add(key);
    if (initial) continue; // do not announce what was already waiting at start-up
    fresh = true;
    if (!Notification.isSupported()) continue;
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
    n.on('failed', (_e, err) => console.warn(`[notify] failed: ${err}`));
    n.on('show', () => console.log('[notify] shown'));
    n.show();
    console.log(`[notify] ${name}: ${t.title.slice(0, 80)}`);
  }
  // Toasts can be off in Windows (his are: Settings > System > Notifications). Flash the taskbar button as well, until he
  // looks at the window.
  if (fresh && win && !win.isFocused()) win.flashFrame(true);
}

// Test runs (--dev-control) keep their own profile, so they never share a cache or settings file with his running copy.
if (flag('dev-control')) app.setPath('userData', path.join(SCRATCH, 'userdata-dev'));

app.whenReady().then(() => {
  app.setAppUserModelId(APP_ID); // Windows needs this, and a Start-menu shortcut with the same id, for notifications
  ensureStartMenuShortcut();
  const ptys = new PtyHost({
    defaultCwd: SCRATCH,
    // Hosted sessions get the fleet hooks through --settings (per process; nothing global is touched).
    hookSettings: flag('no-hooks') ? null : writeHookSettings(),
    send: (channel, ...args) => win?.webContents.send(channel, ...args),
    sessionArgs: flag('no-fleet') ? undefined : sessionArgs,
    onTabsChanged: rememberTabs,
    onExit: (tab) => releaseEnded(tab.sessionId, lastSnapshot?.sessions.find((s) => s.sessionId === tab.sessionId)?.title ?? tab.sessionId.slice(0, 8)),
  });
  const lastTime = previousTabs(); // read before any tab of this run overwrites it
  createWindow();

  const watcher = new FleetWatcher({ ...defaultWatcherOptions(), stalledAfterMs: Number(flagValue('stalled-min') ?? 10) * 60_000 });
  watcher.on('snapshot', (snap: Snapshot, initial: boolean) => {
    lastSnapshot = snap;
    updateRoster(snap, new Set(ptys.list().filter((t) => t.alive).map((t) => t.sessionId)));
    // Sessions seen to end (SessionEnd hook) that still hold or wait for a resource.
    const involved = new Set(snap.resources.flatMap((r) => [r.holderId, ...r.queue.map((q) => q.id)]));
    for (const s of snap.sessions) {
      if (s.status === 'ended' && (involved.has(s.sessionId) || s.waitsOn)) releaseEnded(s.sessionId, s.title ?? s.project);
    }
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
  ipcMain.handle('pty:send', (_e, id: string, text: string) => ptys.send(id, text));
  ipcMain.on('pty:resize', (_e, id: string, cols: number, rows: number) => ptys.resize(id, cols, rows));
  ipcMain.on('pty:kill', (_e, id: string) => ptys.kill(id));
  ipcMain.on('log', (_e, msg: string) => console.log(msg));
  ipcMain.handle('dialog:folder', async () => {
    if (!win) return null;
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'], defaultPath: SCRATCH });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('tabs:previous', () => lastTime);
  // The user closes a ticket himself (the fallback when the agent did not): an agent's ticket file, or a derived one.
  ipcMain.handle('ticket:close', (_e, t: { sessionId: string; key: string; title: string; ticketId?: string }) => {
    if (t.ticketId) closeTickets(fleetDir(), t.sessionId, 'user', t.ticketId);
    else closeDerived(fleetDir(), t.sessionId, t.key, t.title);
    return true;
  });
  // Free a resource whose holder is stuck: it goes to the next in line.
  ipcMain.handle('resource:free', (_e, resource: string) => {
    const l = readLock(fleetDir(), resource);
    return unlock(fleetDir(), resource, l?.holder ?? '', true);
  });
  pruneTickets(fleetDir(), 7 * 24 * 3600_000);
  ipcMain.handle('app:defaults', () => ({ cwd: SCRATCH, renderer: termRenderer }));

  const port = flagValue('dev-control');
  if (port && win) startDevControl(Number(port), { win, ptys, cpu, shotsDir: path.join(SCRATCH, 'shots') });

  app.on('before-quit', () => { ptys.killAll(); cpu?.stop(); watcher.stop(); });
  app.on('window-all-closed', () => app.quit());
});
