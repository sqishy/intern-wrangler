// Renderer: Status column, terminal tabs (xterm.js + WebGL), question pane (read-only for now), Waiting on you.
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import type { Snapshot, SessionView } from '../core/fleetWatcher';
import type { Ticket } from '../core/transcript';
import { formatContext, formatReset, type ContextUse, type Level } from '../core/usage';

interface HostedTab { id: string; sessionId: string; cwd: string; pid: number; alive: boolean }
interface IdeApi {
  defaults(): Promise<{ cwd: string; renderer: string }>;
  pickFolder(): Promise<string | null>;
  fleet(): Promise<Snapshot | null>;
  onSnapshot(cb: (s: Snapshot) => void): () => void;
  onOpenTicket(cb: (sessionId: string) => void): () => void;
  spawn(o: { cwd?: string; resume?: string; cols?: number; rows?: number; extraArgs?: string[] }): Promise<HostedTab>;
  write(id: string, data: string): void;
  resize(id: string, cols: number, rows: number): void;
  kill(id: string): void;
  onData(cb: (id: string, data: string) => void): () => void;
  onExit(cb: (id: string, code: number) => void): () => void;
  log(msg: string): void;
}
declare global { interface Window { ide: IdeApi; __dev: unknown } }
const ide = window.ide;

const STATES: Record<string, { label: string; color: string }> = {
  you: { label: 'Waiting on you', color: '#f5a04a' },
  working: { label: 'Working', color: '#4ec98a' },
  stalled: { label: 'Stalled', color: '#ef6b5f' },
  finished: { label: 'Finished', color: '#a3a8b0' },
  ended: { label: 'Ended', color: '#5f646c' },
  starting: { label: 'Starting', color: '#6aa8f0' },
  exited: { label: 'Exited', color: '#5f646c' },
};
const SUMMARY_ORDER = ['you', 'working', 'stalled', 'finished'];

// ---------- state ----------
interface Tab { id: string; sessionId: string; cwd: string; alive: boolean; term: Terminal; fit: FitAddon; pane: HTMLDivElement; renderer: 'webgl' | 'dom' }
const tabs = new Map<string, Tab>();
let snap: Snapshot = { at: Date.now(), sessions: [], tickets: [], limits: [] };
let selected: { kind: 'tab'; id: string } | { kind: 'external'; sessionId: string } | null = null;
let openTicket: string | null = null; // sessionId of the ticket shown in the question pane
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
const LEVEL_COLOR: Record<Level, string> = { normal: '#d4d7dc', amber: '#f5a04a', red: '#ef6b5f' };
function kOrM(n: number): string { return n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : `${Math.round(n / 1000)}k`; }
/** "context 22% used (220k of 1M)" / "context 57k tokens (window unknown)" */
function contextTip(c: ContextUse | null | undefined): string {
  if (!c) return 'context: no figure yet';
  const src = c.source === 'statusline' ? 'from the status line' : 'from the transcript';
  return c.pct != null && c.window ? `context ${Math.round(c.pct)}% used (${kOrM(c.tokens)} of ${kOrM(c.window)}, ${src})`
    : `context ${kOrM(c.tokens)} tokens (window unknown, ${src})`;
}

// ---------- terminals ----------
function createTerminal(tab: HostedTab): Tab {
  const pane = h('div', { class: 'term-pane' }) as HTMLDivElement;
  $('term-host').append(pane);
  const term = new Terminal({
    fontFamily: "'JetBrains Mono', 'Cascadia Mono', Consolas, monospace",
    fontSize: 14, lineHeight: 1.0, cursorBlink: false, scrollback: 5000, allowProposedApi: true,
    theme: { background: '#101113', foreground: '#e6e8eb', cursor: '#e6e8eb', selectionBackground: '#2b3b55' },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(pane);
  let renderer: 'webgl' | 'dom' = 'dom';
  if (defaults.renderer === 'webgl') {
    try {
      const gl = new WebglAddon();
      gl.onContextLoss(() => { gl.dispose(); t.renderer = 'dom'; ide.log(`[term] ${tab.id}: WebGL context lost, DOM renderer now`); });
      term.loadAddon(gl);
      renderer = 'webgl';
    } catch (e) {
      ide.log(`[term] ${tab.id}: WebGL failed (${e}); DOM renderer`);
    }
  }
  ide.log(`[term] ${tab.id}: renderer active: ${renderer}`);
  const t: Tab = { id: tab.id, sessionId: tab.sessionId, cwd: tab.cwd, alive: true, term, fit, pane, renderer };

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

ide.onData((id, data) => tabs.get(id)?.term.write(data));
ide.onExit((id, code) => {
  const t = tabs.get(id);
  if (!t) return;
  t.alive = false;
  t.term.write(`\r\n\x1b[90m[claude exited with code ${code}]\x1b[0m\r\n`);
  render();
});

async function newTab(cwd: string | null, extraArgs: string[] = []): Promise<HostedTab> {
  const tab = await ide.spawn({ cwd: cwd || defaults.cwd, cols: 120, rows: 36, extraArgs });
  const t = createTerminal(tab);
  select({ kind: 'tab', id: t.id });
  return tab;
}

function closeTab(id: string): void {
  const t = tabs.get(id);
  if (!t) return;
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

function select(s: typeof selected): void {
  selected = s;
  render();
  if (s?.kind === 'tab') {
    const t = tabs.get(s.id);
    if (t) requestAnimationFrame(() => { try { t.fit.fit(); } catch { /* */ } t.term.focus(); });
  }
}

// ---------- render ----------
interface Row { key: string; name: string; status: string; since: number; detail: string; hosted: Tab | null; view: SessionView | null }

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
    else if (s.interrupted) detail = 'Interrupted by you';
    else detail = (s.lastAssistantText ?? s.lastPrompt ?? '').split('\n').find((l) => l.trim()) ?? '';
    out.push({ key: s.sessionId, name: displayName(s), status, since: status === 'you' || status === 'finished' ? s.phaseSince || s.lastActivity : s.lastActivity, detail, hosted, view: s });
  }
  for (const t of tabs.values()) {
    if (seen.has(t.sessionId)) continue;
    out.push({ key: t.sessionId, name: shortPath(t.cwd), status: t.alive ? 'starting' : 'exited', since: Date.now(), detail: 'No prompt yet', hosted: t, view: null });
  }
  return out;
}
function shortPath(p: string): string { return p.split(/[\\/]/).filter(Boolean).pop() ?? p; }

function render(): void {
  const now = Date.now();
  const all = rows();
  $('session-count').textContent = `${all.length} sessions`;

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
  list.replaceChildren(...all.map((r) => {
    const st = STATES[r.status];
    const sel = (selected?.kind === 'tab' && r.hosted?.id === selected.id) || (selected?.kind === 'external' && selected.sessionId === r.key);
    const name = h('span', { class: 'row-name', title: r.view?.cwd ?? r.hosted?.cwd ?? '' }, r.name);
    const tag = r.hosted ? null : h('span', { class: 'row-tag', title: 'Started outside the app: read-only' }, 'read-only');
    const label = h('span', { class: 'row-label' }, st.label);
    label.style.color = st.color;
    const c = r.view?.context;
    if (c) {
      const pct = h('span', { style: 'font-weight:500' }, ` (${formatContext(c)})`);
      pct.style.color = LEVEL_COLOR[r.view!.contextLevel];
      label.append(pct);
    }
    label.title = contextTip(c);
    const b = h('button', { type: 'button', class: 'row' + (sel ? ' sel' : ''), 'aria-pressed': String(sel) },
      dot(st.color),
      h('span', { class: 'row-body' },
        h('span', { class: 'row-top' }, h('span', { style: 'display:flex;min-width:0;align-items:baseline' }, name, tag), h('span', { class: 'row-since' }, ago(r.since, now))),
        label,
        h('span', { class: 'row-detail' }, r.detail)));
    b.onclick = () => r.hosted ? select({ kind: 'tab', id: r.hosted.id }) : select({ kind: 'external', sessionId: r.key });
    return b;
  }));
  if (!all.length) list.append(h('p', { class: 'empty' }, 'No sessions active in the last 24 hours.'));

  // tab strip
  const strip = $('tab-strip');
  strip.replaceChildren(...[...tabs.values()].map((t) => {
    const r = all.find((x) => x.hosted === t);
    const st = STATES[r?.status ?? 'starting'];
    const sel = selected?.kind === 'tab' && selected.id === t.id;
    const x = h('button', { type: 'button', class: 'x', 'aria-label': 'Close tab', title: 'Close tab (ends the session)' }, '×');
    x.onclick = (e) => { e.stopPropagation(); closeTab(t.id); };
    const tip = `${r?.name ?? shortPath(t.cwd)}: ${st.label}, ${contextTip(r?.view?.context)}`;
    const b = h('button', { type: 'button', role: 'tab', class: 'tab' + (sel ? ' sel' : ''), 'aria-selected': String(sel), 'aria-label': `${r?.name ?? t.id}, ${st.label.toLowerCase()}`, title: tip },
      dot(st.color), r?.name ?? shortPath(t.cwd), r?.status === 'you' ? h('span', { class: 'q', 'aria-hidden': 'true' }, '?') : null, x);
    b.onclick = () => select({ kind: 'tab', id: t.id });
    return b;
  }));

  // terminal area: hosted terminal or read-only view
  const ro = $('readonly');
  for (const t of tabs.values()) t.pane.hidden = !(selected?.kind === 'tab' && selected.id === t.id);
  const sel = selected;
  const cur = sel?.kind === 'tab' ? all.find((r) => r.hosted?.id === sel.id) : sel ? all.find((r) => r.key === sel.sessionId) : undefined;
  const bar = $('cur-bar');
  if (cur) {
    const st = STATES[cur.status];
    const lab = h('strong', {}, st.label); lab.style.color = st.color;
    bar.replaceChildren(h('span', { style: 'display:flex;align-items:center;gap:6px' }, dot(st.color), lab),
      h('span', { class: 'mono' }, cur.view?.cwd ?? cur.hosted?.cwd ?? ''),
      h('span', {}, cur.hosted ? `hosted · ${cur.hosted.renderer}` : 'started outside the app: read-only'));
  } else bar.replaceChildren(h('span', { class: 'muted' }, 'Press + to start claude in a folder.'));
  if (selected?.kind === 'external' && cur?.view) {
    ro.hidden = false;
    ro.replaceChildren(...[
      h('p', { class: 'note' }, 'This session runs outside the app, so it is shown read-only from its transcript. Resuming it here comes in build step 2.'),
      cur.view.lastPrompt ? h('div', { class: 'prompt' }, '> ' + cur.view.lastPrompt.slice(0, 2000)) : null,
      cur.view.lastAssistantText ? h('div', { class: 'said' }, cur.view.lastAssistantText.slice(-6000)) : null].filter((x): x is HTMLElement => x !== null));
  } else ro.hidden = true;

  renderWaiting(now);
}

function renderWaiting(now: number): void {
  const list = $('waiting-list');
  $('inbox-count').textContent = String(snap.tickets.length);
  if (openTicket && !snap.tickets.some((t) => t.sessionId === openTicket)) openTicket = null;
  if (!openTicket && snap.tickets.length) openTicket = snap.tickets[0].sessionId;
  const nameOf = (sid: string) => { const s = snap.sessions.find((x) => x.sessionId === sid); return s ? displayName(s) : sid.slice(0, 8); };
  list.replaceChildren(...snap.tickets.map((t) => {
    const sel = t.sessionId === openTicket;
    const b = h('button', { type: 'button', class: 'row' + (sel ? ' sel' : ''), 'aria-pressed': String(sel) },
      dot(STATES.you.color),
      h('span', { class: 'row-body' },
        h('span', { class: 'row-top' }, h('span', { class: 'row-name' }, nameOf(t.sessionId)), h('span', { class: 'row-since' }, ago(t.since, now))),
        h('span', { class: 'row-label amber' }, t.kind === 'permission' ? 'Permission' : 'Decision'),
        h('span', { class: 'row-title' }, t.title)));
    b.onclick = () => { openTicket = t.sessionId; render(); };
    return b;
  }));
  if (!snap.tickets.length) list.append(h('p', { class: 'empty' }, 'Nothing is waiting on you.'));
  renderQuestion(snap.tickets.find((t) => t.sessionId === openTicket) ?? null, nameOf, now);
}

function renderQuestion(t: Ticket | null, nameOf: (sid: string) => string, now: number): void {
  const q = $('question');
  if (!t) { q.replaceChildren(h('div', { class: 'q-empty' }, 'Nothing is waiting on you.')); return; }
  const hosted = tabBySession(t.sessionId);
  const show = h('button', { type: 'button', class: 'link' }, 'show the whole session');
  show.onclick = () => hosted ? select({ kind: 'tab', id: hosted.id }) : select({ kind: 'external', sessionId: t.sessionId });
  const foot = h('div', { class: 'q-foot' });
  if (hosted) {
    const open = h('button', { type: 'button' }, `Open the ${nameOf(t.sessionId)} tab`);
    open.onclick = () => select({ kind: 'tab', id: hosted.id });
    foot.append(open, h('span', {}, 'Answering from here: build step 2'));
  } else foot.append(h('span', {}, 'Started outside the app: answer it in its own terminal.'));
  q.replaceChildren(
    h('div', { class: 'q-head' }, dot(STATES.you.color), h('span', { class: 'name' }, nameOf(t.sessionId)),
      h('span', { class: 'kind' }, t.kind === 'permission' ? 'Permission' : 'Decision'), h('span', { class: 'muted', style: 'font-size:12px' }, `waiting ${ago(t.since, now)}`), show),
    h('h2', { class: 'q-title' }, t.title),
    h('div', { class: 'q-thread' }, h('div', { class: 'q-ask' }, (t.context || t.title).slice(-4000))),
    foot);
}

// ---------- wiring ----------
async function main(): Promise<void> {
  defaults = await ide.defaults();
  const form = $<HTMLFormElement>('new-form');
  const input = $<HTMLInputElement>('new-cwd');
  $('new-tab').onclick = () => { form.hidden = false; input.value = input.value || defaults.cwd; input.focus(); input.select(); };
  $('new-cancel').onclick = () => { form.hidden = true; };
  $('new-browse').onclick = async () => { const p = await ide.pickFolder(); if (p) input.value = p; };
  form.onsubmit = (e) => { e.preventDefault(); form.hidden = true; void newTab(input.value.trim()); };

  ide.onSnapshot((s) => { snap = s; render(); });
  ide.onOpenTicket((sid) => { openTicket = sid; const t = tabBySession(sid); select(t ? { kind: 'tab', id: t.id } : { kind: 'external', sessionId: sid }); });
  const first = await ide.fleet();
  if (first) snap = first;
  render();
  setInterval(render, 15_000); // "since" labels; the stalled clock is moved by the watcher's rescan
}

// Hooks for automated checks (dev control port).
window.__dev = {
  newTab: async (cwd: string | null, extraArgs: string[]) => newTab(cwd, extraArgs),
  renderers: () => [...tabs.values()].map((t) => ({ id: t.id, renderer: t.renderer, cols: t.term.cols, rows: t.term.rows })),
  screenText: (id: string) => {
    const t = tabs.get(id); if (!t) return null;
    const b = t.term.buffer.active; const out: string[] = [];
    for (let i = 0; i < t.term.rows; i++) out.push(b.getLine(b.viewportY + i)?.translateToString(true) ?? '');
    return out.join('\n');
  },
  focus: (id: string) => tabs.get(id)?.term.focus(),
};

void main();
