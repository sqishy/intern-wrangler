// Electron main process: window, hosted Claude Code sessions in pseudo-terminals, the fleet watcher,
// desktop notifications, CPU log, and (with --dev-control) a localhost control port for automated checks.
import { app, BrowserWindow, globalShortcut, ipcMain, dialog, shell } from 'electron';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fromGitBash } from '../core/links';
import { post } from './postman';
import { FbRelay, modApi } from './fbRelay';
import { checkRounds, compileRound, startRound } from './statusReport';
import { frequentFolders } from './frequentFolders';
import { markStutter } from './stutterMark';
import { autoNameFolder, firstPrompt, suggestName } from './autoName';
import { FleetWatcher, defaultWatcherOptions, type Snapshot } from '../core/fleetWatcher';
import { PtyHost, findOnPath, type HostedTab } from './ptyHost';
import { PidChecker } from './procs';
import { unfinishedSubagents } from '../core/subagents';
import { currentSession } from '../core/clears';
import { readSuccessors } from '../core/clearsFile';
import { releaseAwake } from '../fleet/awake';
import { bumpBuild, cancelBuild, releaseBuilds, setLimits, tickBuilders } from '../fleet/builders';
import { closeDerived, closeTickets, fleetDir, markNameSynced, setIgnored, setName, setTags, writeOrder, pruneTickets, readLock, releaseSession, unlock, writeRoster, type RosterEntry } from '../fleet/store';
import { CpuLog } from './cpuLog';
import { startDevControl } from './devControl';
import { SprintMirror } from './sprintMirror';
import { processRequests } from './sessionApi';
import { postmanDir } from './postman';

const ROOT = path.resolve(__dirname, '..'); // project folder (out/ is one level down)
const SCRATCH = path.join(ROOT, 'scratch');
// Where a new session starts before any was opened in this run: the project folder (his ask, 2026-12-05: never scratch). Test runs
// keep scratch, so their sessions count as tests.
const DEFAULT_CWD = process.argv.some((a) => a.startsWith('--dev-control')) ? SCRATCH : ROOT;
const argv = process.argv;
const flag = (name: string) => argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
const flagValue = (name: string) => flag(name)?.split('=').slice(1).join('=');

// Renderer choice for the terminal: webgl (default) or dom, for comparing CPU.
const termRenderer = flagValue('renderer') ?? 'webgl';

let win: BrowserWindow | null = null;
let lastSnapshot: Snapshot | null = null;
const notified = new Set<string>(); // tickets already signalled, by key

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
  const python = process.platform === 'win32' ? 'python' : 'python3';
  if (!globalTap) settings.statusLine = { type: 'command', command: `${python} "${tap}"${userLine ? ' ' + userLine : ''}` };
  console.log(`[settings] per-tab hooks: ${globalHooks ? 'no (global)' : 'yes'}; per-tab status-line tap: ${globalTap ? 'no (global)' : 'yes'}`);
  const file = path.join(app.getPath('userData'), 'fleet-hooks.settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2));
  return file;
}

/**
 * Every session ever started (or resumed) in the app: each has an MCP config file, written before its claude starts. The watcher reads
 * and lists only these.
 */
let appSessionIds: Set<string> | null = null;
function appSessions(): Set<string> {
  if (!appSessionIds) {
    let files: string[] = [];
    try { files = fs.readdirSync(path.join(app.getPath('userData'), 'mcp')); } catch { /* none yet */ }
    appSessionIds = new Set(files.filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)));
  }
  return appSessionIds;
}

/** Per-session: the fleet MCP server (it must know which session it serves) and the agent rules. */
function sessionArgs(sessionId: string): string[] {
  appSessions().add(sessionId);
  const fwd = (p: string) => p.replace(/\\/g, '/');
  const file = path.join(app.getPath('userData'), 'mcp', `${sessionId}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const server = { type: 'stdio', command: 'node', args: [fwd(path.join(__dirname, 'fleet', 'mcp.js')), '--session', sessionId] };
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { fleet: server } }, null, 2));
  return ['--mcp-config', file, '--append-system-prompt-file', path.join(ROOT, 'docs', 'agent-rules.md')];
}

// The tabs that were open, so the next start can offer to resume them.
const openTabsFile = () => path.join(app.getPath('userData'), 'open-tabs.json');
type OpenTab = { sessionId: string; cwd: string };
let openTabs: OpenTab[] = [];
/** Tabs lost with the host that he was offered to resume and has not answered: kept in the file, so quitting does not lose them. */
let offeredTabs: OpenTab[] = [];
function rememberTabs(tabs: OpenTab[]): void {
  openTabs = tabs.map((t) => ({ sessionId: t.sessionId, cwd: t.cwd }));
  const all = [...openTabs, ...offeredTabs.filter((o) => !openTabs.some((t) => t.sessionId === o.sessionId))];
  try { fs.writeFileSync(openTabsFile(), JSON.stringify(all, null, 1)); } catch { /* */ }
}
function offerTabs(tabs: OpenTab[]): void { offeredTabs = tabs; rememberTabs(openTabs); }
function previousTabs(): OpenTab[] {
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
  try {
    const a = releaseAwake(fleetDir(), sessionId);
    if (a.released) logToUi(`${name} ended while keeping the PC awake: taken off the list${a.restored ? '; sleep settings restored' : ''}.`);
  } catch (e) { logToUi(`Could not restore the sleep settings after ${name} ended: ${e}`); }
  const jobs = releaseBuilds(fleetDir(), sessionId);
  if (jobs.length) logToUi(`${name} ended with ${jobs.length} build job${jobs.length === 1 ? '' : 's'} (running, in line or in review): taken off the builder list.`);
}

let rosterKey = '';
/** The fleet's sessions (those in the app's tabs) for the `who` tool, written when they change. */
function updateRoster(snap: Snapshot, hosted: Set<string>): void {
  // A test run lists only its own sessions: never over his roster.
  if (flag('dev-control') && !process.env.AGENT_IDE_FLEET_DIR) return;
  const sessions: RosterEntry[] = snap.sessions.filter((s) => hosted.has(s.sessionId)).map((s) => ({
    id: s.sessionId, address: s.address, tags: s.tags, title: s.title ?? s.project, folder: s.cwd, state: s.status, last_activity: s.lastActivity,
  }));
  const key = JSON.stringify(sessions.map((s) => [s.id, s.address, s.title, s.state, s.tags]));
  if (key === rosterKey) return;
  rosterKey = key;
  try { writeRoster(fleetDir(), sessions); } catch (e) { console.warn(`roster: ${e}`); }
}

/**
 * The Start-menu shortcut "Intern Wrangler": runs this repo's Electron on the repo (launch.js rebuilds if sources changed), with the
 * app's icon and AppUserModelID (so a pinned taskbar button and the running window group together). Written by
 * `npm run install-shortcut`, and repaired on start when it exists but points elsewhere (e.g. the repo moved).
 */
const APP_ID = 'agent-ide';

/** A subagent of this session wrote its transcript in the last 90 s (subagents run while the main turn has ended). */
function subagentsActive(transcript: string): boolean {
  const dir = path.join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  try {
    return fs.readdirSync(dir).some((n) => n.endsWith('.jsonl') && Date.now() - fs.statSync(path.join(dir, n)).mtimeMs < 90_000);
  } catch { return false; }
}
const SHORTCUT = () => path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Intern Wrangler.lnk');

/**
 * Electron writes Start Menu/Programs/Electron.lnk (target bare electron.exe, no arguments, carrying the app's AppUserModelID) the
 * first time a toast is shown (checked 2026-12-02 with a probe app). Sharing the id with "Intern Wrangler.lnk", it made Start list the app
 * as "Electron" and taskbar pins start bare Electron. The app shows no toasts now (his rule); this removes such a link if one appears,
 * but only one that is exactly that: our electron.exe, no arguments, our id.
 */
function removeStrayElectronLink(): void {
  if (process.platform !== 'win32') return;
  const link = path.join(path.dirname(SHORTCUT()), 'Electron.lnk');
  try {
    if (!fs.existsSync(link)) return;
    const l = shell.readShortcutLink(link);
    if (path.resolve(l.target) === path.resolve(process.execPath) && !l.args && l.appUserModelId === APP_ID) {
      fs.unlinkSync(link);
      console.log(`[shortcut] removed stray ${link}`);
    }
  } catch (e) { console.warn(`[shortcut] ${e}`); }
}
function writeShortcut(force: boolean): string | null {
  if (process.platform !== 'win32') return null;
  const link = SHORTCUT();
  // Renamed from "Agent IDE" (2026-12-04): carry an existing old shortcut over, so the start-up repair keeps it.
  const oldLink = path.join(path.dirname(link), 'Agent IDE.lnk');
  try { if (fs.existsSync(oldLink) && !fs.existsSync(link)) fs.renameSync(oldLink, link); } catch (e) { console.warn(`[shortcut] ${e}`); }
  const want = {
    target: process.execPath, args: `"${ROOT}"`, cwd: ROOT, appUserModelId: APP_ID, icon: path.join(ROOT, 'assets', 'icon.ico'), iconIndex: 0,
    description: 'Intern Wrangler: many Claude Code sessions at once',
  };
  try {
    const have = fs.existsSync(link) ? shell.readShortcutLink(link) : null;
    if (!have && !force) return null;
    if (have && have.target === want.target && have.args === want.args && have.appUserModelId === APP_ID && have.icon === want.icon && have.description === want.description) return link;
    const ok = shell.writeShortcutLink(link, have ? 'replace' : 'create', want);
    console.log(`[shortcut] ${ok ? 'written' : 'could not be written'}: ${link}`);
    return ok ? link : null;
  } catch (e) {
    console.warn(`[shortcut] ${e}`);
    return null;
  }
}

// macOS: Electron loses track of a window dragged by the native title bar onto another display, so a later zoom fills the
// first display. With a hidden title bar Electron does the drag itself; the app's top bar becomes the drag strip.
const MAC_TITLEBAR_CSS = `
  #app > .top { -webkit-app-region: drag; padding-left: 86px; }
  .top button, .top input, .top select, .top a, .top .summary > * { -webkit-app-region: no-drag; }`;

function createWindow(): void {
  const mac = process.platform === 'darwin';
  win = new BrowserWindow({
    ...(mac ? { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 16, y: 18 } } : {}),
    width: 1600, height: 960, backgroundColor: '#141517', title: 'Intern Wrangler', show: !flag('hidden'), icon: path.join(ROOT, 'assets', 'icon.ico'),
    // --hidden: test runs paint off screen (capturePage still works) instead of popping a window over his work.
    paintWhenInitiallyHidden: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: !flag('hidden') },
  });
  win.setMenuBarVisibility(false);
  if (mac) win.webContents.on('dom-ready', () => { void win?.webContents.insertCSS(MAC_TITLEBAR_CSS); });
  // Pinning the running window: without these Windows pins bare electron.exe (no repo argument), which opens Electron's default app.
  if (process.platform === 'win32') {
    win.setAppDetails({
      appId: APP_ID, appIconPath: path.join(ROOT, 'assets', 'icon.ico'), appIconIndex: 0,
      relaunchCommand: `"${process.execPath}" "${ROOT}"`, relaunchDisplayName: 'Intern Wrangler',
    });
  }
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'), { query: { renderer: termRenderer } });
  // No link may open an Electron window or move the app's page: http(s) goes to his browser, anything else is refused.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith('file:')) return; // reloads of the app's own page
    e.preventDefault();
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
  });
  win.on('closed', () => { win = null; });
  win.on('focus', () => setAttention(false));
  // Reload the window (renderer-only changes) without touching any session: F5 or Ctrl+Shift+R. Not Ctrl+R: in a terminal
  // that is Claude Code's history search.
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F5' || (input.control && input.shift && input.key.toLowerCase() === 'r')) { e.preventDefault(); win?.webContents.reload(); }
  });
}

/**
 * Something new waits on him: flash the taskbar button (dock badge on macOS) until he looks at the window. No Windows toasts: his rule
 * (2026-12-02, "I don't care about windows notifications. I hate them"); the app signals with the flash and its own UI only.
 */
function signalNewTickets(snap: Snapshot, initial: boolean): void {
  let fresh = false;
  for (const t of snap.tickets) {
    if (notified.has(t.key)) continue;
    notified.add(t.key);
    if (initial) continue; // not what was already waiting at start-up
    fresh = true;
    console.log(`[signal] ${t.sessionId.slice(0, 8)}: ${t.title.slice(0, 80)}`);
  }
  if (fresh && win && !win.isFocused()) setAttention(true);
}

/** macOS: a Slack-style dock badge, since flashFrame bounces the dock icon there. Elsewhere: the taskbar flash. */
function setAttention(on: boolean): void {
  if (process.platform === 'darwin') app.dock?.setBadge(on ? '•' : '');
  else win?.flashFrame(on);
}

// Test runs (--dev-control) keep their own profile, so they never share a cache or settings file with his running copy.
if (flag('dev-control')) {
  app.setPath('userData', path.join(SCRATCH, 'userdata-dev'));
  // ...and their own session host, so a test never shows up in (or stops) the host his copy uses.
  process.env.AGENT_IDE_HOST_PIPE ||= process.platform === 'win32' ? '\\\\.\\pipe\\agent-ide-host-dev' : path.join(os.tmpdir(), 'agent-ide-host-dev.sock');
  process.env.AGENT_IDE_HOST_HOME ||= path.join(SCRATCH, 'host-dev');
  // Its sessions (and postman runs) carry this into their hooks, so his app hides them.
  process.env.AGENT_IDE_TEST = '1';
}

app.whenReady().then(async () => {
  app.setAppUserModelId(APP_ID); // same id as the Start-menu shortcut, so its pinned button and this window group together
  if (flag('install-shortcut')) {
    const link = writeShortcut(true);
    console.log(link ? `Start-menu shortcut: ${link}` : 'The Start-menu shortcut could not be written.');
    app.exit(link ? 0 : 1);
    return;
  }
  writeShortcut(false);
  removeStrayElectronLink();
  const ptys = new PtyHost({
    root: ROOT,
    log: (l) => console.log(l),
    defaultCwd: DEFAULT_CWD,
    // Hosted sessions get the fleet hooks through --settings (per process; nothing global is touched).
    hookSettings: flag('no-hooks') ? null : writeHookSettings(),
    send: (channel, ...args) => {
      if (channel === 'host:restarted') offerTabs(args[0] as OpenTab[]);
      win?.webContents.send(channel, ...args);
    },
    sessionArgs: flag('no-fleet') ? undefined : sessionArgs,
    onTabsChanged: rememberTabs,
    currentSession: (id) => currentSession(lastSnapshot?.successors ?? readSuccessors(fleetDir()), id),
    onExit: (tab) => releaseEnded(tab.sessionId, lastSnapshot?.sessions.find((s) => s.sessionId === tab.sessionId)?.title ?? tab.sessionId.slice(0, 8)),
  });
  const lastTime = previousTabs(); // read before any tab of this run overwrites it
  // Sessions live in the session host. If it is running, its sessions simply carry on; if not (first start, crash, reboot),
  // it is started and the tabs that were open can be resumed.
  try { await ptys.start(); } catch (e) { console.error(`[host] ${e}`); dialog.showErrorBox('Intern Wrangler', `The session host could not start: ${e}`); }
  // What was open and is not in the host any more (a running host keeps its tabs, exited ones too).
  const inHost = new Set(ptys.list().map((t) => t.sessionId));
  openTabs = ptys.list().filter((t) => t.alive);
  offerTabs(lastTime.filter((t) => !inHost.has(currentSession(readSuccessors(fleetDir()), t.sessionId))));
  createWindow();

  // Running or not: the claude process of each session (pid from the hooks), checked cheaply; start times now and then.
  const liveIds = () => ptys.list().filter((t) => t.alive).map((t) => t.sessionId);
  const pids = new PidChecker(120_000, () => watcher.rescan());
  const watcher = new FleetWatcher({ ...defaultWatcherOptions(), orderFile: flag('dev-control') ? 'order-dev.json' : 'order.json',
    showTestSessions: !!flag('dev-control'), testFolders: [path.join(ROOT, 'scratch')], stalledAfterMs: Number(flagValue('stalled-min') ?? 10) * 60_000, pidAlive: pids.alive, claudeProcesses: pids.claudeProcesses,
    isAppSession: (id) => appSessions().has(id) || liveIds().includes(id), hosted: liveIds });
  // The optional sprint push to his phone page (src/main/sprintMirror.ts); never from a test run.
  const mirror = new SprintMirror({ fleetDir: watcher.opts.fleetDir, sprintFile: path.join(watcher.opts.fleetDir, 'sprint.md'), userData: app.getPath('userData'),
    workDir: postmanDir(app.getPath('userData')), node: findOnPath('node'), script: path.join(ROOT, 'out', 'tools', 'sprint-push.js'),
    log: (l) => (l.includes('failed') ? logToUi(l) : console.log(l)), onChange: (v) => win?.webContents.send('sprint:mirror', v), disabled: !!flag('dev-control') });
  ipcMain.handle('sprint:mirror', () => mirror.view());
  watcher.on('snapshot', (snap: Snapshot, initial: boolean) => {
    const week = snap.limits.find((l) => l.key === 'seven_day');
    mirror.update(snap.sprint.mtime, week ? Math.max(0, 100 - week.pct) : null);
    const cleared = JSON.stringify(lastSnapshot?.successors ?? {}) !== JSON.stringify(snap.successors);
    lastSnapshot = snap;
    if (cleared) rememberTabs(ptys.list().filter((t) => t.alive)); // after a /clear, a restart resumes the new session
    updateRoster(snap, new Set(liveIds()));
    // Sessions seen to end (SessionEnd hook) that still hold or wait for a resource.
    const involved = new Set([...snap.resources.flatMap((r) => [r.holderId, ...r.queue.map((q) => q.id)]), ...snap.awake.holders.map((x) => x.session_id)]);
    for (const s of snap.sessions) {
      if (s.status === 'ended' && (involved.has(s.sessionId) || s.waitsOn)) releaseEnded(s.sessionId, s.title ?? s.project);
    }
    signalNewTickets(snap, initial);
    if (snap.reports.slice(0, 3).some((r) => r.compile.state !== 'done' && r.compile.state !== 'failed')) checkRounds(fleetDir(), app.getPath('userData'), logToUi);
    win?.webContents.send('fleet:snapshot', snap);
  });
  watcher.on('warn', (m) => console.warn(m));
  watcher.start();
  pids.start();

  const cpuFile = flagValue('cpu-log');
  const cpu = cpuFile ? new CpuLog(path.resolve(cpuFile)) : null;
  cpu?.start();

  ipcMain.handle('fleet:get', () => lastSnapshot);
  ipcMain.handle('pty:spawn', (_e, opts: { cwd?: string; resume?: string; cols?: number; rows?: number; extraArgs?: string[] }) => ptys.spawn(opts));
  ipcMain.handle('pty:list', () => ptys.list());
  ipcMain.handle('pty:replay', (_e, id: string) => ptys.replay(id));
  ipcMain.handle('host:info', () => ({ running: ptys.runningVersion, wanted: ptys.wantedVersion, pid: ptys.hostPid }));
  ipcMain.on('pty:write', (_e, id: string, data: string) => ptys.write(id, data));
  ipcMain.handle('pty:send', (_e, id: string, text: string) => ptys.send(id, text));
  ipcMain.on('pty:resize', (_e, id: string, cols: number, rows: number) => ptys.resize(id, cols, rows));
  ipcMain.on('pty:kill', (_e, id: string) => ptys.kill(id));
  ipcMain.on('log', (_e, msg: string) => console.log(msg));
  ipcMain.handle('dialog:folder', async (_e, start?: string) => {
    if (!win) return null;
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'], defaultPath: start && fs.existsSync(start) ? start : DEFAULT_CWD });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('tabs:previous', () => offeredTabs);
  ipcMain.on('tabs:answered', () => offerTabs([]));
  // The user closes a ticket himself (the fallback when the agent did not): an agent's ticket file, or a derived one.
  ipcMain.handle('ticket:close', (_e, t: { sessionId: string; key: string; title: string; ticketId?: string }) => {
    if (t.ticketId) closeTickets(fleetDir(), t.sessionId, 'user', t.ticketId);
    else closeDerived(fleetDir(), t.sessionId, t.key, t.title);
    return true;
  });
  // His name for a session ('' clears it, back to Claude Code's title). The renderer brings Claude Code in step (/rename) when the
  // session is hosted and idle, then reports it with session:nameSynced.
  ipcMain.handle('session:rename', (_e, sessionId: string, name: string) => {
    setName(watcher.opts.fleetDir, sessionId, name, watcher.get(sessionId)?.customTitle ?? null);
    watcher.rescan();
    return true;
  });
  // Auto-name: a Haiku suggestion from the session's transcript (the session is not touched).
  ipcMain.handle('session:suggestName', async (_e, sessionId: string) => {
    const st = watcher.get(sessionId);
    const view = lastSnapshot?.sessions.find((s) => s.sessionId === sessionId);
    if (!st || !view) return { ok: false, name: '', detail: 'no transcript yet: send it a first message' };
    return suggestName(app.getPath('userData'), {
      folder: autoNameFolder(st.cwd), title: st.aiTitle ?? st.customTitle, first: firstPrompt(view.file), latest: st.lastPrompt, reply: st.lastAssistantText,
    });
  });
  // Images pasted into the question box: saved as files for the session to read by path.
  ipcMain.handle('pasted:save', (_e, sessionId: string, images: { type: string; data: Uint8Array }[]) => {
    try {
      const day = new Date().toISOString().slice(0, 10);
      const dir = path.join(fleetDir(), 'pasted', day);
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(11, 23);
      const paths = images.map((im, i) => {
        const ext = /png/.test(im.type) ? 'png' : /jpe?g/.test(im.type) ? 'jpg' : /gif/.test(im.type) ? 'gif' : /webp/.test(im.type) ? 'webp' : 'png';
        const file = path.join(dir, `${sessionId.slice(0, 8)}-${stamp}-${i + 1}.${ext}`);
        fs.writeFileSync(file, Buffer.from(im.data));
        return file;
      });
      return { paths, error: '' };
    } catch (e) { return { paths: [], error: (e as Error).message }; }
  });
  // Stutter marker: Ctrl+Alt+M anywhere while the app runs (test runs leave the global key to his copy), or the header button.
  // Test runs write to scratch/cpu-log, never into his real log.
  const doMark = () => { const r = markStutter(flag('dev-control') ? path.join(SCRATCH, 'cpu-log') : undefined); win?.webContents.send('stutter:marked', r); return r; };
  ipcMain.handle('stutter:mark', () => doMark());
  if (!flag('dev-control') && !globalShortcut.register('CommandOrControl+Alt+M', doMark)) console.warn('[mark] Ctrl+Alt+M is taken by another program');
  ipcMain.handle('msg:ignore', (_e, key: string, on: boolean) => { setIgnored(watcher.opts.fleetDir, key, on); watcher.rescan(); return true; });
  // The new-session form's "Frequently used" folders (30 days of transcripts; test and helper folders left out).
  ipcMain.handle('folders:frequent', () => frequentFolders({ exclude: [path.join(ROOT, 'scratch'), path.join(app.getPath('userData'), 'agent-ide-postman')] }));
  ipcMain.handle('order:set', (_e, order: string[]) => { writeOrder(watcher.opts.fleetDir, order, watcher.opts.orderFile); return true; });
  ipcMain.handle('session:tags', (_e, sessionId: string, tags: string[]) => { const t = setTags(watcher.opts.fleetDir, sessionId, tags); watcher.rescan(); return t; });
  ipcMain.handle('session:nameSynced', (_e, sessionId: string, name: string) => { markNameSynced(watcher.opts.fleetDir, sessionId, name); return true; });
  // Clickable paths and URLs (src/renderer/termLinks.ts): resolve a batch of candidates against the session's folder (null = no such
  // file or folder), open one with its default program / Explorer, open an http(s) URL in his browser.
  ipcMain.handle('path:resolve', (_e, cwd: string | null, targets: string[]) => targets.map((t) => {
    try {
      let p = fromGitBash(t);
      if (/^~[\\/]/.test(p)) p = path.join(os.homedir(), p.slice(2));
      if (!path.isAbsolute(p) || (process.platform === 'win32' && /^[\\/][^\\/]/.test(p))) { if (!cwd || /^[\\/]/.test(p)) return null; p = path.resolve(cwd, p); }
      const st = fs.statSync(p);
      return { abs: path.normalize(p), dir: st.isDirectory() };
    } catch { return null; }
  }));
  ipcMain.handle('path:open', async (_e, abs: string) => {
    if (!fs.existsSync(abs)) return 'not found';
    return shell.openPath(abs); // '' when it opened
  });
  // The markdown viewer: read a file, and watch the one on screen (polling: editors often replace the file, which loses fs.watch).
  ipcMain.handle('md:read', async (_e, abs: string) => {
    try {
      const st = fs.statSync(abs);
      if (st.size > 8 * 1024 * 1024) return { ok: false, text: '', error: 'larger than 8 MB' };
      return { ok: true, text: fs.readFileSync(abs, 'utf8'), error: '' };
    } catch (e) { return { ok: false, text: '', error: (e as Error).message }; }
  });
  let mdWatched: string | null = null;
  const mdListener = () => { if (mdWatched) win?.webContents.send('md:changed', mdWatched); };
  ipcMain.on('md:watch', (_e, abs: string | null) => {
    if (abs === mdWatched) return;
    if (mdWatched) fs.unwatchFile(mdWatched, mdListener);
    mdWatched = abs;
    if (abs) fs.watchFile(abs, { interval: 600 }, mdListener);
  });
  ipcMain.handle('path:showInFolder', (_e, abs: string) => { if (!fs.existsSync(abs)) return false; shell.showItemInFolder(abs); return true; });
  ipcMain.handle('url:open', async (_e, url: string) => {
    if (!/^https?:\/\//i.test(url)) return false;
    await shell.openExternal(url);
    return true;
  });
  // A message from him to a session (Forward / Tell the sender in the Messages tab), delivered by the postman.
  // Status reports (src/main/statusReport.ts); the deadline is checked twice a minute even when nothing else changes.
  ipcMain.handle('report:start', (_e, tag: string | null) => {
    if (!lastSnapshot) return null;
    const hosted = new Set(liveIds());
    const r = startRound({ fleetDir: fleetDir(), userData: app.getPath('userData'), snap: lastSnapshot, hosted, log: logToUi }, tag);
    watcher.rescan();
    return r;
  });
  ipcMain.handle('report:compile', (_e, roundId: string) => compileRound(fleetDir(), app.getPath('userData'), roundId, logToUi));
  setInterval(() => checkRounds(fleetDir(), app.getPath('userData'), logToUi), 30_000);
  ipcMain.handle('msg:post', (_e, to: string, text: string) => post(app.getPath('userData'), to, text));
  // Free a resource whose holder is stuck: it goes to the next in line.
  // Keep awake (src/fleet/awake.ts): his Remove on one holder, or "Restore sleep now" for all.
  ipcMain.handle('awake:release', (_e, session: string | null) => {
    try { return releaseAwake(fleetDir(), session); } catch (e) { logToUi(`Could not restore the sleep settings: ${e}`); return null; }
  });
  ipcMain.handle('resource:free', (_e, resource: string) => {
    const l = readLock(fleetDir(), resource);
    return unlock(fleetDir(), resource, l?.holder ?? '', true);
  });
  // The builder limit (src/fleet/builders.ts): his changes from the Resources tab.
  ipcMain.handle('builders:set', (_e, o: { limit?: number; review_limit?: number | null; session_limit?: number | null }) => { setLimits(fleetDir(), o); return true; });
  ipcMain.handle('builders:cancel', (_e, job: string) => !!cancelBuild(fleetDir(), job));
  ipcMain.handle('builders:bump', (_e, job: string) => bumpBuild(fleetDir(), job, 'bumped by the user'));
  // Reviewed builds leave the backlog and waiting jobs start even when no session is polling.
  setInterval(() => { try { tickBuilders(fleetDir()); } catch { /* next time */ } }, 5_000);
  // The session API (BETA): spawn / prompt / end requests from sessions' fleet servers (src/main/sessionApi.ts). Not in test runs'
  // fleet unless they set AGENT_IDE_FLEET_DIR (fleetDir() follows it).
  const apiDeps = {
    dir: fleetDir(),
    spawn: (o: { cwd: string; extraArgs: string[] }) => ptys.spawn(o),
    send: (id: string, text: string) => ptys.send(id, text),
    kill: (id: string) => ptys.kill(id),
    tabs: () => ptys.list(),
    sessions: () => (lastSnapshot?.sessions ?? []).map((s) => ({ sessionId: s.sessionId, title: s.title ?? s.project, status: s.status })),
    log: logToUi,
  };
  setInterval(() => { void processRequests(apiDeps); }, 1_000);
  // The playtest relay (src/main/fbRelay.ts): his in-game /fb notes go to the session tagged mc_listener. Never from a test run (it
  // shares his fleet folder and would send his notes twice).
  if (!flag('dev-control')) {
    const relay = new FbRelay({
      fleetDir: fleetDir(),
      sessions: () => {
        const hosted = new Set(liveIds());
        return (lastSnapshot?.sessions ?? []).map((s) => ({ sessionId: s.sessionId, address: s.address, title: s.title ?? s.project, status: s.status,
          running: hosted.has(s.sessionId), tags: s.tags, lastActivity: s.lastActivity }));
      },
      api: modApi(),
      post: (to, text) => post(app.getPath('userData'), to, text),
      log: logToUi,
    });
    setInterval(() => { void relay.tick(); }, 5_000);
  }
  pruneTickets(fleetDir(), 7 * 24 * 3600_000);
  ipcMain.handle('app:defaults', () => ({ cwd: DEFAULT_CWD, renderer: termRenderer }));

  const port = flagValue('dev-control');
  if (port && win) startDevControl(Number(port), { win, ptys, cpu, shotsDir: path.join(SCRATCH, 'shots') });

  // Updating the session host ends its sessions, so it waits until every hosted session is idle: not mid-turn, no background
  // shells or agents, no subagent unfinished (his condition 2026-12-09, "so long as this includes sub agents too"). Never forced: he ruled the force button out (2026-12-09, "never do that button. ever."),
  // after it ended every session, busy ones included.
  const hostUpdate = { applying: false };
  setInterval(async () => {
    if (!ptys.runningVersion || ptys.runningVersion === ptys.wantedVersion || hostUpdate.applying) { win?.webContents.send('host:update', null); return; }
    const live = ptys.list().filter((t) => t.alive);
    const busy = live.filter((t) => {
      const s = lastSnapshot?.sessions.find((x) => x.sessionId === t.sessionId);
      return !s || s.midTurn || s.backgroundTasks > 0 || subagentsActive(s.file) || unfinishedSubagents(s.file) > 0;
    }).map((t) => lastSnapshot?.sessions.find((x) => x.sessionId === t.sessionId)?.title ?? t.sessionId.slice(0, 8));
    win?.webContents.send('host:update', { waitingFor: busy, live: live.length });
    if (busy.length) return;
    hostUpdate.applying = true;
    logToUi('Session host updated: all sessions were idle; resuming them.');
    try {
      const resumed = await ptys.updateHost();
      for (const r of resumed) await ptys.spawn({ resume: r.sessionId, cwd: r.cwd });
    } catch (e) { logToUi(`Session host update failed: ${e}`); }
    hostUpdate.applying = false;
  }, 5000);

  // The app closing leaves the sessions running in the host.
  app.on('before-quit', () => { cpu?.stop(); watcher.stop(); });
  app.on('will-quit', () => globalShortcut.unregisterAll());
  app.on('window-all-closed', () => app.quit());
});
