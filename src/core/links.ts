// Finds things worth clicking in a line of terminal text: http(s) URLs and file paths (Windows C:/... or C:\..., Git Bash /c/..., macOS /Users/...,
// home ~/..., and relative paths such as docs/x.md, which the caller links only when the file exists). Pure, no fs.

export interface FoundLink {
  start: number; // index in the text, inclusive
  end: number; // exclusive
  kind: 'url' | 'path';
  /** What to open: the URL, or the path with Git Bash form turned into C:/..., without a :line:col suffix. */
  target: string;
  /** True for a path that has to be resolved against the session's folder (and checked to exist). */
  relative: boolean;
}

const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/g;
// A path inside quotes or backticks may hold spaces ("C:/Program Files/x").
const QUOTED_WIN_RE = /([`"'])([A-Za-z]:[\\/][^`"'\r\n<>|*?]*)\1/g;
const WIN_RE = /(?<![\w/\\.-])[A-Za-z]:[\\/][^\s"'`<>|*?]*/g;
const BASH_RE = /(?<![\w/\\.:~-])\/[A-Za-z]\/[^\s"'`<>|*?]*/g;
// macOS / Linux absolute: two or more segments, so slash commands (/clear) are not taken.
const POSIX_RE = /(?<![\w/\\.:~-])\/[\w.@+-]+\/[^\s"'`<>|*?]*/g;
const HOME_RE = /(?<![\w/\\.:~-])~[\\/][^\s"'`<>|*?]*/g;
// Relative: a/b(/c...) or a bare name.ext; no scheme, no drive.
const REL_RE = /(?<![\w/\\.:~@-])(?:\.{1,2}[\\/])?(?:[\w.@-]+[\\/])*[\w@-][\w.@-]*\.[A-Za-z0-9]{1,8}(?::\d+(?::\d+)?)?(?![\w\\/])|(?<![\w/\\.:~@-])(?:\.{1,2}[\\/])?[\w.@-]+(?:[\\/][\w.@-]+)+[\\/]?/g;

/** Drop trailing punctuation that ends a sentence rather than the path/URL; keep a ')' or ']' that closes one inside it. */
function trimEnd(s: string): string {
  for (;;) {
    const last = s.slice(-1);
    if ('.,;:!?\'"`'.includes(last) && s.length > 1) { s = s.slice(0, -1); continue; }
    if (last === ')' && (s.match(/\(/g)?.length ?? 0) < (s.match(/\)/g)?.length ?? 0)) { s = s.slice(0, -1); continue; }
    if (last === ']' && (s.match(/\[/g)?.length ?? 0) < (s.match(/\]/g)?.length ?? 0)) { s = s.slice(0, -1); continue; }
    if (last === '}' && (s.match(/\{/g)?.length ?? 0) < (s.match(/\}/g)?.length ?? 0)) { s = s.slice(0, -1); continue; }
    return s;
  }
}

/** "x.ts:12:3" -> "x.ts" (a line / column suffix is for editors; opening takes the file). */
export function stripLineCol(p: string): string { return p.replace(/:\d+(?::\d+)?$/, ''); }

/** "/c/Users/x" -> "C:/Users/x" */
export function fromGitBash(p: string): string { return p.replace(/^\/([A-Za-z])\//, (_m, d: string) => `${d.toUpperCase()}:/`); }

export function findLinks(text: string): FoundLink[] {
  const found: FoundLink[] = [];
  const add = (start: number, raw: string, kind: FoundLink['kind'], relative: boolean, map: (s: string) => string = (s) => s) => {
    const s = kind === 'url' ? trimEnd(raw) : trimEnd(raw);
    if (!s) return;
    const target = kind === 'url' ? s : map(stripLineCol(s));
    if (kind === 'path' && /^[A-Za-z]:[\\/]?$/.test(target)) return; // a bare drive
    found.push({ start, end: start + s.length, kind, target, relative });
  };
  for (const m of text.matchAll(URL_RE)) add(m.index!, m[0], 'url', false);
  for (const m of text.matchAll(QUOTED_WIN_RE)) add(m.index! + 1, m[2], 'path', false);
  for (const m of text.matchAll(WIN_RE)) add(m.index!, m[0], 'path', false);
  for (const m of text.matchAll(BASH_RE)) add(m.index!, m[0], 'path', false, fromGitBash);
  for (const m of text.matchAll(POSIX_RE)) add(m.index!, m[0], 'path', false);
  for (const m of text.matchAll(HOME_RE)) add(m.index!, m[0], 'path', false);
  for (const m of text.matchAll(REL_RE)) {
    if (/^v?[\d.]+[a-z]{0,2}$/i.test(stripLineCol(m[0]))) continue; // version numbers (v2.1.334), "1.5x"
    add(m.index!, m[0], 'path', true);
  }
  // Earlier first; at the same start the longer wins; nothing overlapping an earlier pick (URLs and absolute paths were added first,
  // but order by position so a relative path inside a URL is dropped by the overlap check below).
  const rank = (l: FoundLink) => (l.kind === 'url' ? 0 : l.relative ? 2 : 1);
  found.sort((a, b) => rank(a) - rank(b) || a.start - b.start || b.end - a.end);
  const out: FoundLink[] = [];
  for (const l of found) if (!out.some((o) => l.start < o.end && o.start < l.end)) out.push(l);
  return out.sort((a, b) => a.start - b.start);
}
