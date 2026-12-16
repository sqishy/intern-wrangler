// Renderer: Status column, terminal tabs (xterm.js + WebGL), question pane, Waiting on you.
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import { MdViewer, fixImages, markdownLinkClick, renderMarkdown, type ViewerApi } from './mdViewer';
import { linkifyText, linksForRow, readingsForRow, registerTerminalLinks, type LinkApi } from './termLinks';
import { TERMINAL_OPTIONS, TERMINAL_THEME, loadTerminalFont } from './termTheme';
import type { Snapshot, SessionView } from '../core/fleetWatcher';
import type { FeedItem } from '../core/messages';
import type { RepoTodo } from '../core/repoTodos';
import type { SprintItem, SprintState } from '../core/sprint';
import type { MirrorView } from '../main/sprintMirror';
import type { RoundFile } from '../fleet/store';
import type { Ticket } from '../core/transcript';
import { formatContext, formatReset, type ContextUse, type Level } from '../core/usage';
import { isRunning } from '../core/transcript';
import { currentSession } from '../core/clears';
import { shortName } from '../core/shortName';
import { insertImgTags, removeImgTag } from './imgTags';
import { inputBoxEmpty, keysForItem, parseMenu } from '../core/promptMenu';

interface HostedTab { id: string; sessionId: string; cwd: string; pid: number; alive: boolean; exitCode: number | null; cols: number; rows: number; started?: number }
interface IdeApi extends LinkApi, ViewerApi {
  defaults(): Promise<{ cwd: string; renderer: string }>;
  pickFolder(start?: string): Promise<string | null>;
  fleet(): Promise<Snapshot | null>;
  onSnapshot(cb: (s: Snapshot) => void): () => void;
  onOpenTicket(cb: (sessionId: string) => void): () => void;
  onLog(cb: (line: string) => void): () => void;
  hostTabs(): Promise<HostedTab[]>;
  replay(id: string): Promise<string>;
  onHostTabs(cb: (tabs: HostedTab[]) => void): () => void;
  onHostRestarted(cb: (lost: { sessionId: string; cwd: string }[]) => void): () => void;
  onHostUpdate(cb: (u: { waitingFor: string[]; live: number } | null) => void): () => void;
  spawn(o: { cwd?: string; resume?: string; cols?: number; rows?: number; extraArgs?: string[] }): Promise<HostedTab>;
  write(id: string, data: string): void;
  send(id: string, text: string): Promise<boolean>;
  resize(id: string, cols: number, rows: number): void;
  kill(id: string): void;
  onData(cb: (id: string, data: string) => void): () => void;
  onExit(cb: (id: string, code: number) => void): () => void;
  log(msg: string): void;
  previousTabs(): Promise<{ sessionId: string; cwd: string }[]>;
  closeTicket(t: { sessionId: string; key: string; title: string; ticketId?: string }): Promise<boolean>;
  freeResource(resource: string): Promise<{ released: boolean; next: string | null }>;
  releaseAwake(session: string | null): Promise<{ released: boolean; restored: unknown; left: number } | null>;
  setBuilders(o: { limit?: number; review_limit?: number | null; session_limit?: number | null }): Promise<boolean>;
  cancelBuild(job: string): Promise<boolean>;
  bumpBuild(job: string): Promise<boolean>;
  rename(sessionId: string, name: string): Promise<boolean>;
  nameSynced(sessionId: string, name: string): Promise<boolean>;
  postMessage(to: string, text: string): Promise<{ ok: boolean; detail: string }>;
  startReport(tag: string | null): Promise<RoundFile | null>;
  compileReport(roundId: string): Promise<boolean>;
  setTags(sessionId: string, tags: string[]): Promise<string[]>;
  setOrder(order: string[]): Promise<boolean>;
  frequentFolders(): Promise<{ cwd: string; days: number; last: number }[]>;
  ignoreMessage(key: string, on: boolean): Promise<boolean>;
  markStutter(): Promise<{ ok: boolean; at: number; file: string; error: string }>;
  sprintMirror(): Promise<MirrorView>;
  onSprintMirror(cb: (v: MirrorView) => void): () => void;
  onStutterMarked(cb: (r: { ok: boolean; at: number; file: string; error: string }) => void): () => void;
  suggestName(sessionId: string): Promise<{ ok: boolean; name: string; detail: string }>;
  savePasted(sessionId: string, images: { type: string; data: Uint8Array }[]): Promise<{ paths: string[]; error: string }>;
}
declare global { interface Window { ide: IdeApi; __dev: unknown } }
const ide = window.ide;
// The markdown viewer (one tab, not a session) and the link API that sends .md clicks to it.
let viewer: MdViewer | null = null;
function openMarkdown(abs: string): void {
  if (!viewer) {
    viewer = new MdViewer(ide, (m) => logSent(m));
    viewer.onChange = () => render();
    document.querySelector('.terminal')!.append(viewer.el);
  }
  viewer.open(abs);
  select({ kind: 'viewer' });
}
const links: LinkApi = {
  resolvePaths: (cwd, t) => ide.resolvePaths(cwd, t), openPath: (a) => ide.openPath(a), openUrl: (u) => ide.openUrl(u), openMarkdown,
};

const STATES: Record<string, { label: string; color: string }> = {
  you: { label: 'Waiting on you', color: '#f5a04a' },
  working: { label: 'Working', color: '#4ec98a' },
  stalled: { label: 'Stalled', color: '#ef6b5f' },
  finished: { label: 'Finished', color: '#a3a8b0' },
  ended: { label: 'Ended', color: '#5f646c' },
  starting: { label: 'Starting', color: '#8ab4f8' },
  // Teal, clearly darker than the blue of Subagents working (his ask, 2026-12-02).
  other: { label: 'Waiting on something else', color: '#2a9d8f' },
  subagents: { label: 'Subagents working', color: '#6aa8f0' },
  blocked: { label: 'Blocked', color: '#e06c9f' },
  exited: { label: 'Exited', color: '#5f646c' },
};
const SUMMARY_ORDER = ['you', 'working', 'subagents', 'other', 'blocked', 'stalled', 'finished'];
const KIND_LABEL: Record<string, string> = { decision: 'Decision', permission: 'Permission', review: 'Review' };

// ---------- state ----------
// sessionId: the session running in the tab now; spawnId: the one it was started with (they differ after /clear, core/clears.ts).
interface Tab { id: string; sessionId: string; spawnId: string; cwd: string; started: number; alive: boolean; term: Terminal; fit: FitAddon; pane: HTMLDivElement; renderer: 'webgl' | 'dom'; gl: WebglAddon | null; glFailed: boolean }
const tabs = new Map<string, Tab>();
let snap: Snapshot = { at: Date.now(), awake: { holders: [], saved: null, saved_at: null }, builders: { limit: 0, review_limit: null, session_limit: null, seq: 0, last_grant: {}, jobs: [], line: [] }, sessions: [], tickets: [], limits: [], chains: [], resources: [], names: [], messages: [], order: null, repos: [], sprint: { file: '', sprint: null, mtime: 0 }, reports: [], successors: {} };
let selected: { kind: 'tab'; id: string } | { kind: 'external'; sessionId: string } | { kind: 'viewer' } | null = null;
let openTicket: string | null = null; // key of the ticket shown in the question pane (one session can have several)
/** The key of a session's oldest open ticket, for places that open "that session's question". */
const ticketKeyOf = (sid: string): string | null => visibleTickets().find((t) => t.sessionId === sid)?.key ?? null;
let defaults = { cwd: '', renderer: 'webgl' };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
function h(tag: string, attrs: Record<string, string> = {}, ...kids: (Node | string | null)[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const k of kids) if (k != null) el.append(k);
  return el;
}
function dot(color: string): HTMLElement { const d = h('span', { class: 'dot', 'aria-hidden': 'true' }); d.style.background = color; return d; }

function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return 'now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const hrs = Math.floor(m / 60);
  return hrs < 24 ? `${hrs}h ${m % 60}m` : `${Math.floor(hrs / 24)}d`;
}
const tabBySession = (sid: string) => [...tabs.values()].find((t) => t.sessionId === sid);
function displayName(s: SessionView): string { return s.title ?? s.project; }
const LEVEL_COLOR: Record<Level, string> = { normal: '#d4d7dc', yellow: '#e8d44d', amber: '#f5a04a', red: '#ef6b5f' };
function kOrM(n: number): string { return n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : `${Math.round(n / 1000)}k`; }
/** "context 22% used (220k of 1M)" / "context 57k tokens (window unknown)" */
function contextTip(c: ContextUse | null | undefined): string {
  if (!c) return 'context: no figure yet';
  const src = c.source === 'statusline' ? 'from the status line' : 'from the transcript';
  return c.pct != null && c.window ? `context ${Math.round(c.pct)}% used (${kOrM(c.tokens)} of ${kOrM(c.window)}, ${src})`
    : `context ${kOrM(c.tokens)} tokens (window unknown, ${src})`;
}

// ---------- terminals ----------
/** The size a new terminal should start at: that of the terminal on screen, so the pty and xterm agree from the first byte
 * even when the new tab is opened in the background. */
function termSize(): { cols: number; rows: number } {
  const vis = [...tabs.values()].find((t) => !t.pane.hidden);
  return vis ? { cols: vis.term.cols, rows: vis.term.rows } : { cols: 120, rows: 36 };
}

/** WebGL on for the tab on screen, off (disposed, freeing its context) for hidden ones. */
function setGl(t: Tab, on: boolean): void {
  if (defaults.renderer !== 'webgl' || t.glFailed) on = false;
  if (on && !t.gl) {
    try {
      const gl = new WebglAddon();
      gl.onContextLoss(() => { gl.dispose(); if (t.gl === gl) { t.gl = null; t.renderer = 'dom'; } ide.log(`[term] ${t.id}: WebGL context lost, DOM renderer until shown again`); });
      t.term.loadAddon(gl);
      t.gl = gl;
      t.renderer = 'webgl';
    } catch (e) {
      t.glFailed = true;
      ide.log(`[term] ${t.id}: WebGL failed (${e}); DOM renderer`);
    }
    ide.log(`[term] ${t.id}: renderer active: ${t.renderer}`);
  } else if (!on && t.gl) {
    t.gl.dispose();
    t.gl = null;
    t.renderer = 'dom';
  }
}

function createTerminal(tab: HostedTab, size: { cols: number; rows: number }): Tab {
  const pane = h('div', { class: 'term-pane' }) as HTMLDivElement;
  $('term-host').append(pane);
  const term = new Terminal({
    cols: size.cols, rows: size.rows,
    ...TERMINAL_OPTIONS, cursorBlink: false, scrollback: 5000, allowProposedApi: true,
    // OSC 8 hyperlinks (Claude Code prints its links this way). xterm's default handler asks confirm() and calls window.open(),
    // which Electron turns into a window of its own (claude.ai hung there on Cloudflare's check): open them in his browser.
    linkHandler: { activate: (_e, uri) => { void ide.openUrl(uri).then((ok) => { if (!ok) logSent(`Not opened (not http/https): ${uri}`); }); } },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(pane);
  registerTerminalLinks(term, links, () => tab.cwd, logSent);
  // The WebGL renderer is attached only while the tab is on screen (setGl): Chromium allows about 16 live WebGL contexts
  // per page, so one per tab would run out with many tabs. Hidden tabs keep their buffer and render with the DOM renderer.
  const renderer: 'webgl' | 'dom' = 'dom';
  const t: Tab = { id: tab.id, sessionId: currentSession(snap.successors, tab.sessionId), spawnId: tab.sessionId, cwd: tab.cwd, started: tab.started ?? Date.now(), alive: true, term, fit, pane, renderer, gl: null, glFailed: false };

  // Keys: Ctrl+C copies when text is selected (otherwise it goes through as an interrupt),
  // Ctrl+V pastes (the browser fires paste), Shift+Enter is a newline in Claude's input (Esc+Enter).
  term.attachCustomKeyEventHandler((ev) => {
    if (ev.type !== 'keydown') return true;
    if (ev.ctrlKey && !ev.shiftKey && ev.key === 'c' && term.hasSelection()) {
      navigator.clipboard.writeText(term.getSelection()).catch(() => {});
      term.clearSelection();
      return false;
    }
    if (ev.ctrlKey && ev.key === 'v') return false; // let the paste event do it (no ^V sent)
    if (ev.shiftKey && ev.key === 'Enter') { ide.write(t.id, '\x1b\r'); return false; }
    return true;
  });
  term.onData((d) => ide.write(t.id, d));
  term.onResize(({ cols, rows }) => ide.resize(t.id, cols, rows));
  let raf = 0;
  new ResizeObserver(() => {
    if (raf || pane.hidden) return;
    raf = requestAnimationFrame(() => { raf = 0; try { fit.fit(); } catch { /* hidden */ } });
  }).observe(pane);
  tabs.set(t.id, t);
  return t;
}

ide.onData((id, data) => { const t = tabs.get(id); if (t) t.term.write(data, () => screenChanged(id)); });
ide.onExit((id, code) => {
  const t = tabs.get(id);
  if (!t) return;
  t.alive = false;
  t.term.write(`\r\n\x1b[90m[claude exited with code ${code}]\x1b[0m\r\n`);
  render();
});

async function newTab(cwd: string | null, extraArgs: string[] = []): Promise<HostedTab> {
  const size = termSize();
  const tab = await ide.spawn({ cwd: cwd || defaults.cwd, ...size, extraArgs });
  defaults.cwd = tab.cwd; // the next new session starts where this one did (his ask, 2026-12-05)
  const t = tabs.get(tab.id) ?? createTerminal(tab, size); // the host's tab list may have announced it first
  select({ kind: 'tab', id: t.id });
  return tab;
}

/**
 * Show a session the host already runs (after the window opened or reloaded, or one the app resumed itself): a terminal at
 * the size the host knows, filled with the host's scrollback, then fitted, which makes Claude Code redraw its screen.
 */
const attaching = new Set<string>();
async function attachTab(tab: HostedTab): Promise<void> {
  if (tabs.has(tab.id) || attaching.has(tab.id) || closedTabs.has(tab.id)) return;
  attaching.add(tab.id);
  try {
    // The same session in a dead tab (its host was updated or restarted, and it was resumed): the new tab replaces it.
    const old = [...tabs.values()].find((x) => x.sessionId === tab.sessionId && !x.alive);
    const wasSelected = old && selected?.kind === 'tab' && selected.id === old.id;
    if (old) { old.term.dispose(); old.pane.remove(); tabs.delete(old.id); }
    const t = createTerminal(tab, { cols: tab.cols || 120, rows: tab.rows || 36 });
    t.alive = tab.alive;
    if (wasSelected) selected = { kind: 'tab', id: t.id };
    const data = await ide.replay(tab.id);
    t.term.write(data);
    if (!tab.alive) t.term.write(`\r\n\x1b[90m[claude exited with code ${tab.exitCode ?? '?'}]\x1b[0m\r\n`);
    if (!selected) select({ kind: 'tab', id: t.id }); else render();
  } finally {
    attaching.delete(tab.id);
  }
}

const closedTabs = new Set<string>(); // closed here: the host may still list them until they have exited
function closeTab(id: string): void {
  const t = tabs.get(id);
  if (!t) return;
  closedTabs.add(id);
  ide.kill(id);
  t.term.dispose();
  t.pane.remove();
  tabs.delete(id);
  if (selected?.kind === 'tab' && selected.id === id) {
    const next = [...tabs.values()][0];
    selected = next ? { kind: 'tab', id: next.id } : null;
  }
  render();
}

/** Show a session in the terminal area: its tab if it is hosted here, else its read-only view. */
function showSession(sessionId: string): void {
  const t = tabBySession(sessionId);
  select(t ? { kind: 'tab', id: t.id } : { kind: 'external', sessionId });
}

function select(s: typeof selected): void {
  selected = s;
  revealSel = true;
  render();
  if (s?.kind === 'tab') {
    const t = tabs.get(s.id);
    if (t) requestAnimationFrame(() => { try { t.fit.fit(); } catch { /* */ } t.term.focus(); });
  }
}

// ---------- render ----------
interface Row { key: string; name: string; status: string; since: number; detail: string; hosted: Tab | null; view: SessionView | null; running: boolean }
let runningIds = new Set<string>(); // sessions shown as running (the waiting list follows the same rule)
let showEnded = localStorage.getItem('showEnded') === '1'; // the checkbox at the bottom of the Status column

function rows(): Row[] {
  const out: Row[] = [];
  const seen = new Set<string>();
  for (const s of snap.sessions) {
    const hosted = tabBySession(s.sessionId) ?? null;
    seen.add(s.sessionId);
    const status = hosted && !hosted.alive ? 'exited' : s.status;
    let detail = '';
    if (status === 'working' || status === 'stalled') detail = s.currentTool ? `Running ${s.currentTool}` : 'Thinking';
    else if (status === 'you') detail = snap.tickets.find((t) => t.sessionId === s.sessionId)?.title ?? '';
    else if ((status === 'other' || status === 'blocked') && s.waitsOn) detail = waitText(s.waitsOn);
    else if (s.interrupted) detail = 'Interrupted by you';
    else detail = (s.lastAssistantText ?? s.lastPrompt ?? '').split('\n').find((l) => l.trim()) ?? '';
    const running = isRunning(s, hosted ? hosted.alive : null);
    out.push({ key: s.sessionId, name: displayName(s), status: running || status === 'exited' ? status : 'ended', since: status === 'you' || status === 'finished' ? s.phaseSince || s.lastActivity : s.lastActivity, detail, hosted, view: s, running });
  }
  for (const t of tabs.values()) {
    if (seen.has(t.sessionId)) continue;
    out.push({ key: t.sessionId, name: snap.names.find((n) => n.sessionId === t.sessionId)?.name ?? shortPath(t.cwd), status: t.alive ? 'starting' : 'exited', since: Date.now(), detail: 'No prompt yet', hosted: t, view: null, running: t.alive });
  }
  return out;
}
function shortPath(p: string): string { return p.split(/[\\/]/).filter(Boolean).pop() ?? p; }

// ---------- tab strip scrolling ----------
// With many tabs the strip overflows (its scrollbar is hidden). The wheel scrolls it sideways while the pointer is over it, a tab
// selected from elsewhere is scrolled into view, and a fade marks an edge with more tabs behind it. The smooth movement is our own
// (requestAnimationFrame): the browser's smooth scrollTo did not move the strip at all in the hidden test window.
let stripTarget: number | null = null; // where the strip is heading; quick wheel steps add up
let stripFrame = 0;
let stripShownSel: string | null = null; // the selected tab last scrolled into view
let revealSel = false; // select() was called: show the selected tab even if it did not change

/** Glide the strip to `left` over ~180 ms (time-based, so a slow frame rate still lands on time); a new call retargets. */
function scrollStripTo(strip: HTMLElement, left: number): void {
  const max = Math.max(0, strip.scrollWidth - strip.clientWidth);
  stripTarget = Math.max(0, Math.min(max, left));
  const from = strip.scrollLeft, to = stripTarget, t0 = performance.now(), dur = 180;
  if (stripFrame) cancelAnimationFrame(stripFrame);
  const stepFrame = (now: number) => {
    const p = Math.min(1, (now - t0) / dur);
    strip.scrollLeft = from + (to - from) * (1 - (1 - p) ** 3); // ease out
    if (p < 1) stripFrame = requestAnimationFrame(stepFrame);
    else { stripFrame = 0; stripTarget = null; }
  };
  stripFrame = requestAnimationFrame(stepFrame);
}

function initTabStrip(): void {
  const strip = $('tab-strip');
  strip.addEventListener('wheel', (e) => {
    if (strip.scrollWidth - strip.clientWidth <= 0) return;
    const raw = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    if (!raw) return;
    e.preventDefault();
    const step = e.deltaMode === 1 ? raw * 40 : e.deltaMode === 2 ? raw * strip.clientWidth : raw;
    scrollStripTo(strip, (stripTarget ?? strip.scrollLeft) + step);
  }, { passive: false });
  strip.addEventListener('scroll', () => updateStripFade(strip), { passive: true });
  new ResizeObserver(() => updateStripFade(strip)).observe(strip);
}

function updateStripFade(strip: HTMLElement): void {
  const max = strip.scrollWidth - strip.clientWidth;
  strip.classList.toggle('more-left', max > 1 && strip.scrollLeft > 1);
  strip.classList.toggle('more-right', max > 1 && strip.scrollLeft < max - 1);
}

function stripAfterRender(strip: HTMLElement): void {
  const sel = selected?.kind === 'tab' ? selected.id : null;
  if (sel !== stripShownSel || revealSel) {
    stripShownSel = sel;
    revealSel = false;
    const t = sel ? tabs.get(sel) : null;
    const el = t ? strip.querySelector<HTMLElement>(`[data-sid="${t.sessionId}"]`) : null;
    if (el) {
      // Keep it clear of the fades too.
      const fade = 32;
      const sr = strip.getBoundingClientRect(), er = el.getBoundingClientRect();
      const left = er.left - sr.left + strip.scrollLeft, right = left + er.width;
      if (left - fade < strip.scrollLeft) scrollStripTo(strip, left - fade);
      else if (right + fade > strip.scrollLeft + strip.clientWidth) scrollStripTo(strip, right + fade - strip.clientWidth);
    }
  }
  updateStripFade(strip);
}

// ---------- his Status order ----------
// The Status column never re-sorts itself: rows keep the order he gives them by drag and drop (or Alt+Up/Down), kept in
// ~/.claude/fleet/order.json; new sessions go on top; ended ones keep their slot. The tab strip follows the same order. (The waiting
// list is a queue and keeps its longest-wait-first order.)
let localOrder: string[] | null = null; // what we last wrote, until the snapshot carries it back
let dragSid: string | null = null;

function currentOrder(): string[] { return localOrder ?? snap.order ?? []; }
function saveOrder(order: string[]): void { localOrder = order; void ide.setOrder(order); }

/** Rows in his order; sessions not in it yet go on top (newest first) and are written into it. */
function applyOrder(list: Row[]): Row[] {
  if (localOrder && snap.order && JSON.stringify(snap.order) === JSON.stringify(localOrder)) localOrder = null;
  let order = currentOrder();
  const known = new Set(order);
  const fresh = list.filter((r) => !known.has(r.key));
  if (fresh.length) {
    // The first time ever (no order yet), keep today's order rather than reversing it.
    const firstTime = !snap.order && !localOrder;
    const add = fresh.sort((a, b) => (b.view?.lastActivity ?? b.since) - (a.view?.lastActivity ?? a.since)).map((r) => r.key);
    order = firstTime ? [...order, ...add] : [...add, ...order];
    saveOrder(order);
  }
  const idx = new Map(order.map((id, i) => [id, i]));
  return [...list].sort((a, b) => (idx.get(a.key) ?? 0) - (idx.get(b.key) ?? 0));
}

/** Put `sid` just before or after `target` in the order. */
function moveInOrder(sid: string, target: string, after: boolean): void {
  if (sid === target) return;
  const order = currentOrder().filter((x) => x !== sid);
  const i = order.indexOf(target);
  if (i < 0) return;
  order.splice(after ? i + 1 : i, 0, sid);
  saveOrder(order);
}

/** Alt+Up / Alt+Down: swap with the neighbour shown above or below it (in its tag section, when grouped). */
function moveByKey(sid: string, dir: -1 | 1): void {
  const el = document.activeElement?.closest<HTMLElement>('#status-list .row');
  const rowsShown = [...document.querySelectorAll<HTMLElement>('#status-list > .row:not(.ended-row), #status-list > .tag-head')];
  const i = el ? rowsShown.indexOf(el) : -1;
  const n = i >= 0 ? rowsShown[i + dir] : undefined;
  if (!n || !n.classList.contains('row')) return; // the edge of the list or of its section
  moveInOrder(sid, n.dataset.sid!, dir === 1);
  render();
  // Keep the focus on the moved row (the same section if it is in several).
  const sect = el ? sectionOf(el) : null;
  const again = [...document.querySelectorAll<HTMLElement>(`#status-list > .row[data-sid="${sid}"]`)].find((r) => sectionOf(r) === sect);
  again?.focus();
}
function sectionOf(row: HTMLElement): string | null {
  for (let p = row.previousElementSibling; p; p = p.previousElementSibling) if (p.classList.contains('tag-head')) return p.textContent;
  return null;
}

function clearDropMarks(): void { for (const x of document.querySelectorAll('.drop-before, .drop-after')) x.classList.remove('drop-before', 'drop-after'); }
/** Drag to reorder: Status rows (vertical) and terminal tabs (horizontal) move the same order (order.json), so both always match. */
function makeDraggable(el: HTMLElement, sid: string, axis: 'x' | 'y' = 'y'): void {
  el.addEventListener('dragstart', (e) => {
    dragSid = sid;
    el.classList.add('dragging');
    e.dataTransfer?.setData('text/plain', sid);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
  });
  el.addEventListener('dragend', () => { dragSid = null; clearDropMarks(); el.classList.remove('dragging'); render(); });
  el.addEventListener('dragover', (e) => {
    if (!dragSid || dragSid === sid) return;
    e.preventDefault();
    const r = el.getBoundingClientRect();
    const after = axis === 'x' ? e.clientX > r.left + r.width / 2 : e.clientY > r.top + r.height / 2;
    clearDropMarks();
    el.classList.add(after ? 'drop-after' : 'drop-before');
  });
  el.addEventListener('drop', (e) => {
    e.preventDefault();
    if (!dragSid || dragSid === sid) return;
    const after = el.classList.contains('drop-after');
    const moved = dragSid;
    dragSid = null;
    clearDropMarks();
    moveInOrder(moved, sid, after);
    // Dropped into another tag's section: it also gets that tag (his rule, 2026-12-02); its other tags stay. "Untagged" changes nothing.
    const section = el.dataset.section;
    if (section && section !== UNTAGGED) {
      const tagsNow = snap.sessions.find((x) => x.sessionId === moved)?.tags ?? [];
      if (!tagsNow.some((t) => tagKey(t) === tagKey(section))) {
        void ide.setTags(moved, [...tagsNow, section]).then(() => logSent(`Tagged ${nameOf(moved)}: ${section}.`));
      }
    }
    render();
  });
}

// ---------- tags ----------
// His tags for sessions (several each, e.g. "minecraft builder"), one file per session in ~/.claude/fleet/tags/. The Status column
// groups by tag in collapsible sections (a session with two tags shows in both; untagged ones last), and a chip row filters to one tag.
let tagFilter: string | null = localStorage.getItem('tagFilter');
let groupByTag = localStorage.getItem('groupByTag') !== '0';
const collapsedTags = new Set<string>(JSON.parse(localStorage.getItem('collapsedTags') ?? '[]') as string[]);
const UNTAGGED = 'Untagged';
const tagKey = (t: string) => t.toLowerCase();

function allTags(rows: Row[]): string[] {
  const seen = new Map<string, string>();
  for (const r of rows) for (const t of r.view?.tags ?? []) if (!seen.has(tagKey(t))) seen.set(tagKey(t), t);
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

function renderTagBar(rows: Row[]): void {
  const bar = $('tag-bar');
  const tags = allTags(rows);
  if (tagFilter && !tags.some((t) => tagKey(t) === tagKey(tagFilter!))) { tagFilter = null; localStorage.removeItem('tagFilter'); }
  bar.hidden = tags.length === 0;
  if (!tags.length) return;
  const chip = (label: string, value: string | null) => {
    const on = value == null ? tagFilter == null : tagFilter != null && tagKey(tagFilter) === tagKey(value);
    const b = h('button', { type: 'button', class: 'tag-chip' + (on ? ' on' : ''), 'aria-pressed': String(on) }, label);
    b.onclick = () => { tagFilter = value; if (value) localStorage.setItem('tagFilter', value); else localStorage.removeItem('tagFilter'); render(); };
    return b;
  };
  const group = h('input', { type: 'checkbox', id: 'group-by-tag' }) as HTMLInputElement;
  group.checked = groupByTag;
  group.onchange = () => { groupByTag = group.checked; localStorage.setItem('groupByTag', groupByTag ? '1' : '0'); render(); };
  bar.replaceChildren(chip('All', null), ...tags.map((t) => chip(t, t)), h('label', { class: 'tag-group', for: 'group-by-tag' }, group, ' Group'));
}

/** The running rows, filtered to the chosen tag, in collapsible tag sections when grouping is on. */
function statusGroups(rows: Row[], rowFor: (r: Row) => HTMLElement): HTMLElement[] {
  const shown = tagFilter ? rows.filter((r) => r.view?.tags.some((t) => tagKey(t) === tagKey(tagFilter!))) : rows;
  const tags = allTags(rows);
  if (!groupByTag || tagFilter || !tags.length) return shown.map(rowFor);
  const out: HTMLElement[] = [];
  const section = (name: string, members: Row[]) => {
    if (!members.length) return;
    const closed = collapsedTags.has(tagKey(name));
    const head = h('button', { type: 'button', class: 'tag-head', 'aria-expanded': String(!closed) },
      h('span', { class: 'caret', 'aria-hidden': 'true' }, closed ? '▸' : '▾'), h('span', { class: 'tag-name' }, name), h('span', { class: 'tag-count' }, String(members.length)));
    head.onclick = () => {
      if (closed) collapsedTags.delete(tagKey(name)); else collapsedTags.add(tagKey(name));
      localStorage.setItem('collapsedTags', JSON.stringify([...collapsedTags]));
      render();
    };
    out.push(head);
    if (!closed) out.push(...members.map((r) => { const el = rowFor(r); el.dataset.section = name; return el; }));
  };
  for (const t of tags) section(t, shown.filter((r) => r.view?.tags.some((x) => tagKey(x) === tagKey(t))));
  section(UNTAGGED, shown.filter((r) => !r.view?.tags.length));
  return out;
}

/** A small box at the pointer: the tags as a comma-separated list. Enter saves, Esc cancels; empty removes them all. */
function editTags(sessionId: string, name: string, x: number, y: number): void {
  document.querySelector('.tag-editor')?.remove();
  const cur = snap.sessions.find((s) => s.sessionId === sessionId)?.tags ?? [];
  // mc_listener is always offered: the session carrying it gets his in-game playtest notes (src/main/fbRelay.ts).
  const known = allTags(rows());
  if (!known.some((t) => tagKey(t) === tagKey('mc_listener'))) known.push('mc_listener');
  const input = h('input', { type: 'text', class: 'rename-input', spellcheck: 'false', list: 'tag-suggestions',
    'aria-label': `Tags for ${name}, separated by commas: Enter saves, Esc cancels` }) as HTMLInputElement;
  input.value = cur.join(', ');
  input.style.width = '28ch';
  const dl = h('datalist', { id: 'tag-suggestions' }, ...known.map((t) => h('option', { value: t })));
  const box = h('div', { class: 'ctx-menu tag-editor', role: 'dialog' },
    h('span', { class: 'tag-editor-title' }, `Tags for ${name}`), input, dl,
    h('span', { class: 'tag-editor-hint' }, 'Separate with commas. Known: ' + (known.join(', ') || 'none yet')));
  box.style.left = `${Math.min(x, window.innerWidth - 320)}px`;
  box.style.top = `${y}px`;
  document.body.append(box);
  let done = false;
  const finish = (save: boolean) => {
    if (done) return;
    done = true;
    box.remove();
    if (!save) return;
    const tags = input.value.split(',').map((t) => t.trim()).filter(Boolean);
    void ide.setTags(sessionId, tags).then((t) => logSent(t.length ? `Tagged ${name}: ${t.join(', ')}.` : `Removed ${name}'s tags.`));
  };
  input.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  };
  input.onblur = () => setTimeout(() => { if (!box.contains(document.activeElement)) finish(true); }, 0);
  input.focus();
  input.select();
}

// ---------- renaming ----------
// His names live in ~/.claude/fleet/names/ (main process); the watcher puts them in every session's title, so the tab, the Status
// row, the waiting list, the question pane, the Queue tab and the `who` roster all follow. Editing is inline; while it is open the
// list it sits in is not redrawn (a redraw would take the focus away).
let renaming: { sessionId: string; where: 'tab' | 'row' } | null = null;

function startRename(sessionId: string, where: 'tab' | 'row', current: string, suggested?: string): void {
  renaming = null;
  render();
  const host = where === 'tab'
    ? document.querySelector<HTMLElement>(`#tab-strip [data-sid="${sessionId}"]`)
    : document.querySelector<HTMLElement>(`#status-list [data-sid="${sessionId}"] .row-name`);
  if (!host) return;
  renaming = { sessionId, where };
  const input = h('input', { type: 'text', class: 'rename-input', maxlength: '80', spellcheck: 'false',
    'aria-label': "New name: Enter saves, Esc cancels; empty goes back to Claude Code's title" }) as HTMLInputElement;
  input.value = suggested ?? current;
  let done = false;
  const finish = (save: boolean) => {
    if (done) return;
    done = true;
    renaming = null;
    const v = input.value.trim();
    if (save && v !== current) { void ide.rename(sessionId, v); logSent(v ? `Renamed "${current}" to "${v}".` : `"${current}" goes back to Claude Code's title.`); }
    render();
  };
  input.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  };
  for (const ev of ['click', 'dblclick', 'mousedown', 'keyup', 'keypress']) input.addEventListener(ev, (e) => e.stopPropagation());
  input.onblur = () => finish(true);
  if (where === 'tab') {
    // An input inside a <button> does not take typing well: swap the whole tab for a plain box while editing.
    const box = h('div', { class: host.className + ' renaming', 'data-sid': sessionId }, input);
    host.replaceWith(box);
  } else host.replaceChildren(input);
  input.focus();
  input.select();
}

/**
 * Auto-name: the app asks Haiku for a short name from the session's transcript (one `claude -p` call billed to his subscription;
 * the session is not touched), then opens the rename box with the suggestion filled in for him to accept (Enter) or edit.
 */
const naming = new Set<string>();
async function autoName(sessionId: string, where: 'tab' | 'row', current: string): Promise<void> {
  if (naming.has(sessionId)) return;
  naming.add(sessionId);
  logSent(`Asking for a name for ${current}…`);
  const r = await ide.suggestName(sessionId);
  naming.delete(sessionId);
  if (!r.ok) { logSent(`No name suggested for ${current}: ${r.detail}`); return; }
  startRename(sessionId, where, current, r.name);
}

/** A small right-click menu (plain DOM, so it ports as is). */
function showMenu(x: number, y: number, items: [string, () => void][]): void {
  document.querySelector('.ctx-menu')?.remove();
  const m = h('div', { class: 'ctx-menu', role: 'menu' });
  const close = () => {
    m.remove();
    window.removeEventListener('mousedown', outside, true);
    window.removeEventListener('keydown', esc, true);
    window.removeEventListener('blur', close);
  };
  const outside = (e: MouseEvent) => { if (!m.contains(e.target as Node)) close(); };
  const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
  for (const [label, fn] of items) {
    const b = h('button', { type: 'button', role: 'menuitem' }, label);
    b.onclick = () => { close(); fn(); };
    m.append(b);
  }
  m.style.left = `${x}px`;
  m.style.top = `${y}px`;
  document.body.append(m);
  (m.firstElementChild as HTMLElement | null)?.focus();
  window.addEventListener('mousedown', outside, true);
  window.addEventListener('keydown', esc, true);
  window.addEventListener('blur', close);
}

/**
 * The rows at the bottom of a terminal's buffer (not the scrolled-to view), with dim text blanked: Claude Code shows a dim
 * placeholder in an empty input box ('Try "fix lint errors"'), which is not a draft.
 */
function bottomLinesNoDim(t: Tab): string[] {
  const b = t.term.buffer.active;
  const out: string[] = [];
  for (let i = 0; i < t.term.rows; i++) {
    const line = b.getLine(b.baseY + i);
    if (!line) { out.push(''); continue; }
    let s = '';
    for (let x = 0; x < line.length; x++) {
      const c = line.getCell(x);
      if (!c || c.getWidth() === 0) continue;
      s += c.isDim() ? ' ' : (c.getChars() || ' ');
    }
    out.push(s.trimEnd());
  }
  return out;
}

/**
 * Brings Claude Code's own title in step with his name (/rename, so its resume picker shows it too): only for a hosted session that is
 * idle at its prompt with an empty input box, never mid-turn or at a menu, and never over something he is typing. Otherwise it waits
 * for the next snapshot or tick; the name in the app is in use either way.
 */
const renameSent = new Set<string>();

/**
 * New hosted sessions get a short name from Claude Code's title for them (once, when the title first appears), so none stays at its
 * derived address like "agent-ide-25". The name goes through the usual rename, which also sets the session's messaging address
 * (/rename does: checked 2026-12-02). Only sessions still on a derived address with no name from him; he can rename them as usual.
 */
const autoNamed = new Set<string>(JSON.parse(localStorage.getItem('autoNamed') ?? '[]') as string[]);
// Only sessions started after this feature first ran: renaming an older session would take away the address others know it by.
const autoNameSince = Number(localStorage.getItem('autoNameSince') ?? (localStorage.setItem('autoNameSince', String(Date.now())), Date.now()));
function autoNameSessions(): void {
  const taken = new Set(snap.sessions.map((s) => s.address).filter((a): a is string => !!a));
  for (const t of tabs.values()) {
    if (!t.alive || t.started < autoNameSince || autoNamed.has(t.sessionId) || snap.names.some((n) => n.sessionId === t.sessionId)) continue;
    const v = snap.sessions.find((s) => s.sessionId === t.sessionId);
    if (!v || v.addressSource !== 'derived' || !v.claudeTitle) continue;
    const name = shortName(v.claudeTitle, taken);
    taken.add(name);
    autoNamed.add(t.sessionId);
    localStorage.setItem('autoNamed', JSON.stringify([...autoNamed].slice(-500)));
    void ide.rename(t.sessionId, name);
    logSent(`Named "${v.claudeTitle}" ${name} (also its messaging address); right-click to rename.`);
  }
}
function syncNames(): void {
  for (const n of snap.names) {
    if (!n.pending) continue;
    const key = `${n.sessionId}\n${n.name}`;
    if (renameSent.has(key)) continue;
    const t = tabBySession(n.sessionId);
    if (!t || !t.alive) continue;
    const v = snap.sessions.find((s) => s.sessionId === n.sessionId);
    if (v && (v.midTurn || v.status === 'working' || v.status === 'stalled' || v.status === 'ended')) continue;
    if (inputBoxEmpty(bottomLinesNoDim(t)) !== true) continue;
    renameSent.add(key);
    ide.log(`[names] ${n.sessionId}: /rename ${n.name}`);
    void ide.send(t.id, `/rename ${n.name}`).then(() => ide.nameSynced(n.sessionId, n.name));
  }
}

/** The bottom of the Status column: the empty note and the ended sessions behind their checkbox. */
function renderStatusTail(list: HTMLElement, all: Row[], endedRows: Row[], rowEl: (r: Row, sel: boolean, extra: string) => HTMLElement,
  resumeButton: (r: Row, mayBeOpen: boolean) => HTMLElement, now: number): void {
  if (!all.length) list.append(h('p', { class: 'empty' }, 'No session is running.'));
  // Ended sessions: a checkbox at the bottom (remembered); when on, listed greyed, each with "Resume here".
  const box = h('input', { type: 'checkbox', id: 'show-ended' }) as HTMLInputElement;
  box.checked = showEnded;
  box.onchange = () => { showEnded = box.checked; localStorage.setItem('showEnded', showEnded ? '1' : '0'); render(); };
  list.append(h('label', { class: 'ended-toggle', for: 'show-ended' }, box, ` Show ended sessions (${endedRows.length})`));
  if (showEnded) {
    for (const r of endedRows) {
      const el = rowEl(r, false, ' ended-row');
      el.title = 'Ended';
      el.append(dot('#5f646c'),
        h('span', { class: 'row-body' },
          h('span', { class: 'row-top' }, h('span', { class: 'row-name' }, r.name), h('span', { class: 'row-since' }, ago(r.view?.lastActivity ?? r.since, now))),
          h('span', { class: 'row-detail' }, r.detail),
          h('span', { class: 'row-actions' }, resumeButton(r, false))));
      list.append(el);
    }
  }

}

function render(): void {
  const now = Date.now();
  const everything = applyOrder(rows());
  // Only running sessions are listed (and counted); the rest sit behind "Show ended sessions".
  const all = everything.filter((r) => r.running);
  const endedRows = everything.filter((r) => !r.running);
  runningIds = new Set(all.map((r) => r.key));
  $('session-count').textContent = `${all.length} running`;

  // summary pills
  const sum = $('summary');
  sum.replaceChildren(...SUMMARY_ORDER.map((k) => ({ k, n: all.filter((r) => r.status === k).length })).filter((x) => x.n > 0)
    .map(({ k, n }) => h('span', { class: 'pill' }, dot(STATES[k].color), h('strong', {}, String(n)), ' ' + STATES[k].label)));
  // account-wide usage, from the newest status-line snapshot; nothing when there is none
  for (const l of snap.limits) {
    const pct = h('strong', {}, `${l.pct}% used`);
    pct.style.color = LEVEL_COLOR[l.level];
    sum.append(h('span', { class: 'pill usage', title: 'Account-wide, from the Claude Code status line' },
      `${l.label} `, pct, l.resetsAt ? ` · resets ${formatReset(l.resetsAt, now)}` : ''));
  }

  // status column
  const list = $('status-list');
  /**
   * "Resume here": a new tab running claude --resume <id> in the session's folder. A session that may still be open somewhere
   * else (a read-only one that is running) asks once to close it there first: two copies of one session would both write to it.
   */
  const resumeButton = (r: Row, mayBeOpen: boolean): HTMLElement => {
    const asked = resumeAsked.has(r.key);
    const b = h('button', { type: 'button', class: 'row-resume', title: `claude --resume ${r.key}` }, mayBeOpen && asked ? 'Closed it there? Resume here' : 'Resume here');
    b.onclick = (e) => {
      e.stopPropagation();
      if (mayBeOpen && !asked) { resumeAsked.add(r.key); render(); return; }
      resumeAsked.delete(r.key);
      void resumeTab(r.key, r.view?.cwd ?? r.hosted?.cwd ?? null);
    };
    return b;
  };
  const rowEl = (r: Row, sel: boolean, extra: string): HTMLElement => {
    const el = h('div', { role: 'button', tabindex: '0', class: 'row' + (sel ? ' sel' : '') + extra, 'aria-pressed': String(sel), 'data-sid': r.key,
      draggable: 'true', title: 'Drag to reorder (or Alt+Up / Alt+Down)' });
    makeDraggable(el, r.key);
    const open = () => (r.hosted ? select({ kind: 'tab', id: r.hosted.id }) : select({ kind: 'external', sessionId: r.key }));
    el.onclick = open;
    // Renaming is right-click only (his rule, 2026-12-02: no double-click).
    el.oncontextmenu = (e) => { e.preventDefault(); showMenu(e.clientX, e.clientY, [['Rename', () => startRename(r.key, 'row', r.name)], ['Auto-name', () => autoName(r.key, 'row', r.name)], ['Tags…', () => editTags(r.key, r.name, e.clientX, e.clientY)]]); };
    el.onkeydown = (e) => {
      if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { e.preventDefault(); moveByKey(r.key, e.key === 'ArrowUp' ? -1 : 1); return; }
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    };
    return el;
  };
  const rowFor = (r: Row): HTMLElement => {
    const st = STATES[r.status];
    const sel = (selected?.kind === 'tab' && r.hosted?.id === selected.id) || (selected?.kind === 'external' && selected.sessionId === r.key);
    const name = h('span', { class: 'row-name', title: r.view?.cwd ?? r.hosted?.cwd ?? '' }, r.name);
    const tag = r.hosted ? null : h('span', { class: 'row-tag', title: 'Started outside the app: read-only' }, 'read-only');
    const label = h('span', { class: 'row-label' }, r.status === 'subagents' && r.view ? `${st.label} (${r.view.subagents})` : st.label);
    label.style.color = st.color;
    const c = r.view?.context;
    if (c) {
      const pct = h('span', { style: 'font-weight:500' }, ` (${formatContext(c)})`);
      pct.style.color = LEVEL_COLOR[r.view!.contextLevel];
      label.append(pct);
    }
    label.title = contextTip(c);
    const el = rowEl(r, sel, '');
    el.append(dot(st.color),
      h('span', { class: 'row-body' },
        h('span', { class: 'row-top' }, h('span', { style: 'display:flex;min-width:0;align-items:baseline' }, name, tag), h('span', { class: 'row-since' }, ago(r.since, now))),
        label,
        h('span', { class: 'row-detail' }, r.detail),
        r.view?.tags.length ? h('span', { class: 'row-tags' }, ...r.view.tags.map((t) => h('span', { class: 'row-tagchip' }, t))) : null,
        r.hosted ? null : h('span', { class: 'row-actions' }, resumeButton(r, true))));
    return el;
  };
  renderTagBar(all);
  const holdList = renaming?.where === 'row' || dragSid != null;
  if (!holdList) list.replaceChildren(...statusGroups(all, rowFor));
  if (!holdList) renderStatusTail(list, all, endedRows, rowEl, resumeButton, now);

  // tab strip
  const strip = $('tab-strip');
  const orderIdx = new Map(everything.map((r, i) => [r.key, i]));
  const tabsInOrder = [...tabs.values()].sort((a, b) => (orderIdx.get(a.sessionId) ?? -1) - (orderIdx.get(b.sessionId) ?? -1));
  if (renaming?.where !== 'tab' && !dragSid) strip.replaceChildren(...tabsInOrder.map((t) => {
    const r = all.find((x) => x.hosted === t);
    const st = STATES[r?.status ?? 'starting'];
    const sel = selected?.kind === 'tab' && selected.id === t.id;
    const x = h('button', { type: 'button', class: 'x', 'aria-label': 'Close tab', title: 'Close tab (ends the session)' }, '×');
    x.onclick = (e) => { e.stopPropagation(); closeTab(t.id); };
    const tip = `${r?.name ?? shortPath(t.cwd)}: ${st.label}, ${contextTip(r?.view?.context)}`;
    const name = r?.name ?? shortPath(t.cwd);
    const b = h('button', { type: 'button', role: 'tab', class: 'tab' + (sel ? ' sel' : ''), 'aria-selected': String(sel), 'aria-label': `${name}, ${st.label.toLowerCase()}`, title: `${tip}\nDrag to reorder; right-click to rename`, 'data-sid': t.sessionId, draggable: 'true' },
      dot(st.color), h('span', { class: 'tab-name' }, name), r?.status === 'you' ? h('span', { class: 'q', 'aria-hidden': 'true' }, '?') : null, x);
    makeDraggable(b, t.sessionId, 'x');
    b.onclick = () => select({ kind: 'tab', id: t.id });
    b.oncontextmenu = (e) => { e.preventDefault(); showMenu(e.clientX, e.clientY, [['Rename', () => startRename(t.sessionId, 'tab', name)], ['Auto-name', () => autoName(t.sessionId, 'tab', name)], ['Tags…', () => editTags(t.sessionId, name, e.clientX, e.clientY)]]); };
    return b;
  }));
  if (renaming?.where !== 'tab' && viewer?.path) {
    const vsel = selected?.kind === 'viewer';
    const vx = h('button', { type: 'button', class: 'x', 'aria-label': 'Close the viewer', title: 'Close the viewer' }, '×');
    vx.onclick = (e) => { e.stopPropagation(); viewer!.close(); if (selected?.kind === 'viewer') { const first = tabsInOrder[0]; selected = first ? { kind: 'tab', id: first.id } : null; } render(); };
    const vb = h('button', { type: 'button', role: 'tab', class: 'tab viewer-tab' + (vsel ? ' sel' : ''), 'aria-selected': String(vsel), title: viewer.path, 'data-viewer': '1' },
      h('span', { class: 'doc-icon', 'aria-hidden': 'true' }, 'M↓'), h('span', { class: 'tab-name' }, viewer.title), vx);
    vb.onclick = () => select({ kind: 'viewer' });
    strip.prepend(vb);
  }
  stripAfterRender(strip);

  // terminal area: hosted terminal or read-only view
  const ro = $('readonly');
  if (viewer) viewer.el.hidden = selected?.kind !== 'viewer';
  $('term-host').hidden = selected?.kind === 'viewer';
  for (const t of tabs.values()) {
    t.pane.hidden = !(selected?.kind === 'tab' && selected.id === t.id);
    setGl(t, !t.pane.hidden);
  }
  const sel = selected;
  const cur = sel?.kind === 'tab' ? all.find((r) => r.hosted?.id === sel.id) : sel?.kind === 'external' ? all.find((r) => r.key === sel.sessionId) : undefined;
  const bar = $('cur-bar');
  if (sel?.kind === 'viewer') bar.replaceChildren(h('span', { class: 'muted' }, 'Markdown viewer: .md links open here (Ctrl+click opens the default program). It reloads when the file changes.'));
  else if (cur) {
    const st = STATES[cur.status];
    const lab = h('strong', {}, st.label); lab.style.color = st.color;
    bar.replaceChildren(h('span', { style: 'display:flex;align-items:center;gap:6px' }, dot(st.color), lab),
      h('span', { class: 'mono' }, cur.view?.cwd ?? cur.hosted?.cwd ?? ''),
      h('span', {}, cur.hosted ? `hosted · ${cur.hosted.renderer}` : 'started outside the app: read-only'));
  } else bar.replaceChildren(h('span', { class: 'muted' }, 'Press + to start claude in a folder.'));
  if (selected?.kind === 'external' && cur?.view) {
    ro.hidden = false;
    ro.replaceChildren(...[
      h('p', { class: 'note' }, `This session runs outside the app, so it is shown read-only from its transcript. To work in it here, close it where it runs and resume it with + (claude --resume ${cur.view.sessionId}).`),
      cur.view.lastPrompt ? h('div', { class: 'prompt' }, '> ' + cur.view.lastPrompt.slice(0, 2000)) : null,
      cur.view.lastAssistantText ? h('div', { class: 'said' }, cur.view.lastAssistantText.slice(-6000)) : null].filter((x): x is HTMLElement => x !== null));
  } else ro.hidden = true;

  renderWaiting(now);
  renderQueue(now);
}

// ---------- waiting list and question pane ----------
const drafts = new Map<string, string>(); // by ticket key
/** Images pasted or dropped into the question box, by ticket key (sent with the message as saved PNG paths). */
const pastedImages = new Map<string, { type: string; data: Uint8Array; url: string }[]>();
const sentLog: string[] = [];
const resumeAsked = new Set<string>(); // external sessions whose "Open it here" was clicked once (asks to confirm)
let paneSig = ''; // what the question pane currently shows; rebuilt only when this changes (keeps the text box's focus)

/** Questions of running sessions only: a session that ended can no longer be answered. */
function visibleTickets(): Ticket[] { return snap.tickets.filter((t) => runningIds.has(t.sessionId)); }
function nameOf(sid: string): string { const s = snap.sessions.find((x) => x.sessionId === sid); return s ? displayName(s) : sid.slice(0, 8); }
/** `[Re your question "<title>" (<ticket id>)]`: the id only for tickets made with `ask` (derived ones have none). */
function replyPrefix(t: Ticket): string {
  const title = t.title.replace(/\s+/g, ' ').replace(/"/g, "'").trim();
  const short = title.length > 120 ? title.slice(0, 119) + '…' : title;
  return `[Re your question "${short}"${t.ticketId ? ` (${t.ticketId})` : ''}]`;
}

function logSent(line: string): void {
  sentLog.unshift(line);
  sentLog.splice(4);
  const box = $('sent');
  box.hidden = false;
  $('sent-list').replaceChildren(...sentLog.map((l) => h('p', {}, l)));
}

/** The visible rows of a hosted tab's terminal. */
function screenLines(t: Tab): string[] {
  const b = t.term.buffer.active;
  const out: string[] = [];
  for (let i = 0; i < t.term.rows; i++) out.push(b.getLine(b.viewportY + i)?.translateToString(true) ?? '');
  return out;
}

function renderWaiting(now: number): void {
  const list = $('waiting-list');
  const tickets = visibleTickets();
  $('inbox-count').textContent = String(tickets.length);
  if (openTicket && !tickets.some((t) => t.key === openTicket)) openTicket = null;
  if (!openTicket && tickets.length) openTicket = tickets[0].key;
  list.replaceChildren(...tickets.map((t) => {
    const sel = t.key === openTicket;
    const talking = (drafts.get(t.key) ?? '').length > 0;
    const b = h('button', { type: 'button', class: 'row' + (sel ? ' sel' : ''), 'aria-pressed': String(sel) },
      dot(STATES.you.color),
      h('span', { class: 'row-body' },
        h('span', { class: 'row-top' }, h('span', { class: 'row-name' }, nameOf(t.sessionId)), h('span', { class: 'row-since' }, ago(t.since, now))),
        h('span', { class: 'row-label amber' }, KIND_LABEL[t.kind] ?? t.kind),
        h('span', { class: 'row-title' }, t.title),
        talking ? h('span', { class: 'small', style: 'color:#8ab4f8' }, 'draft') : null));
    // Like the mock-up: the question opens in the pane and the terminal switches to that session (its tab, scrolled into view,
    // or the read-only view of a session started outside the app).
    b.onclick = () => { openTicket = t.key; showSession(t.sessionId); };
    return b;
  }));
  if (!tickets.length) list.append(h('p', { class: 'empty' }, 'Nothing is waiting on you.'));
  renderQuestion(tickets.find((t) => t.key === openTicket) ?? null, now);
}

function renderQuestion(t: Ticket | null, now: number): void {
  const q = $('question');
  if (!t) {
    if (paneSig !== 'empty') { paneSig = 'empty'; q.replaceChildren(h('div', { class: 'q-empty' }, 'Nothing is waiting on you.')); }
    return;
  }
  const hosted = tabBySession(t.sessionId);
  const live = !!hosted?.alive;
  const menu = t.kind === 'permission' && live ? parseMenu(screenLines(hosted!)) : null;
  const sig = JSON.stringify([t.key, t.title, t.steps.length, live, menu?.items.map((i) => i.label), resumeAsked.has(t.sessionId)]);
  if (sig === paneSig) {
    const w = q.querySelector('.q-waited');
    if (w) w.textContent = `waiting ${ago(t.since, now)}`;
    return;
  }
  paneSig = sig;

  const name = nameOf(t.sessionId);
  const show = h('button', { type: 'button', class: 'link' }, 'show the whole session');
  show.onclick = () => hosted ? select({ kind: 'tab', id: hosted.id }) : select({ kind: 'external', sessionId: t.sessionId });
  const closeBtn = h('button', { type: 'button', class: 'q-close', 'aria-label': 'Close this question yourself', title: 'For when the agent did not close it' }, 'Close');
  closeBtn.onclick = async () => {
    await ide.closeTicket({ sessionId: t.sessionId, key: t.key, title: t.title, ticketId: t.ticketId });
    logSent(`You closed the question from ${name}.`);
    openTicket = null; paneSig = '';
  };

  // The run-up: the agent's last steps; the question itself last, highlighted.
  // A question made with `ask` carries its own text: the steps before it, then the question (its ask call is not repeated).
  const steps = t.source === 'agent'
    ? [...t.steps.filter((st) => !(st.k === 'tool' && st.t.startsWith('mcp__fleet__'))), { k: 'agent' as const, t: t.context }]
    : t.steps.length ? t.steps : [{ k: 'agent' as const, t: t.context }];
  const cwdOfTicket = snap.sessions.find((s) => s.sessionId === t.sessionId)?.cwd ?? hosted?.cwd ?? null;
  const thread = h('div', { class: 'q-thread' }, ...steps.map((st, i) => {
    const last = i === steps.length - 1 && st.k === 'agent';
    const text = st.k === 'tool' ? '● ' + st.t : st.k === 'you' ? '> ' + st.t : st.t;
    return h('div', { class: last ? 'q-ask' : `q-step ${st.k}` }, ...linkifyText(text, links, cwdOfTicket, logSent));
  }));
  const form = h('form', { class: 'q-form' }) as HTMLFormElement;

  if (t.kind === 'permission') {
    if (live && menu) {
      // Answer with the key the prompt expects: its number.
      form.append(h('p', { class: 'q-note' }, menu.question ?? 'The session asks:'),
        h('div', { class: 'q-opts' }, ...menu.items.map((it) => {
          const b = h('button', { type: 'button', class: 'q-opt menu' }, `${it.n}. ${it.label}`);
          b.onclick = () => {
            ide.write(hosted!.id, keysForItem(it.n));
            logSent(`Answered ${name}'s permission prompt: ${it.n}. ${it.label}`);
            paneSig = '';
          };
          return b;
        })));
    } else if (live) {
      form.append(h('p', { class: 'q-note' }, 'The permission prompt is not on the screen of its tab right now. Open the tab to answer it.'));
    } else {
      form.append(h('p', { class: 'q-note' }, 'A permission prompt in a session started outside the app has to be answered in its own terminal.'));
    }
    const row = h('div', { class: 'q-row' });
    if (live) { const o = h('button', { type: 'button', class: 'q-secondary' }, `Open the ${name} tab`); o.onclick = () => select({ kind: 'tab', id: hosted!.id }); row.append(o); }
    else row.append(h('span'));
    row.append(closeBtn);
    form.append(row);
  } else {
    const draft = drafts.get(t.key) ?? '';
    const inputId = 'q-input';
    const box = h('textarea', { id: inputId, rows: '2', autocomplete: 'off', placeholder: live ? 'Ask a question, or pick / type your answer' : '' }) as HTMLTextAreaElement;
    box.value = draft;
    const send = h('button', { type: 'submit', class: 'q-send' }, 'Send') as HTMLButtonElement;
    const imgs = () => pastedImages.get(t.key) ?? [];
    const sync = () => { send.disabled = !live || (box.value.trim() === '' && imgs().length === 0); };
    // Pasted / dropped images: thumbnails under the box, each removable.
    const thumbs = h('div', { class: 'q-thumbs' });
    const drawThumbs = () => {
      thumbs.replaceChildren(...imgs().map((im, i) => {
        const x = h('button', { type: 'button', class: 'q-thumb-x', 'aria-label': 'Remove this image', title: 'Remove' }, '×');
        x.onclick = () => {
          const list = imgs(); URL.revokeObjectURL(list[i].url); list.splice(i, 1);
          box.value = removeImgTag(box.value, i + 1); drafts.set(t.key, box.value);
          drawThumbs(); sync();
        };
        const img = h('img', { src: im.url, alt: `Pasted image ${i + 1}` });
        return h('span', { class: 'q-thumb' }, img, h('span', { class: 'q-thumb-n' }, `img${i + 1}`), x);
      }));
      thumbs.hidden = imgs().length === 0;
    };
    // Each image also gets an [imgN] tag in the text: where the caret was for a paste, at the end for a drop.
    const addImages = async (files: File[], atCaret: boolean) => {
      const list = pastedImages.get(t.key) ?? [];
      pastedImages.set(t.key, list);
      files = files.filter((f) => f.type.startsWith('image/'));
      if (!files.length) return;
      const at = atCaret ? [box.selectionStart, box.selectionEnd] : [box.value.length, box.value.length];
      const r = insertImgTags(box.value, at[0], at[1], list.length + 1, files.length);
      box.value = r.text; box.setSelectionRange(r.caret, r.caret); drafts.set(t.key, box.value);
      // Listed at once (bytes filled in after), so the numbering stays right if another paste lands meanwhile.
      const slots = files.map((f) => { const im = { type: f.type, data: new Uint8Array(0), url: URL.createObjectURL(f) }; list.push(im); return im; });
      drawThumbs(); sync();
      await Promise.all(files.map(async (f, i) => { slots[i].data = new Uint8Array(await f.arrayBuffer()); }));
    };
    if (t.options.length && live) {
      form.append(h('div', { class: 'q-opts' }, ...t.options.map((o) => {
        const b = h('button', { type: 'button', class: 'q-opt' + (draft === o ? ' on' : '') }, o);
        b.onclick = () => { box.value = o; drafts.set(t.key, o); sync(); box.focus(); form.querySelectorAll('.q-opt').forEach((x) => x.classList.toggle('on', x === b)); };
        return b;
      })));
    }
    form.append(h('label', { for: inputId }, live ? `Message ${name}: ask about it or answer it` : `Message ${name}`), box);
    form.append(thumbs);
    drawThumbs();
    box.oninput = () => { drafts.set(t.key, box.value); sync(); };
    box.addEventListener('paste', (e) => {
      const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
      if (!files.length) return; // plain text pastes as usual
      e.preventDefault();
      void addImages(files, true);
    });
    box.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.items ?? [])].some((i) => i.kind === 'file')) { e.preventDefault(); box.classList.add('drop'); } });
    box.addEventListener('dragleave', () => box.classList.remove('drop'));
    box.addEventListener('drop', (e) => {
      box.classList.remove('drop');
      const files = [...(e.dataTransfer?.files ?? [])].filter((f) => f.type.startsWith('image/'));
      if (!files.length) return;
      e.preventDefault();
      void addImages(files, false);
    });
    // Enter sends, Shift+Enter is a new line (like the terminal).
    box.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (!send.disabled) form.requestSubmit(); } };
    form.onsubmit = async (e) => {
      e.preventDefault();
      let text = box.value.trim();
      const images = imgs();
      if ((!text && !images.length) || !hosted) return;
      // Images go as files: saved as PNGs in ~/.claude/fleet/pasted/ and their paths added to the message (Claude reads images by
      // path). Claude Code's own image paste would need his clipboard overwritten, so it is not used.
      if (images.length) {
        const r = await ide.savePasted(t.sessionId, images.map((im) => ({ type: im.type, data: im.data })));
        if (r.error) { logSent(`Could not save the pasted images: ${r.error}`); return; }
        text = [text, ...r.paths.map((p, i) => `[img${i + 1}: ${p.replace(/\\/g, '/')}]`)].filter(Boolean).join('\n');
      }
      // Say which question it answers (his ask, 2026-12-02: a bare message was not taken as the answer). On the first line, so it
      // never submits early; his text stays as he wrote it. Agent rule 1 tells sessions what the prefix means.
      text = `${replyPrefix(t)} ${text}`;
      const ok = await ide.send(hosted.id, text);
      if (!ok) { logSent(`Could not send to ${name}: its tab has exited.`); return; }
      drafts.delete(t.key);
      for (const im of images) URL.revokeObjectURL(im.url);
      pastedImages.delete(t.key);
      drawThumbs();
      box.value = '';
      sync();
      logSent(`Sent to ${name}: ${text.length > 80 ? text.slice(0, 80) + '...' : text}`);
    };
    if (!live) {
      box.disabled = true;
      const s = snap.sessions.find((x) => x.sessionId === t.sessionId);
      form.append(h('p', { class: 'q-note' }, 'This session was started outside the app, so it cannot be answered from here. Open it here with ',
        h('code', {}, `claude --resume ${t.sessionId}`), hosted ? ' (its tab has exited).' : '.'));
      if (resumeAsked.has(t.sessionId)) {
        form.append(h('p', { class: 'q-warn' }, 'Close it in its own terminal first: two copies of one session would both write to it.'));
      }
      const open = h('button', { type: 'button', class: 'q-secondary' }, resumeAsked.has(t.sessionId) ? 'It is closed there: open it here' : 'Open it here');
      open.onclick = () => {
        if (!resumeAsked.has(t.sessionId)) { resumeAsked.add(t.sessionId); paneSig = ''; render(); return; }
        resumeAsked.delete(t.sessionId);
        void resumeTab(t.sessionId, s?.cwd ?? null);
      };
      const row = h('div', { class: 'q-row' }, open, closeBtn);
      form.append(row);
    } else {
      form.append(h('div', { class: 'q-row' }, send, closeBtn));
    }
    sync();
  }

  q.replaceChildren(
    h('div', { class: 'q-head' }, dot(STATES.you.color), h('span', { class: 'name' }, name),
      h('span', { class: 'kind' }, KIND_LABEL[t.kind] ?? t.kind),
      h('span', { class: 'muted q-waited', style: 'font-size:12px' }, `waiting ${ago(t.since, now)}`), show),
    h('h2', { class: 'q-title' }, t.title),
    h('p', { class: 'q-sub' }, !live ? 'Started outside the app: read-only.' : t.kind === 'permission' ? 'Hosted in a tab here: a choice presses its number in the terminal.' : 'Hosted in a tab here: Send types into its terminal.'),
    thread,
    form);
  const th = q.querySelector('.q-thread');
  if (th) th.scrollTop = th.scrollHeight;
}

// A permission prompt is drawn a moment after its ticket appears: look at the tab's screen again when it changes.
let menuTimer = 0;
function screenChanged(id: string): void {
  if (menuTimer) return;
  const t = visibleTickets().find((x) => x.key === openTicket);
  if (!t || t.kind !== 'permission' || tabBySession(t.sessionId)?.id !== id) return;
  menuTimer = window.setTimeout(() => { menuTimer = 0; renderWaiting(Date.now()); }, 250);
}

// ---------- launching and resuming ----------
async function resumeTab(sessionId: string, cwd: string | null): Promise<HostedTab> {
  const size = termSize();
  const tab = await ide.spawn({ cwd: cwd ?? defaults.cwd, resume: sessionId, ...size });
  const old = [...tabs.values()].find((x) => x.sessionId === sessionId && !x.alive);
  if (old) { ide.kill(old.id); old.term.dispose(); old.pane.remove(); tabs.delete(old.id); } // the resumed tab replaces the dead one
  const t = tabs.get(tab.id) ?? createTerminal(tab, size);
  select({ kind: 'tab', id: t.id });
  return tab;
}

// "Frequently used" (his ask, 2026-12-02: instead of resuming a recent session): the folders his sessions run in most, so a
// new session in a project he works in often is one click. Resuming stays in the Status column ("Show ended sessions").
let frequentAsked = 0;
function renderRecent(): void {
  const box = $('recent');
  // Counted by the main process over 30 days of transcripts; asked again at most once a minute (the form re-renders on snapshots).
  if (Date.now() - frequentAsked > 60_000) {
    frequentAsked = Date.now();
    void ide.frequentFolders().then((list) => { frequent = list; if (!box.hidden) renderRecent(); });
  }
  if (!frequent.length) { box.replaceChildren(); return; }
  box.replaceChildren(h('h3', {}, 'Frequently used'), ...frequent.map((f) => {
    const cwd = f.cwd.replace(/\\/g, '/');
    const b = h('button', { type: 'button', class: 'primary', title: `Start claude in ${cwd}` }, 'Start');
    b.onclick = () => { ($('new-form') as HTMLFormElement).hidden = true; box.hidden = true; void newTab(f.cwd); };
    const name = cwd.split('/').pop() || cwd;
    return h('div', { class: 'recent-row' }, h('span', { class: 'r-name' }, name),
      h('span', { class: 'r-cwd' }, `${cwd} · used ${f.days} day${f.days === 1 ? '' : 's'} this month · last used ${ago(f.last)}${ago(f.last) === 'now' ? '' : ' ago'}`), b);
  }));
}
let frequent: { cwd: string; days: number; last: number }[] = [];

// ---------- the splitter between the terminal and the question pane ----------
function setupSplitter(): void {
  const handle = $('splitter');
  const pane = $('question');
  // 360-1000 px, and never so wide that the terminal gets less than 420 px (the side columns keep their width).
  const maxW = () => {
    const sides = ($('status-list').parentElement?.getBoundingClientRect().width ?? 260) + ($('waiting-list').parentElement?.getBoundingClientRect().width ?? 260);
    return Math.max(360, Math.min(1000, window.innerWidth - sides - 420 - 10));
  };
  const clamp = (w: number) => Math.max(360, Math.min(maxW(), Math.round(w)));
  let wanted = Number(localStorage.getItem('questionWidth') ?? 480);
  const apply = (w: number, remember = true) => {
    pane.style.width = `${clamp(w)}px`;
    if (remember) { wanted = clamp(w); localStorage.setItem('questionWidth', String(wanted)); }
  };
  apply(wanted, false);
  // A smaller window narrows the pane; growing it back restores the width he chose.
  window.addEventListener('resize', () => apply(wanted, false));
  let drag: { x: number; w: number } | null = null;
  handle.onpointerdown = (e) => { try { handle.setPointerCapture(e.pointerId); } catch { /* synthetic event */ } drag = { x: e.clientX, w: pane.getBoundingClientRect().width }; handle.classList.add('drag'); };
  handle.onpointermove = (e) => { if (drag) apply(drag.w + (drag.x - e.clientX)); };
  handle.onpointerup = (e) => { try { handle.releasePointerCapture(e.pointerId); } catch { /* */ } drag = null; handle.classList.remove('drag'); };
  handle.onkeydown = (e) => {
    const step = e.shiftKey ? 80 : 20;
    const w = pane.getBoundingClientRect().width;
    if (e.key === 'ArrowLeft') { e.preventDefault(); apply(w + step); }
    if (e.key === 'ArrowRight') { e.preventDefault(); apply(w - step); }
  };
}

// ---------- Resources tab (was Queue; renamed by him 2026-12-02) ----------
let view: 'work' | 'queue' | 'msgs' | 'work-q' | 'sprint' | 'reports' = 'work';

function waitText(w: NonNullable<SessionView['waitsOn']>): string {
  if (w.type === 'resource') {
    const r = snap.resources.find((x) => x.key === w.id);
    const holder = r?.holder ? displayName(snap.sessions.find((s) => s.sessionId === r.holderId) ?? ({ title: r.holder.name } as SessionView)) : r?.holderId?.slice(0, 8);
    return `Waiting on: ${w.id}${holder ? ` (held by ${holder})` : ''}`;
  }
  if (w.type === 'agent') return `Waiting on: ${w.why} (${w.id})`;
  return `Waiting on: ${w.what} (background)`;
}

const VERDICT: Record<string, { color: string; text: (root: string) => string }> = {
  you: { color: '#f5a04a', text: (r) => `Blocked: ${r} is waiting on you` },
  stalled: { color: '#e06c9f', text: (r) => `Blocked: ${r} has stalled` },
  gone: { color: '#e06c9f', text: (r) => `Blocked: ${r} has stopped` },
  deadlock: { color: '#e06c9f', text: () => 'Blocked: they are waiting on each other' },
  moving: { color: '#4ec98a', text: () => 'Moving' },
};

function goToSession(sid: string): void {
  view = 'work';
  const t = tabBySession(sid);
  const k = ticketKeyOf(sid); if (k) openTicket = k;
  paneSig = '';
  select(t ? { kind: 'tab', id: t.id } : { kind: 'external', sessionId: sid });
}

function chip(name: string, color: string, label: string): HTMLElement {
  const l = h('span', { class: 'l' }, label); l.style.color = color;
  return h('span', { class: 'chip' }, dot(color), h('span', { class: 'n' }, name), l);
}

// ---------- Todo tab (each session's task list and the repos' TODO.md; was Work, then Queue; renamed Todo by him 2026-12-07) ----------
// Each running session's open task list (Claude Code's TaskCreate / TaskUpdate lists, src/core/tasks.ts): one column per session,
// grouped by his tags, the step in progress on top and highlighted, teammates' steps under their names. Click opens the session.
let workSig = '';
function renderWorkQueue(): void {
  const box = $('work-q-view');
  box.hidden = view !== 'work-q';
  if (view !== 'work-q') return;
  const running = applyOrder(rows()).filter((r) => r.running && r.view);
  const sig = JSON.stringify([running.map((r) => [r.key, r.name, r.status, r.view!.tags, r.view!.tasks]), snap.repos.map((r) => [r.root, r.mtime]), [...todoOpen], [...collapsedAreas]]);
  if (sig === workSig) return;
  workSig = sig;
  const column = (r: Row): HTMLElement => {
    const v = r.view!;
    const st = STATES[r.status];
    const head = h('button', { type: 'button', class: 'wq-head', title: 'Open this session' }, dot(st.color), h('span', { class: 'wq-name' }, r.name),
      h('span', { class: 'wq-state' }, st.label));
    head.onclick = () => goToSession(r.key);
    const item = (t: typeof v.tasks[number]) => {
      const cur = t.status === 'in_progress';
      const el = h('button', { type: 'button', class: 'wq-item' + (cur ? ' cur' : ''), title: cur ? 'In progress' : 'Pending' },
        h('span', { class: 'wq-mark', 'aria-hidden': 'true' }, cur ? '▶' : '○'),
        h('span', { class: 'wq-text' }, cur && t.activeForm ? t.activeForm : t.subject),
        t.blockedBy.length ? h('span', { class: 'wq-blocked' }, `after #${t.blockedBy.join(', #')}`) : null);
      el.onclick = () => goToSession(r.key);
      return el;
    };
    const mine = v.tasks.filter((t) => !t.owner);
    const owners = [...new Set(v.tasks.filter((t) => t.owner).map((t) => t.owner!))];
    const col = h('section', { class: 'wq-col', 'aria-label': r.name }, head);
    if (!v.tasks.length) col.append(h('p', { class: 'wq-empty' }, 'No open tasks'));
    col.append(...mine.map(item));
    for (const o of owners) col.append(h('div', { class: 'wq-sub' }, h('span', { class: 'wq-owner' }, `↳ ${o}`), ...v.tasks.filter((t) => t.owner === o).map(item)));
    return col;
  };
  const groups: HTMLElement[] = [];
  const tags = allTags(running);
  const grid = (list: Row[]) => h('div', { class: 'wq-grid' }, ...list.map(column));
  if (tags.length) {
    for (const t of tags) { const m = running.filter((r) => r.view!.tags.some((x) => tagKey(x) === tagKey(t))); if (m.length) groups.push(h('h3', { class: 'wq-group' }, t), grid(m)); }
    const un = running.filter((r) => !r.view!.tags.length);
    if (un.length) groups.push(h('h3', { class: 'wq-group' }, UNTAGGED), grid(un));
  } else groups.push(grid(running));
  groups.push(...snap.repos.map((r) => repoSection(r, running)));
  box.replaceChildren(
    h('div', {}, h('h2', {}, 'Todo'), h('p', { class: 'lead' }, "Each running session's open tasks (whole features or builds), the current step on top. Click to open the session.")),
    ...(running.length ? groups : [h('p', { class: 'empty' }, 'No session is running.')]));
}

// The repos' task lists (TODO.md in the format of docs/TODO-FORMAT.md), one section per repo a running session works in. Areas
// collapse; [doing: X] tasks first and linked to session X; [waits: user] marked; [parked] greyed at the bottom; details on click.
const todoOpen = new Set<string>(); // "<root>|<line>" of tasks whose details are shown
const collapsedAreas = new Set<string>(JSON.parse(localStorage.getItem('collapsedAreas') ?? '[]') as string[]);
function repoSection(repo: RepoTodo, running: Row[]): HTMLElement {
  const sec = h('section', { class: 'td-repo', 'aria-label': `${repo.name} TODO.md` });
  const misfits = repo.todo?.misfits.length ?? 0;
  const mis = misfits ? h('span', { class: 'td-misfits', title: repo.todo!.misfits.slice(0, 12).map((m) => `line ${m.line}: ${m.why}`).join('\n') }, `${misfits} line${misfits === 1 ? '' : 's'} don't fit the format`) : null;
  const open = h('button', { type: 'button', class: 'link', title: 'Open TODO.md' }, 'TODO.md');
  open.onclick = () => openMarkdown(`${repo.root}\\TODO.md`);
  sec.append(h('h3', { class: 'wq-group td-title' }, `${repo.name} · `, open, mis));
  if (!repo.todo) { sec.append(h('p', { class: 'wq-empty' }, 'No TODO.md in this repo.')); return sec; }
  const sessionByName = (n: string) => running.find((r) => r.name === n || r.view?.address === n || r.view?.claudeTitle === n);
  for (const a of repo.todo.areas) {
    const key = `${repo.root}|${a.name}`;
    const closed = collapsedAreas.has(key);
    const tasks = [...a.tasks.filter((t) => t.doing && !t.parked), ...a.tasks.filter((t) => !t.doing && !t.parked), ...a.tasks.filter((t) => t.parked)];
    const head = h('button', { type: 'button', class: 'tag-head', 'aria-expanded': String(!closed) },
      h('span', { class: 'caret', 'aria-hidden': 'true' }, closed ? '▸' : '▾'), h('span', { class: 'tag-name' }, a.name), h('span', { class: 'tag-count' }, String(a.tasks.length)));
    head.onclick = () => { if (closed) collapsedAreas.delete(key); else collapsedAreas.add(key); localStorage.setItem('collapsedAreas', JSON.stringify([...collapsedAreas])); workSig = ''; render(); };
    sec.append(head);
    if (closed) continue;
    const list = h('div', { class: 'td-list' });
    for (const t of tasks) {
      const tkey = `${repo.root}|${t.line}`;
      const shown = todoOpen.has(tkey);
      const who = t.doing ? sessionByName(t.doing) : undefined;
      const doing = t.doing ? h('button', { type: 'button', class: 'td-doing', title: who ? 'Open this session' : 'No running session has this name' }, `▶ ${t.doing}`) : null;
      if (doing && who) doing.onclick = (e) => { e.stopPropagation(); goToSession(who.key); };
      if (doing && !who) doing.setAttribute('disabled', '');
      const row = h('div', { class: 'td-task' + (t.doing ? ' doing' : '') + (t.parked ? ' parked' : ''), role: 'button', tabindex: '0', 'aria-expanded': String(shown) },
        h('div', { class: 'td-line' }, h('span', { class: 'td-text' }, t.title), doing,
          t.waits ? h('span', { class: 'td-waits' + (t.waits.toLowerCase() === 'user' ? ' you' : '') }, t.waits.toLowerCase() === 'user' ? 'waits on you' : `waits: ${t.waits}`) : null,
          t.parked ? h('span', { class: 'td-parked' }, 'parked') : null),
        shown && t.details ? h('div', { class: 'td-details' }, ...linkifyText(t.details, links, repo.root, logSent)) : null);
      const toggle = () => { if (shown) todoOpen.delete(tkey); else todoOpen.add(tkey); workSig = ''; render(); };
      row.onclick = (e) => { if (!(e.target as HTMLElement).closest('a, button')) toggle(); };
      row.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } };
      list.append(row);
    }
    if (!tasks.length) list.append(h('p', { class: 'wq-empty' }, 'Nothing open.'));
    sec.append(list);
  }
  return sec;
}

// ---------- Sprint tab (the week's objectives; his ask 2026-12-07, after the Dauit page's To-do tab) ----------
// ~/.claude/fleet/sprint.md (docs/SPRINT-FORMAT.md): goals as foldable sections with "d of n" and a progress bar, each item with a
// state badge and its cost (rough % of a weekly limit), the remaining cost set against the week's usage left. Details on click.
const SPRINT_LABEL: Record<SprintState, string> = { done: 'done', doing: 'doing', waits: 'waits', todo: 'to do', skip: 'skipped' };
const SPRINT_RANK: Record<SprintState, number> = { done: 0, skip: 0, doing: 1, waits: 2, todo: 3 };
const sprintOpen = new Set<number>(); // lines of items whose details are shown
const sprintFolded = new Set<string>(JSON.parse(localStorage.getItem('sprintFolded') ?? '[]') as string[]);
let sprintHide = JSON.parse(localStorage.getItem('sprintHide') ?? '{"done":false,"todo":false}') as { done: boolean; todo: boolean };
let sprintSig = '';
let mirror: MirrorView | null = null;
const pctText = (x: number) => `~${Math.round(x * 10) / 10}%`;
function renderSprint(): void {
  const box = $('sprint-view');
  box.hidden = view !== 'sprint';
  if (view !== 'sprint') return;
  const running = applyOrder(rows()).filter((r) => r.running && r.view);
  const week = snap.limits.find((l) => l.key === 'seven_day');
  const sig = JSON.stringify([mirror, snap.sprint.mtime, running.map((r) => [r.key, r.name]), week?.pct, [...sprintOpen], [...sprintFolded], sprintHide]);
  if (sig === sprintSig) return;
  sprintSig = sig;
  const sp = snap.sprint.sprint;
  const open = h('button', { type: 'button', class: 'link', title: snap.sprint.file }, 'sprint.md');
  open.onclick = () => openMarkdown(snap.sprint.file);
  // Side column (like Workspace's Status): the filters, totals, goals to jump to, the file and the phone page. The list scrolls beside it.
  const side = h('aside', { class: 'sp-side', 'aria-label': 'Sprint settings' }, h('h2', {}, 'Sprint'));
  const main = h('div', { class: 'sp-main' }, h('div', {}, h('h2', {}, sp?.title || 'Sprint'),
    h('p', { class: 'lead' }, "This week's objectives, kept by the sessions. Cost: rough share of a weekly usage limit.")));
  const fileLine = h('p', { class: 'sp-side-line' }, 'File: ', open);
  if (!sp) {
    side.append(fileLine, mirrorLine() ?? '');
    main.append(h('p', { class: 'empty' }, 'No sprint yet. Ask a session to plan this week\'s sprint: it writes sprint.md in the format of docs/SPRINT-FORMAT.md.'));
    box.replaceChildren(side, main);
    return;
  }
  const sessionByName = (n: string) => running.find((r) => r.name === n || r.view?.address === n || r.view?.claudeTitle === n);
  let all = 0, done = 0, left = 0;
  const goals: HTMLElement[] = [];
  const jumps: { name: string; d: number; n: number; sec: HTMLElement }[] = [];
  for (const g of sp.goals) {
    const n = g.items.length;
    const d = g.items.filter((i) => i.state === 'done' || i.state === 'skip').length;
    const gl = g.items.reduce((a, i) => a + (i.state === 'done' || i.state === 'skip' ? 0 : i.cost ?? 0), 0);
    all += n; done += d; left += gl;
    const folded = sprintFolded.has(g.name);
    const hd = h('button', { type: 'button', class: 'sp-goal', 'aria-expanded': String(!folded) },
      h('span', { class: 'caret', 'aria-hidden': 'true' }, folded ? '▸' : '▾'), h('span', { class: 'sp-goal-name' }, g.name),
      h('span', { class: 'sp-goal-count' }, `${d} of ${n}${gl ? ` · ${pctText(gl)} left` : ''}`));
    hd.onclick = () => { if (folded) sprintFolded.delete(g.name); else sprintFolded.add(g.name); localStorage.setItem('sprintFolded', JSON.stringify([...sprintFolded])); render(); };
    const bar = h('div', { class: 'sp-prog' }, h('i', {}));
    (bar.firstChild as HTMLElement).style.width = `${n ? Math.round((100 * d) / n) : 0}%`;
    const sec = h('section', { class: 'sp-sec', 'aria-label': g.name }, hd, bar);
    jumps.push({ name: g.name, d, n, sec });
    if (!folded) {
      const items = g.items.map((it, pos) => ({ it, pos })).sort((a, b) => SPRINT_RANK[a.it.state] - SPRINT_RANK[b.it.state] || a.pos - b.pos)
        .map((x) => x.it).filter((i) => !(sprintHide.done && (i.state === 'done' || i.state === 'skip')) && !(sprintHide.todo && i.state === 'todo'));
      for (const it of items) sec.append(sprintRow(it, sessionByName));
      if (!items.length) sec.append(h('p', { class: 'wq-empty' }, n ? 'All hidden.' : 'No items.'));
    }
    goals.push(sec);
  }
  const check = (key: 'done' | 'todo', label: string) => {
    const cb = h('input', { type: 'checkbox' }) as HTMLInputElement;
    cb.checked = sprintHide[key];
    cb.onchange = () => { sprintHide = { ...sprintHide, [key]: cb.checked }; localStorage.setItem('sprintHide', JSON.stringify(sprintHide)); render(); };
    return h('label', { class: 'sp-check' }, cb, label);
  };
  const weekLeft = week ? Math.max(0, 100 - week.pct) : null;
  const totals = h('div', { class: 'sp-totals' }, h('div', { class: 'sp-big' }, `${done} of ${all} done`), h('div', {}, `${pctText(left)} of a week still planned`),
    weekLeft !== null ? h('div', { class: left > weekLeft ? 'sp-over' : '' }, `${weekLeft}% of this week's limit left`) : null);
  const mis = sp.misfits.length ? h('p', { class: 'td-misfits', title: sp.misfits.slice(0, 12).map((m) => `line ${m.line}: ${m.why}`).join('\n') }, `${sp.misfits.length} line${sp.misfits.length === 1 ? '' : 's'} don't fit the format`) : null;
  const goalList = h('div', { class: 'sp-jumps' }, h('h3', {}, 'Goals'), ...jumps.map((j) => {
    const b = h('button', { type: 'button', class: 'sp-jump' + (j.d === j.n ? ' all' : '') }, h('span', { class: 'n' }, j.name), h('span', { class: 'c' }, `${j.d}/${j.n}`));
    b.onclick = () => { if (sprintFolded.delete(j.name)) { localStorage.setItem('sprintFolded', JSON.stringify([...sprintFolded])); render(); } document.querySelector(`.sp-sec[aria-label="${CSS.escape(j.name)}"]`)?.scrollIntoView({ block: 'start' }); };
    return b;
  }));
  side.append(totals, h('div', { class: 'sp-checks' }, check('done', 'Hide done'), check('todo', 'Hide to do')), goalList, fileLine, mirrorLine() ?? '', mis ?? '');
  main.append(...goals);
  const scroll = (box.querySelector('.sp-main') as HTMLElement | null)?.scrollTop ?? 0;
  box.replaceChildren(side, main);
  main.scrollTop = scroll;
}
// The optional push to his phone page (src/main/sprintMirror.ts): nothing when it is off.
function mirrorLine(): HTMLElement | null {
  const m = mirror;
  if (!m?.enabled) return null;
  const t = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const text = m.running ? 'Phone page: pushing now…' : m.next ? `Phone page: changed, next push at ${t(m.next)}`
    : m.ok === false ? `Phone page: last push failed at ${t(m.at)} (${m.detail})` : m.at ? `Phone page: up to date, last pushed ${t(m.at)}` : 'Phone page: not pushed yet';
  const line = h('p', { class: 'sp-mirror' + (m.ok === false && !m.running ? ' bad' : '') }, text);
  if (m.url) { const a = h('button', { type: 'button', class: 'link' }, 'open'); a.onclick = () => void ide.openUrl(m.url!); line.append(' · ', a); }
  return line;
}
function sprintRow(it: SprintItem, sessionByName: (n: string) => Row | undefined): HTMLElement {
  const shown = sprintOpen.has(it.line);
  const you = it.state === 'waits' && it.waits?.toLowerCase() === 'user';
  const badge = h('b', { class: `sp-badge b-${you ? 'you' : it.state}` }, you ? 'needs you' : SPRINT_LABEL[it.state]);
  const who = it.doing ? sessionByName(it.doing) : undefined;
  const doing = it.doing && it.state !== 'done' ? h('button', { type: 'button', class: 'td-doing', title: who ? 'Open this session' : 'No running session has this name' }, `▶ ${it.doing}`) : null;
  if (doing && who) doing.onclick = (e) => { e.stopPropagation(); goToSession(who.key); };
  if (doing && !who) doing.setAttribute('disabled', '');
  const waits = it.waits && !you && it.state !== 'done' ? h('span', { class: 'td-waits' }, `on ${it.waits}`) : null;
  const row = h('div', { class: `sp-item ${it.state}`, role: 'button', tabindex: '0', 'aria-expanded': String(shown) },
    h('div', { class: 'sp-line' }, badge, h('span', { class: 'sp-text' }, it.title), doing, waits, it.details ? h('span', { class: 'sp-more', 'aria-hidden': 'true' }, '…') : null,
      h('em', { class: 'sp-cost' }, it.cost ? pctText(it.cost) : '')),
    shown && it.details ? h('div', { class: 'td-details' }, ...linkifyText(it.details, links, null, logSent)) : null);
  const toggle = () => { if (shown) sprintOpen.delete(it.line); else sprintOpen.add(it.line); render(); };
  row.onclick = (e) => { if (!(e.target as HTMLElement).closest('a, button')) toggle(); };
  row.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } };
  return row;
}

// ---------- Reports tab (status reports; between Queue and Resources, his idea 2026-12-03) ----------
// "Ask for updates" sends every running session in the app (or one tag) a request through the postman; each answers with the fleet
// `report` tool; the main process compiles the replies into one page (src/main/statusReport.ts). Shown: the compiled report, then each
// session's own reply with its images and links.
let reportSig = '';
let reportShown: string | null = null; // round id; null = the newest
let reportTag = '';
const IMAGE_RE = /\.(png|jpe?g|gif|webp|svg|bmp)$/i;
const fileUrl = (p: string) => 'file:///' + p.replace(/\\/g, '/').replace(/^\/+/, '').split('/').map((x, i) => (i === 0 && /^[A-Za-z]:$/.test(x) ? x : encodeURIComponent(x))).join('/');

function mdBlock(text: string, baseDir: string): HTMLElement {
  const el = h('div', { class: 'md-body rp-md' });
  el.innerHTML = renderMarkdown(text);
  fixImages(el, baseDir);
  el.addEventListener('click', (e) => { markdownLinkClick(e, ide, logSent, baseDir, openMarkdown); });
  return el;
}

function reportLinks(links: { label: string; target: string }[], baseDir: string): HTMLElement | null {
  if (!links.length) return null;
  const box = h('div', { class: 'rp-links' });
  for (const l of links) {
    const isUrl = /^https?:/i.test(l.target);
    const label = l.label || (isUrl ? l.target.replace(/^https?:\/\//, '') : l.target.split(/[\\/]/).pop() ?? l.target);
    const a = h('a', { href: isUrl ? l.target : l.target.replace(/\\/g, '/'), class: 'rp-link', title: l.target });
    if (!isUrl && IMAGE_RE.test(l.target)) {
      const img = h('img', { src: fileUrl(l.target), alt: label, loading: 'lazy' });
      a.classList.add('rp-thumb');
      a.append(img, h('span', {}, label));
    } else a.append(isUrl ? '↗ ' : '📄 ', label);
    box.append(a);
  }
  box.addEventListener('click', (e) => { markdownLinkClick(e, ide, logSent, baseDir, openMarkdown); });
  return box;
}

function renderReports(now: number): void {
  const latest = snap.reports[0];
  const badge = $('reports-badge');
  const open = latest && (latest.compile.state === 'waiting' || latest.compile.state === 'compiling');
  badge.hidden = !open;
  if (open) badge.textContent = `${latest.replies.length}/${latest.asked.filter((a) => a.delivery !== 'failed').length}`;
  const box = $('reports-view');
  box.hidden = view !== 'reports';
  if (view !== 'reports') return;
  const running = applyOrder(rows()).filter((r) => r.running && r.view);
  const tags = allTags(running);
  if (reportTag && !tags.some((t) => tagKey(t) === tagKey(reportTag))) reportTag = '';
  const round = snap.reports.find((r) => r.id === reportShown) ?? latest;
  const minute = Math.floor(now / 60_000);
  const sig = JSON.stringify([snap.reports.map((r) => [r.id, r.asked, r.compile, r.replies.map((x) => x.at), r.report?.length]), reportShown, reportTag, tags, running.length, minute]);
  if (sig === reportSig) return;
  reportSig = sig;
  const hm = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

  // Asking
  const sel = h('select', { id: 'rp-tag', 'aria-label': 'Who to ask' }, h('option', { value: '' }, 'Every running session'),
    ...tags.map((t) => h('option', { value: t }, `Tag: ${t}`))) as HTMLSelectElement;
  sel.value = reportTag;
  sel.onchange = () => { reportTag = sel.value; reportSig = ''; render(); };
  const go = h('button', { type: 'button', class: 'primary' }, 'Ask for updates') as HTMLButtonElement;
  go.onclick = async () => {
    go.disabled = true;
    const r = await ide.startReport(reportTag || null);
    if (r) { reportShown = r.id; logSent(`Status report: asked ${r.asked.length} session${r.asked.length === 1 ? '' : 's'}${r.skipped.length ? ` (${r.skipped.length} not asked)` : ''}.`); }
    reportSig = ''; render();
  };
  const head = h('div', { class: 'rp-head' },
    h('div', {}, h('h2', {}, 'Status reports'), h('p', { class: 'lead' }, 'Asks each session in the app for an update. A busy session answers when it finishes the step it is on. When every reply is in (or after 15 minutes) they are compiled into one page.')),
    h('div', { class: 'rp-ask' }, sel, go));

  // Earlier rounds
  const hist = snap.reports.length > 1 ? h('div', { class: 'rp-rounds', role: 'tablist', 'aria-label': 'Reports' }, ...snap.reports.map((r) => {
    const on = r.id === round?.id;
    const b = h('button', { type: 'button', role: 'tab', class: 'rp-round' + (on ? ' on' : ''), 'aria-selected': String(on) },
      `${new Date(r.created).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${hm(r.created)}${r.tag ? ` · ${r.tag}` : ''} · ${r.replies.length}/${r.asked.length}`);
    b.onclick = () => { reportShown = r.id === latest?.id ? null : r.id; reportSig = ''; render(); };
    return b;
  })) : null;

  if (!round) {
    box.replaceChildren(head, h('p', { class: 'empty' }, running.length ? 'No report yet. Ask for updates to start one.' : 'No session is running.'));
    return;
  }

  // State of the round
  const replied = new Map(round.replies.map((x) => [x.session_id, x]));
  const failed = round.asked.filter((a) => a.delivery === 'failed').length;
  const sending = round.asked.filter((a) => a.delivery === 'sending').length;
  const stateText = round.compile.state === 'compiling' ? 'Compiling the report…'
    : round.compile.state === 'done' ? `Compiled ${hm(round.compile.at ?? round.created)}`
    : round.compile.state === 'failed' ? `Not compiled: ${round.compile.detail ?? 'failed'}`
    : now > round.deadline ? 'Compiling soon' : `Compiles when all have replied, or at ${hm(round.deadline)}`;
  const bits = [`${round.asked.length} asked`, `${round.replies.length} replied`, sending ? `${sending} being sent` : '', failed ? `${failed} not reachable` : ''].filter(Boolean).join(' · ');
  const compile = h('button', { type: 'button' }, round.compile.state === 'done' ? 'Compile again' : 'Compile now') as HTMLButtonElement;
  compile.disabled = round.compile.state === 'compiling' || !round.replies.length;
  compile.title = round.replies.length ? 'Compile the replies that are in now' : 'No replies yet';
  compile.onclick = async () => { compile.disabled = true; await ide.compileReport(round.id); };
  const status = h('div', { class: 'rp-status' }, h('span', {}, bits), h('span', { class: 'muted' }, stateText), compile);

  const report = round.report ? h('section', { class: 'rp-report', 'aria-label': 'Compiled report' }, mdBlock(round.report, '')) : null;

  // Each session's own reply
  const cards = round.asked.map((a) => {
    const r = replied.get(a.session_id);
    const v = snap.sessions.find((s) => s.sessionId === a.session_id);
    const label = r ? `replied ${hm(r.at)}` : a.delivery === 'failed' ? 'not reachable' : a.delivery === 'sending' ? 'sending…' : 'waiting for a reply';
    const color = r ? '#4ec98a' : a.delivery === 'failed' ? '#e06c9f' : '#9ba1aa';
    const name = h('button', { type: 'button', class: 'wq-head', title: 'Open this session' }, dot(color), h('span', { class: 'wq-name' }, v ? displayName(v) : a.name), h('span', { class: 'wq-state' }, label));
    name.onclick = () => goToSession(a.session_id);
    const card = h('section', { class: 'wq-col rp-card', 'aria-label': a.name }, name);
    if (r) { card.append(mdBlock(r.text, v?.cwd ?? '')); const l = reportLinks(r.links, v?.cwd ?? ''); if (l) card.append(l); }
    else if (a.delivery === 'failed') card.append(h('p', { class: 'wq-empty', title: a.detail }, a.detail || 'The postman could not deliver the request.'));
    return card;
  });
  const skipped = round.skipped.length ? h('p', { class: 'rp-skipped muted' }, 'Not asked: ' + round.skipped.map((s) => `${s.name} (${s.why})`).join('; ')) : null;

  box.replaceChildren(head, ...[hist, status, report,
    h('h3', { class: 'wq-group' }, 'Replies'),
    cards.length ? h('div', { class: 'wq-grid rp-grid' }, ...cards) : h('p', { class: 'empty' }, 'Nobody was asked: no running session in the app.'),
    skipped].filter((x): x is HTMLElement => x !== null));
}

// ---------- Messages tab ----------
// Messages between sessions, from their transcripts (src/core/messages.ts): who to whom, when, the first line, whether it arrived
// and was read, and flags for likely misroutes.
const MSG_STATUS: Record<string, { label: string; color: string; tip: string }> = {
  failed: { label: 'Not delivered', color: '#ef6b5f', tip: 'SendMessage returned an error' },
  sending: { label: 'Sending', color: '#a3a8b0', tip: 'No result yet' },
  delivered: { label: 'Unread', color: '#f5a04a', tip: "In the receiver's inbox; it has not taken it into a turn yet" },
  read: { label: 'Read', color: '#4ec98a', tip: 'The receiver took it into a turn' },
};
const msgOpen = new Set<string>();
let msgsOnlyFlagged = localStorage.getItem('msgsOnlyFlagged') === '1';
let msgsSig = '';

// M4: act on a flagged message. Both go out through the postman (a one-shot `claude -p` that makes one SendMessage call with the
// exact text; src/main/postman.ts), so nothing is typed into anyone's input and the text says it comes from him.
const forwarded = new Map<string, string>(JSON.parse(localStorage.getItem('forwarded') ?? '[]') as [string, string][]);
const posting = new Set<string>();
function when(at: number): string { return new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); }
function firstLine(body: string): string { const l = body.split('\n').find((x) => x.trim()) ?? ''; return l.length > 90 ? l.slice(0, 89) + '…' : l; }

function msgActions(m: FeedItem): HTMLElement {
  const box = h('span', { class: 'm-acts' });
  const live = snap.sessions.filter((s) => s.address && s.status !== 'ended' && s.sessionId !== m.from.sessionId);
  // Forward to…
  const pick = h('select', { class: 'm-pick', 'aria-label': 'Forward to which session' }) as HTMLSelectElement;
  for (const s of live) {
    const o = h('option', { value: s.sessionId }, `${displayName(s)}${s.address !== displayName(s) ? ` (${s.address})` : ''}`) as HTMLOptionElement;
    if (s.sessionId === m.meantFor) o.selected = true;
    pick.append(o);
  }
  const fwd = h('button', { type: 'button', class: 'm-act' }, posting.has(`f:${m.key}`) ? 'Forwarding…' : forwarded.has(m.key) ? 'Forward again' : 'Forward');
  if (!live.length || posting.has(`f:${m.key}`)) fwd.setAttribute('disabled', '');
  fwd.onclick = async (e) => {
    e.stopPropagation();
    const target = snap.sessions.find((s) => s.sessionId === pick.value);
    if (!target?.address) return;
    const text = `[Forwarded by the user from Intern Wrangler] ${m.from.name} sent this to ${m.to.name} at ${when(m.at)}; it looks meant for you.\n\n${m.body}`;
    posting.add(`f:${m.key}`); msgsSig = ''; render();
    const r = await ide.postMessage(target.address, text);
    posting.delete(`f:${m.key}`);
    if (r.ok) { forwarded.set(m.key, target.address); localStorage.setItem('forwarded', JSON.stringify([...forwarded].slice(-300))); }
    logSent(r.ok ? `Forwarded ${m.from.name}'s message to ${target.address}.` : `Forwarding failed: ${r.detail}`);
    msgsSig = ''; render();
  };
  // Tell the sender
  const sender = m.from.sessionId ? snap.sessions.find((s) => s.sessionId === m.from.sessionId) : undefined;
  const tell = h('button', { type: 'button', class: 'm-act' }, posting.has(`t:${m.key}`) ? 'Telling…' : 'Tell the sender');
  if (!sender?.address || sender.status === 'ended' || posting.has(`t:${m.key}`)) { tell.setAttribute('disabled', ''); tell.title = 'The sender is not running'; }
  tell.onclick = async (e) => {
    e.stopPropagation();
    if (!sender?.address) return;
    const meant = m.meantFor ? snap.sessions.find((s) => s.sessionId === m.meantFor) : undefined;
    const why = m.status === 'failed' ? 'was not delivered' : m.flags.some((f) => f.endsWith('has ended')) ? 'went to a session that has ended'
      : meant ? `went to ${m.to.name} but looks meant for ${displayName(meant)}` : 'may have gone to the wrong session';
    const fw = forwarded.get(m.key);
    const after = fw ? `I forwarded it to ${fw}, so there is no need to send it again.`
      : meant?.address ? `Its address now is "${meant.address}". Look addresses up with the fleet \`who\` tool right before sending.`
      : 'Look the address up with the fleet `who` tool right before sending.';
    const text = `[From the user, via Intern Wrangler] Your message to ${m.to.name} at ${when(m.at)} ("${firstLine(m.body)}") ${why}. ${after}`;
    posting.add(`t:${m.key}`); msgsSig = ''; render();
    const r = await ide.postMessage(sender.address, text);
    posting.delete(`t:${m.key}`);
    logSent(r.ok ? `Told ${sender.address} about its message.` : `Telling the sender failed: ${r.detail}`);
    msgsSig = ''; render();
  };
  for (const el of [pick, fwd, tell]) el.addEventListener('click', (e) => e.stopPropagation());
  // Ignore: the flag is dealt with; the row stays, marked, with Undo (stored per message in ~/.claude/fleet/ignored/).
  const ign = h('button', { type: 'button', class: 'm-act', title: 'Already dealt with: stop counting it as flagged' }, 'Ignore');
  ign.onclick = (e) => { e.stopPropagation(); void ide.ignoreMessage(m.key, true); };
  box.append(h('span', { class: 'm-acts-label' }, 'Forward to'), pick, fwd, tell, ign);
  return box;
}

function ignoredMark(m: FeedItem): HTMLElement {
  const undo = h('button', { type: 'button', class: 'm-act' }, 'Undo');
  undo.onclick = (e) => { e.stopPropagation(); void ide.ignoreMessage(m.key, false); };
  return h('span', { class: 'm-acts' }, h('span', { class: 'm-ignored' }, 'ignored'), undo);
}

function renderMessages(now: number): void {
  const flagged = snap.messages.filter((m) => m.flags.length && !m.ignored);
  const badge = $('msgs-badge');
  badge.hidden = flagged.length === 0;
  badge.textContent = `${flagged.length} flagged`;
  const box = $('msgs-view');
  box.hidden = view !== 'msgs';
  if (view !== 'msgs') return;
  const list = msgsOnlyFlagged ? flagged : snap.messages;
  const sig = JSON.stringify([list.map((m) => [m.key, m.status, m.flags, !!m.ignored, msgOpen.has(m.key)]), msgsOnlyFlagged, Math.floor(now / 30_000), [...posting], snap.sessions.map((s) => [s.address, s.status])]);
  if (sig === msgsSig) return;
  msgsSig = sig;
  const only = h('input', { type: 'checkbox', id: 'msgs-only' }) as HTMLInputElement;
  only.checked = msgsOnlyFlagged;
  only.onchange = () => { msgsOnlyFlagged = only.checked; localStorage.setItem('msgsOnlyFlagged', only.checked ? '1' : '0'); render(); };
  const nameEl = (p: { sessionId: string | null; name: string }) => {
    const s = p.sessionId ? snap.sessions.find((x) => x.sessionId === p.sessionId) : undefined;
    const b = h('button', { type: 'button', class: 'm-who', title: s ? `${displayName(s)} (${s.project})` : 'Not a session the app lists' }, p.name);
    if (p.sessionId) b.onclick = (e) => { e.stopPropagation(); goToSession(p.sessionId!); };
    else b.setAttribute('disabled', '');
    return b;
  };
  const rowsEl = list.map((m) => {
    const st = MSG_STATUS[m.status];
    const chipEl = h('span', { class: 'm-status', title: st.tip }, st.label);
    chipEl.style.color = st.color; chipEl.style.borderColor = st.color;
    const first = m.body.split('\n').find((l) => l.trim()) ?? '';
    const open = msgOpen.has(m.key);
    const row = h('div', { class: 'm-row' + (m.flags.length && !m.ignored ? ' flagged' : '') + (m.ignored ? ' ignored' : ''), role: 'button', tabindex: '0', 'aria-expanded': String(open) },
      h('div', { class: 'm-top' },
        h('span', { class: 'm-time', title: new Date(m.at).toLocaleString() }, ago(m.at, now)),
        nameEl(m.from), h('span', { class: 'm-arrow' }, '→'), nameEl(m.to), chipEl,
        h('span', { class: 'm-first' }, first)),
      m.flags.length ? h('div', { class: 'm-flags' }, ...m.flags.map((f) => h('span', { class: 'm-flag' }, f)), m.ignored ? ignoredMark(m) : msgActions(m)) : null,
      open ? h('div', { class: 'm-body' }, ...linkifyText(m.body, links, null, logSent)) : null);
    const toggle = () => { if (open) msgOpen.delete(m.key); else msgOpen.add(m.key); msgsSig = ''; render(); };
    row.onclick = (e) => { if (!(e.target as HTMLElement).closest('a, button')) toggle(); };
    row.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } };
    return row;
  });
  box.replaceChildren(
    h('div', {}, h('h2', {}, 'Messages between sessions'),
      h('p', { class: 'lead' }, 'From the sessions\' transcripts: SendMessage calls and the messages they received. Click one for the whole text.')),
    h('label', { class: 'm-only', for: 'msgs-only' }, only, ` Only flagged (${flagged.length})`),
    list.length ? h('div', { class: 'm-list' }, ...rowsEl) : h('p', { class: 'empty' }, msgsOnlyFlagged ? 'Nothing looks misrouted.' : 'No messages yet.'));
}

function renderQueue(now: number): void {
  const blockedN = snap.chains.filter((c) => c.verdict !== 'moving').length;
  const badge = $('queue-badge');
  badge.hidden = blockedN === 0;
  badge.textContent = `${blockedN} blocked`;
  for (const v of ['work', 'queue', 'msgs', 'work-q', 'sprint', 'reports'] as const) {
    $(`view-${v}`).classList.toggle('on', view === v);
    $(`view-${v}`).setAttribute('aria-selected', String(view === v));
  }
  $('work-view').hidden = view !== 'work';
  renderMessages(now);
  renderWorkQueue();
  renderSprint();
  renderReports(now);
  const q = $('queue-view');
  q.hidden = view !== 'queue';
  if (view !== 'queue') return;

  const held = snap.resources.filter((r) => r.holderId).length;
  const sum = h('div', { class: 'q-sum' },
    ...[[String(blockedN), 'blocked', '#e06c9f'], [String(snap.chains.length - blockedN), 'waiting and moving', '#4ec98a'],
      [`${held} of ${snap.resources.length}`, 'resources in use', '#2a9d8f']].map(([n, l, c]) => {
      const s = h('strong', {}, n); s.style.color = c;
      return h('div', {}, s, h('span', {}, l));
    }));

  const nameFor = (id: string | null, fallback: string) => {
    const s = id ? snap.sessions.find((x) => x.sessionId === id) : undefined;
    return s ? displayName(s) : fallback;
  };
  const chains = snap.chains.map((c) => {
    const v = VERDICT[c.verdict];
    const rootName = nameFor(c.root, 'it');
    const box = h('div', { class: 'chain' });
    box.style.boxShadow = `inset 4px 0 0 ${v.color}`;
    for (const st of c.steps) {
      if (st.edge) box.append(h('span', { class: 'edge' }, `→ ${st.edge} →`));
      if (st.kind === 'session') {
        const s = snap.sessions.find((x) => x.sessionId === st.id);
        const meta = STATES[s?.status ?? st.status] ?? STATES.finished;
        box.append(chip(s ? displayName(s) : st.name, meta.color, meta.label));
      } else if (st.kind === 'job') box.append(chip(st.what, '#2a9d8f', 'background job'));
      else box.append(chip(st.name, '#9ba1aa', 'not found'));
    }
    const end = h('span', { class: 'end' }, h('span', { class: 'muted', style: 'font-size:12px' }, `waiting ${ago(c.since, now)}`));
    const verdict = h('strong', { style: 'font-size:13px' }, v.text(rootName)); verdict.style.color = v.color;
    end.append(verdict);
    if (c.verdict !== 'moving' && c.root) {
      const b = h('button', { type: 'button' }, c.verdict === 'you' ? 'Answer it' : `Open ${rootName}`);
      b.style.background = v.color;
      b.onclick = () => goToSession(c.root!);
      end.append(b);
    }
    box.append(end);
    return box;
  });

  const cards = snap.resources.map((r) => {
    const card = h('article', { class: 'res' + (r.stuck ? ' stuck' : '') }, h('div', {}, h('h3', {}, r.key)));
    if (r.holderId) {
      const hs = snap.sessions.find((x) => x.sessionId === r.holderId);
      const meta = STATES[hs?.status ?? 'finished'] ?? STATES.finished;
      const lab = h('span', { style: 'font-size:12px' }, meta.label); lab.style.color = meta.color;
      card.append(h('div', { class: 'held' }, h('span', { class: 'cap' }, 'Held by'),
        h('span', { style: 'display:flex;align-items:center;gap:8px' }, dot(meta.color), h('span', { class: 'mono' }, nameFor(r.holderId, r.holderId.slice(0, 8))), lab,
          h('span', { class: 'muted', style: 'margin-left:auto;font-size:12px' }, ago(r.since, now))),
        h('span', { style: 'font-size:13px;color:#c9ccd1' }, r.doing || '')));
    } else card.append(h('div', { class: 'free-box' }, 'Free'));
    if (r.stuck) {
      card.append(h('p', { class: 'stuck-note' }, `Everyone in this line is stuck until ${nameFor(r.holderId, 'the holder')} moves.`));
      const free = h('button', { type: 'button', class: 'free', title: 'Take it from the holder and give it to the next in line' }, 'Free it for the next in line');
      free.style.background = '#e06c9f';
      free.onclick = async () => { await ide.freeResource(r.key); logSent(`You freed ${r.key}.`); };
      card.append(free);
    }
    const line = h('div', { style: 'display:flex;flex-direction:column;gap:6px' }, h('span', { class: 'cap' }, 'In line'));
    if (!r.queue.length) line.append(h('span', { class: 'muted', style: 'font-size:13px' }, 'No one waiting'));
    for (const w of r.queue) {
      const s = snap.sessions.find((x) => x.sessionId === w.id);
      line.append(h('div', { class: 'line' }, h('span', { class: 'pos' }, `${w.pos}.`), dot(STATES[s?.status ?? 'other']?.color ?? '#2a9d8f'),
        h('span', { class: 'mono' }, nameFor(w.id, w.name)), h('span', { style: 'color:#aeb3bb' }, w.wants),
        h('span', { class: 'muted', style: 'margin-left:auto;font-size:12px' }, ago(w.since, now))));
    }
    card.append(line);
    return card;
  });

  // The builder limit: how many builds run at once, the line, and the finished builds waiting on his review.
  const b = snap.builders;
  const bRunning = b.jobs.filter((j) => j.state === 'running');
  const bReview = b.jobs.filter((j) => j.state === 'review');
  const bLine = b.line.map((id) => b.jobs.find((j) => j.id === id)).filter((j): j is NonNullable<typeof j> => !!j);
  const reviewsFull = b.review_limit !== null && bReview.length >= b.review_limit;
  const small = (label: string, title: string, fn: () => unknown) => {
    const x = h('button', { type: 'button', class: 'b-btn', title }, label);
    x.onclick = async () => { await fn(); };
    return x;
  };
  const stepper = (label: string, value: string, down: () => unknown, up: () => unknown, extra?: HTMLElement) =>
    h('div', { class: 'b-step' }, h('span', { class: 'cap' }, label), small('−', `Lower ${label.toLowerCase()}`, down), h('strong', {}, value), small('+', `Raise ${label.toLowerCase()}`, up), extra ?? null);
  const jobRow = (j: (typeof b.jobs)[number], lead: string, when: number, ...acts: HTMLElement[]) => {
    const s = snap.sessions.find((x) => x.sessionId === j.session_id);
    return h('div', { class: 'line' }, h('span', { class: 'pos' }, lead), dot(STATES[s?.status ?? 'other']?.color ?? '#2a9d8f'),
      h('span', { class: 'mono' }, nameFor(j.session_id, j.session_id.slice(0, 8))), h('span', { style: 'color:#aeb3bb' }, j.what),
      j.priority && j.state === 'queued' ? h('span', { class: 'b-pri', title: j.reason ?? '' }, j.reason ? `priority: ${j.reason}` : 'priority') : null,
      h('span', { class: 'muted', style: 'margin-left:auto;font-size:12px;white-space:nowrap' }, ago(when, now)), ...acts);
  };
  const group = (cap: string, empty: string, rows: HTMLElement[]) =>
    h('div', { style: 'display:flex;flex-direction:column;gap:6px' }, h('span', { class: 'cap' }, cap), ...(rows.length ? rows : [h('span', { class: 'muted', style: 'font-size:13px' }, empty)]));
  const buildersCard = h('article', { class: 'res builders' + (reviewsFull ? ' stuck' : '') },
    h('div', { class: 'b-head' }, h('h3', {}, 'Builders'), h('span', { class: 'muted' }, `${bRunning.length} of ${b.limit} running`),
      stepper('Limit', String(b.limit), () => ide.setBuilders({ limit: Math.max(0, b.limit - 1) }), () => ide.setBuilders({ limit: b.limit + 1 })),
      stepper('Review backlog', b.review_limit === null ? 'off' : String(b.review_limit),
        () => ide.setBuilders({ review_limit: b.review_limit === null ? 8 : Math.max(1, b.review_limit - 1) }),
        () => ide.setBuilders({ review_limit: b.review_limit === null ? 8 : b.review_limit + 1 }),
        small(b.review_limit === null ? 'Turn on' : 'Turn off', 'With the backlog off, builds keep starting however many wait on your review', () => ide.setBuilders({ review_limit: b.review_limit === null ? 8 : null }))),
      stepper('Per session', b.session_limit == null ? 'off' : String(b.session_limit),
        () => ide.setBuilders({ session_limit: b.session_limit == null ? Math.max(1, b.limit - 1) : Math.max(1, b.session_limit - 1) }),
        () => ide.setBuilders({ session_limit: b.session_limit == null ? Math.max(1, b.limit - 1) : b.session_limit + 1 }),
        small(b.session_limit == null ? 'Turn on' : 'Turn off', 'The most builds one session may run at once; off = only the overall limit counts', () => ide.setBuilders({ session_limit: b.session_limit == null ? Math.max(1, b.limit - 1) : null })))),
    reviewsFull ? h('p', { class: 'stuck-note' }, `New builds are paused: ${bReview.length} finished builds wait on your review (backlog ${b.review_limit}). Review some, raise the backlog or turn it off.`) : null,
    group('Running', 'No build running', bRunning.map((j) => jobRow(j, '', j.started ?? j.queued,
      small('Free', 'Take this slot back (the build is stuck or gone)', async () => { await ide.cancelBuild(j.id); logSent(`You freed the builder slot of "${j.what}".`); })))),
    group('In line', 'No build waiting', bLine.map((j, i) => jobRow(j, `${i + 1}.`, j.queued,
      ...(b.session_limit != null && bRunning.filter((x) => x.session_id === j.session_id).length >= b.session_limit
        ? [h('span', { class: 'muted', style: 'font-size:12px;white-space:nowrap', title: 'Its session already runs as many builds as one session may' }, 'session at its cap')] : []),
      ...(j.priority ? [] : [small('To front', 'Start this build next', () => ide.bumpBuild(j.id))]),
      small('Remove', 'Take it out of the line', async () => { await ide.cancelBuild(j.id); logSent(`You removed "${j.what}" from the builder line.`); })))),
    group('Waiting on your review', 'Nothing to review', bReview.map((j) => jobRow(j, '', j.finished ?? j.queued,
      ...(j.page ? [small('Open page', j.page, () => (/^https?:/i.test(j.page!) ? ide.openUrl(j.page!) : ide.openPath(j.page!)))] : []),
      small('Reviewed', 'Take it off the backlog (the question stays in your list until closed)', () => ide.cancelBuild(j.id))))));

  // Keep awake (src/fleet/awake.ts): every session keeping the PC awake; the last to leave puts his sleep settings back.
  const aw = snap.awake;
  const timers = (t: NonNullable<typeof aw.saved>) => {
    const d = (x: number) => (x === 0 ? 'never' : x % 3600 === 0 ? `${x / 3600} h` : `${Math.round(x / 60)} min`);
    return `sleep after ${d(t.standby_ac)}, hibernate after ${d(t.hibernate_ac)}`;
  };
  const awakeCard = h('article', { class: 'res builders' },
    h('div', { class: 'b-head' }, h('h3', {}, 'Keep awake'),
      h('span', { class: 'muted' }, aw.holders.length ? `Sleep is off: ${aw.holders.length} session${aw.holders.length === 1 ? '' : 's'} keep${aw.holders.length === 1 ? 's' : ''} the PC awake` : 'Nobody: your sleep settings are in use'),
      aw.saved ? small('Restore sleep now', 'Take everyone off the list and put your sleep settings back', async () => { await ide.releaseAwake(null); logSent('You restored the sleep settings.'); }) : null),
    aw.saved ? h('p', { class: 'muted', style: 'font-size:13px;margin:0' }, `Your settings, put back when the last one leaves: ${timers(aw.saved)} (plugged in).`) : null,
    group('Keeping it awake', 'No session', aw.holders.map((x) => {
      const s = snap.sessions.find((y) => y.sessionId === x.session_id);
      return h('div', { class: 'line' }, dot(STATES[s?.status ?? 'other']?.color ?? '#2a9d8f'),
        h('span', { class: 'mono' }, nameFor(x.session_id, x.session_id.slice(0, 8))), h('span', { style: 'color:#aeb3bb' }, x.why),
        h('span', { class: 'muted', style: 'margin-left:auto;font-size:12px;white-space:nowrap' }, ago(x.since, now)),
        small('Remove', 'Take this session off the list (the last one off restores sleep)', async () => { await ide.releaseAwake(x.session_id); logSent(`You took ${nameFor(x.session_id, 'a session')} off the keep-awake list.`); }));
    })));

  q.replaceChildren(sum,
    h('section', { 'aria-label': 'Waiting chains', style: 'display:flex;flex-direction:column;gap:10px' },
      h('div', {}, h('h2', {}, 'Who is waiting on whom'), h('p', { class: 'lead' }, 'Each waiting agent, followed to the end of its line. Blocked lines come first.')),
      ...(chains.length ? chains : [h('div', { class: 'empty-big' }, 'No session is waiting on another session or a resource.')])),
    h('section', { 'aria-label': 'Resources', style: 'display:flex;flex-direction:column;gap:10px' },
      h('div', {}, h('h2', {}, 'Resources'), h('p', { class: 'lead' }, 'The builder limit, who keeps the PC awake, and things only one agent can use at a time: who has it, and who is in line.')),
      buildersCard,
      awakeCard,
      cards.length ? h('div', { class: 'res-grid' }, ...cards) : h('div', { class: 'empty-big' }, 'No resource has been locked yet.')));
}

// ---------- resume the tabs that were open last time ----------
async function offerPreviousTabs(list?: { sessionId: string; cwd: string }[], why = 'open when the app last closed'): Promise<void> {
  const prev = (list ?? await ide.previousTabs()).filter((p) => !tabBySession(p.sessionId) || !tabBySession(p.sessionId)!.alive);
  if (!prev.length) return;
  const banner = $('banner');
  const names = prev.map((p) => { const s = snap.sessions.find((x) => x.sessionId === p.sessionId); return s ? displayName(s) : shortPath(p.cwd); });
  const yes = h('button', { type: 'button', class: 'primary' }, prev.length === 1 ? 'Resume it' : `Resume all ${prev.length}`);
  const no = h('button', { type: 'button' }, 'No thanks');
  yes.onclick = async () => { banner.hidden = true; for (const p of prev) await resumeTab(p.sessionId, p.cwd); };
  no.onclick = () => { banner.hidden = true; };
  banner.replaceChildren(h('span', {}, `${prev.length === 1 ? 'A session was' : `${prev.length} sessions were`} ${why}: ${names.join(', ')}.`), yes, no);
  banner.hidden = false;
}

// ---------- session host update ----------
function renderHostUpdate(u: { waitingFor: string[]; live: number } | null): void {
  const b = $('host-banner');
  if (!u) { b.hidden = true; return; }
  const msg = u.waitingFor.length
    ? `Session host update waiting for ${u.waitingFor.length} session${u.waitingFor.length === 1 ? '' : 's'} to go idle: ${u.waitingFor.join(', ')}. Idle sessions are resumed after it.`
    : `Session host update: applying now (all ${u.live} sessions idle).`;
  b.replaceChildren(h('span', {}, msg)); // no 'Update now' button: never forced (his ruling 2026-12-09)
  b.hidden = false;
}

// ---------- wiring ----------
async function main(): Promise<void> {
  initTabStrip();
  // Stutter marker: the header button, or Ctrl+Alt+M from anywhere (the main process writes the line and tells us).
  let markTimer = 0;
  const markBtn = $('mark-stutter');
  ide.onStutterMarked((r) => {
    markBtn.textContent = r.ok ? `Marked ${new Date(r.at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' }).toLowerCase()}` : 'Mark failed';
    markBtn.classList.toggle('marked', r.ok);
    if (!r.ok) logSent(`Could not write the stutter mark to ${r.file}: ${r.error}`);
    clearTimeout(markTimer);
    markTimer = window.setTimeout(() => { markBtn.textContent = 'Mark stutter'; markBtn.classList.remove('marked'); }, 4000);
  });
  markBtn.onclick = () => { void ide.markStutter(); };
  document.documentElement.style.setProperty('--term-bg', TERMINAL_THEME.background ?? '#1e1f22');
  await loadTerminalFont();
  defaults = await ide.defaults();
  const form = $<HTMLFormElement>('new-form');
  const input = $<HTMLInputElement>('new-cwd');
  const recent = $('recent');
  const closeForm = () => { form.hidden = true; recent.hidden = true; };
  $('new-tab').onclick = () => {
    if (!form.hidden) { closeForm(); return; }
    form.hidden = false; recent.hidden = false; renderRecent();
    input.value = defaults.cwd; input.focus(); input.select();
  };
  $('new-cancel').onclick = closeForm;
  $('new-browse').onclick = async () => { const p = await ide.pickFolder(input.value.trim() || defaults.cwd); if (p) input.value = p; };
  form.onsubmit = (e) => { e.preventDefault(); closeForm(); void newTab(input.value.trim()); };
  setupSplitter();
  $('view-work').onclick = () => { view = 'work'; render(); };
  $('view-queue').onclick = () => { view = 'queue'; render(); };
  $('view-msgs').onclick = () => { view = 'msgs'; render(); };
  $('view-work-q').onclick = () => { view = 'work-q'; render(); };
  $('view-sprint').onclick = () => { view = 'sprint'; render(); };
  void ide.sprintMirror().then((v) => { mirror = v; render(); });
  ide.onSprintMirror((v) => { mirror = v; render(); });
  $('view-reports').onclick = () => { view = 'reports'; render(); };

  /** After /clear a tab runs a new session: follow it, so the old id is no longer shown as the tab's. */
  const followClears = () => { for (const t of tabs.values()) t.sessionId = currentSession(snap.successors ?? {}, t.spawnId); };
  ide.onSnapshot((s) => { snap = s; followClears(); render(); if (!recent.hidden) renderRecent(); autoNameSessions(); syncNames(); });
  setInterval(syncNames, 3000); // an idle moment can come without a new snapshot (he clears his draft)
  ide.onLog((line) => logSent(line));
  ide.onOpenTicket((sid) => { openTicket = ticketKeyOf(sid); showSession(sid); });
  const first = await ide.fleet();
  if (first) snap = first;
  render();
  // Sessions keep running in the session host while the window is closed or reloaded: show them again.
  ide.onHostTabs((list) => {
    for (const tab of list) {
      const t = tabs.get(tab.id);
      if (t) { if (t.alive !== tab.alive) { t.alive = tab.alive; render(); } } else void attachTab(tab);
    }
  });
  ide.onHostRestarted((lost) => { void offerPreviousTabs(lost, 'ended because the session host stopped'); });
  ide.onHostUpdate((u) => renderHostUpdate(u));
  for (const tab of await ide.hostTabs()) await attachTab(tab);
  void offerPreviousTabs();
  setInterval(render, 15_000); // "since" labels; the stalled clock is moved by the watcher's rescan
}

// Hooks for automated checks (dev control port).
window.__dev = {
  newTab: async (cwd: string | null, extraArgs: string[]) => newTab(cwd, extraArgs),
  renderers: () => [...tabs.values()].map((t) => ({ id: t.id, renderer: t.renderer, gl: !!t.gl, hidden: t.pane.hidden, cols: t.term.cols, rows: t.term.rows })),
  screenText: (id: string) => {
    const t = tabs.get(id); if (!t) return null;
    const b = t.term.buffer.active; const out: string[] = [];
    for (let i = 0; i < t.term.rows; i++) out.push(b.getLine(b.viewportY + i)?.translateToString(true) ?? '');
    return out.join('\n');
  },
  focus: (id: string) => tabs.get(id)?.term.focus(),
  openMd: (abs: string) => openMarkdown(abs),
  mdHtml: () => viewer?.el.querySelector('.md-body')?.innerHTML ?? null,
  readings: (id: string, y: number) => { const t = tabs.get(id); return t ? readingsForRow(t.term, y).map((r) => r.text) : null; },
  /** Click the link on buffer row y whose text includes `text` (as a plain or Ctrl click). */
  clickLink: async (id: string, y: number, text: string, ctrl = false) => {
    const t = tabs.get(id); if (!t) return 'no tab';
    const ls = await new Promise<import('@xterm/xterm').ILink[] | undefined>((r) => linksForRow(t.term, links, () => t.cwd, logSent, y, r));
    const l = ls?.find((x) => x.text.includes(text)); if (!l) return 'no link';
    l.activate(new MouseEvent('click', { button: 0, ctrlKey: ctrl }), l.text);
    return 'clicked';
  },
  /** Links on every row of a tab's buffer that has any: [{row, text, range}] */
  links: async (id: string) => {
    const t = tabs.get(id); if (!t) return null;
    const out: unknown[] = [];
    for (let y = 1; y <= t.term.buffer.active.length; y++) {
      const ls = await new Promise<import('@xterm/xterm').ILink[] | undefined>((r) => linksForRow(t.term, ide, () => t.cwd, logSent, y, r));
      for (const l of ls ?? []) out.push({ row: y, text: l.text, range: l.range });
    }
    return out;
  },
  cellAttrs: (id: string, text: string) => {
    const t = tabs.get(id); if (!t) return null;
    const b = t.term.buffer.active;
    for (let y = b.length - 1; y >= 0; y--) {
      const line = b.getLine(y); if (!line || !line.translateToString(true).includes(text)) continue;
      const out: unknown[] = [];
      for (let x = 0; x < Math.min(line.length, 30); x++) { const c = line.getCell(x)!; out.push([c.getChars(), c.isDim(), c.isItalic(), c.getFgColorMode(), c.getFgColor(), c.isInverse()]); }
      return out;
    }
    return null;
  },
};

void main();
