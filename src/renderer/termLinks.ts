// Clickable links in the terminals and the question pane: http(s) URLs open in his browser, file paths in their default program
// (folders in Explorer). Detection is src/core/links.ts; the main process resolves and checks paths (window.ide).
import type { ILink, Terminal } from '@xterm/xterm';
import { findLinks, type FoundLink } from '../core/links';

export interface LinkApi {
  resolvePaths(cwd: string | null, targets: string[]): Promise<({ abs: string; dir: boolean } | null)[]>;
  openPath(abs: string): Promise<string>; // '' = opened, else why not
  openUrl(url: string): Promise<boolean>;
  /** Opens a .md file in the app's viewer (a plain click); Ctrl+click still goes to the default program. */
  openMarkdown?(abs: string): void;
}

const cache = new Map<string, { at: number; r: { abs: string; dir: boolean } | null }>();
const CACHE_MS = 10_000;

async function resolveAll(api: LinkApi, cwd: string | null, targets: string[]): Promise<({ abs: string; dir: boolean } | null)[]> {
  const now = Date.now();
  const key = (t: string) => `${cwd ?? ''}|${t}`;
  const missing = [...new Set(targets.filter((t) => { const c = cache.get(key(t)); return !c || now - c.at > CACHE_MS; }))];
  if (missing.length) {
    const res = await api.resolvePaths(cwd, missing);
    missing.forEach((t, i) => cache.set(key(t), { at: now, r: res[i] ?? null }));
  }
  return targets.map((t) => cache.get(key(t))?.r ?? null);
}

async function open(api: LinkApi, l: { kind: FoundLink['kind']; target: string }, abs: string | null, say: (msg: string) => void, ev?: MouseEvent): Promise<void> {
  if (l.kind === 'url') { await api.openUrl(l.target); return; }
  if (abs && api.openMarkdown && !ev?.ctrlKey && /\.(md|markdown|mdown)$/i.test(abs)) { api.openMarkdown(abs); return; }
  const why = abs ? await api.openPath(abs) : 'not found';
  if (why) say(`Could not open ${l.target}: ${why}.`);
}

/**
 * Registers the link provider on a terminal. Works on the logical line: rows xterm marks as wrapped are joined, and so are rows that
 * Claude Code (Ink) wrapped itself with a hard line break (a row filled to the last column, the next row indented). For those the
 * joined and the unjoined reading are both tried, since a word can also just end at the edge; paths must exist either way.
 * String positions are mapped back to cells, so wide characters do not shift the ranges.
 */
export function registerTerminalLinks(term: Terminal, api: LinkApi, cwd: () => string | null, say: (msg: string) => void): void {
  term.registerLinkProvider({ provideLinks: (y, callback) => linksForRow(term, api, cwd, say, y, callback) });
}

type Pos = { x: number; y: number };
interface RowText { text: string; pos: Pos[]; lastCol: number } // lastCol: 1-based column of the last non-blank cell (0 = empty)

function rowText(term: Terminal, row: number): RowText | null {
  const line = term.buffer.active.getLine(row);
  if (!line) return null;
  let text = '';
  const pos: Pos[] = [];
  let lastCol = 0;
  for (let x = 0; x < line.length; x++) {
    const c = line.getCell(x);
    if (!c || c.getWidth() === 0) continue;
    const ch = c.getChars() || ' ';
    if (ch.trim()) lastCol = x + c.getWidth();
    for (let k = 0; k < ch.length; k++) pos.push({ x: x + 1, y: row + 1 });
    text += ch;
  }
  return { text, pos, lastCol };
}

/** The links touching buffer row `y` (1-based), as xterm's link provider wants them (also used by the dev checks). */
export function readingsForRow(term: Terminal, y: number): { text: string; pos: Pos[] }[] {
  const b = term.buffer.active;
  const full = (r: number) => { const t = rowText(term, r); return !!t && t.lastCol >= term.cols - 1; };
  // Rows of the logical line: soft wraps always; Ink's hard wraps (row filled to the edge, next row not empty) up to 4 rows each way.
  let first = y - 1, last = y - 1;
  for (let n = 0; n < 4 && first > 0; n++) {
    if (b.getLine(first)?.isWrapped || full(first - 1)) first--; else break;
  }
  for (let n = 0; n < 4; n++) {
    const next = rowText(term, last + 1);
    if (!next || !next.text.trim()) break;
    if (b.getLine(last + 1)?.isWrapped || full(last)) last++; else break;
  }
  const rows: { r: RowText; soft: boolean }[] = [];
  for (let row = first; row <= last; row++) { const r = rowText(term, row); if (r) rows.push({ r, soft: !!b.getLine(row)?.isWrapped }); }
  // Two readings: hard-wrapped rows joined without a gap (their indent dropped), and kept apart by a space.
  const build = (join: boolean) => {
    let text = '';
    const pos: Pos[] = [];
    rows.forEach(({ r, soft }, i) => {
      let t = r.text, p = r.pos;
      if (i > 0 && (!soft || /^\s/.test(t))) { // a hard wrap, or Ink's indent written into a soft-wrapped row
        const lead = t.length - t.trimStart().length;
        if (join) { t = t.slice(lead); p = p.slice(lead); } else { t = ' ' + t; p = [p[0] ?? { x: 1, y: 1 }, ...p]; }
        const trimmed = text.trimEnd(); // the previous row's trailing blanks
        pos.splice(trimmed.length); text = trimmed;
      }
      text += t; pos.push(...p);
    });
    return { text, pos };
  };
  return rows.some(({ r, soft }, i) => i > 0 && (!soft || /^\s/.test(r.text))) ? [build(true), build(false)] : [build(false)];
}

export function linksForRow(term: Terminal, api: LinkApi, cwd: () => string | null, say: (msg: string) => void, y: number,
  callback: (links: ILink[] | undefined) => void): void {
  const readings = readingsForRow(term, y);
  const found: { l: FoundLink; text: string; pos: Pos[] }[] = [];
  for (const rd of readings) {
    for (const l of findLinks(rd.text)) {
      const s = rd.pos[l.start], e = rd.pos[l.end - 1];
      if (s && e && s.y <= y && e.y >= y) found.push({ l, text: rd.text, pos: rd.pos }); // only links that touch the asked row
    }
  }
  if (!found.length) { callback(undefined); return; }
  const paths = found.filter((f) => f.l.kind === 'path');
  void resolveAll(api, cwd(), paths.map((f) => f.l.target)).then((res) => {
    const absOf = new Map(paths.map((f, i) => [f, res[i]]));
    const ok = found.filter((f) => f.l.kind === 'url' || absOf.get(f));
    // Where two readings found overlapping links, the longer one wins.
    const cellIdx = (p: Pos) => p.y * 100000 + p.x;
    const span = (f: (typeof found)[number]) => [cellIdx(f.pos[f.l.start]), cellIdx(f.pos[f.l.end - 1])];
    ok.sort((a, c) => (c.l.end - c.l.start) - (a.l.end - a.l.start));
    const kept: typeof ok = [];
    for (const f of ok) {
      const [s1, e1] = span(f);
      if (!kept.some((k) => { const [s2, e2] = span(k); return s1 <= e2 && s2 <= e1; })) kept.push(f);
    }
    const links: ILink[] = kept.map((f) => {
      const r = absOf.get(f);
      return {
        range: { start: f.pos[f.l.start], end: f.pos[f.l.end - 1] },
        text: f.text.slice(f.l.start, f.l.end),
        decorations: { pointerCursor: true, underline: true },
        activate: (ev: MouseEvent) => {
          if (ev.button !== 0 || term.hasSelection()) return; // a drag selects text; only a plain click opens
          void open(api, f.l, r?.abs ?? null, say, ev);
        },
      };
    });
    callback(links.length ? links : undefined);
  }).catch(() => callback(undefined));
}

/** Text with its URLs and absolute paths as links (for the question pane); relative paths stay plain text there. */
export function linkifyText(text: string, api: LinkApi, cwd: string | null, say: (msg: string) => void): (Node | string)[] {
  const out: (Node | string)[] = [];
  let at = 0;
  for (const l of findLinks(text)) {
    if (l.relative) continue;
    if (l.start > at) out.push(text.slice(at, l.start));
    const a = document.createElement('a');
    a.className = 'plink';
    a.href = '#';
    a.textContent = text.slice(l.start, l.end);
    a.title = l.kind === 'url' ? 'Open in the browser' : /\.(md|markdown|mdown)$/i.test(l.target) ? 'Open in the viewer (Ctrl+click: default program)' : 'Open with its default program';
    a.onclick = (e) => {
      e.preventDefault();
      if (l.kind === 'url') { void api.openUrl(l.target); return; }
      void resolveAll(api, cwd, [l.target]).then(([r]) => open(api, l, r?.abs ?? null, say, e));
    };
    out.push(a);
    at = l.end;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}
