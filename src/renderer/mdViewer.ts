// The built-in markdown viewer: one viewer tab in the tab strip (not a session). GitHub-style rendering (markdown-it: tables, task
// lists, fenced code with highlight.js), sanitized with DOMPurify (raw HTML in files is not rendered at all: html: false). Relative
// links and images resolve against the file's folder; .md links open in the viewer (back / forward); http(s) links go to his
// browser; other files to their default program. Reloads when the file changes on disk, keeping the scroll position.
import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import kotlin from 'highlight.js/lib/languages/kotlin';
import markdown from 'highlight.js/lib/languages/markdown';
import powershell from 'highlight.js/lib/languages/powershell';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

for (const [n, l] of Object.entries({ bash, css, diff, java, javascript, json, kotlin, markdown, powershell, python, rust, typescript, xml, yaml })) hljs.registerLanguage(n, l);
hljs.registerAliases(['sh', 'shell', 'console'], { languageName: 'bash' });
hljs.registerAliases(['ts', 'tsx'], { languageName: 'typescript' });
hljs.registerAliases(['js', 'jsx', 'mjs'], { languageName: 'javascript' });
hljs.registerAliases(['html', 'svg'], { languageName: 'xml' });
hljs.registerAliases(['py'], { languageName: 'python' });
hljs.registerAliases(['ps1', 'pwsh'], { languageName: 'powershell' });
hljs.registerAliases(['yml'], { languageName: 'yaml' });
hljs.registerAliases(['kt', 'kts'], { languageName: 'kotlin' });

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

const md = new MarkdownIt({
  html: false,
  linkify: true,
  highlight: (code, lang) => {
    const l = (lang || '').trim().toLowerCase();
    try {
      if (l && hljs.getLanguage(l)) return `<pre class="hljs"><code>${hljs.highlight(code, { language: l, ignoreIllegals: true }).value}</code></pre>`;
    } catch { /* plain */ }
    return `<pre class="hljs"><code>${esc(code)}</code></pre>`;
  },
});

// Task lists: "- [ ] x" / "- [x] x" become (read-only) checkboxes.
type CoreRule = Parameters<typeof md.core.ruler.after>[2];
md.core.ruler.after('inline', 'task-lists', ((state) => {
  const toks = state.tokens;
  for (let i = 2; i < toks.length; i++) {
    const t = toks[i];
    if (t.type !== 'inline' || toks[i - 1].type !== 'paragraph_open' || toks[i - 2].type !== 'list_item_open') continue;
    const m = /^\[([ xX])\]\s+/.exec(t.content);
    const first = t.children?.[0];
    if (!m || !first || first.type !== 'text') continue;
    first.content = first.content.replace(/^\[[ xX]\]\s+/, '');
    const box = new state.Token('html_inline', '', 0);
    box.content = `<input type="checkbox" class="task" disabled${m[1] !== ' ' ? ' checked' : ''}> `;
    t.children!.unshift(box);
    toks[i - 2].attrJoin('class', 'task-item');
  }
}) as CoreRule);

export interface ViewerApi {
  mdRead(abs: string): Promise<{ ok: boolean; text: string; error: string }>;
  mdWatch(abs: string | null): void;
  onMdChanged(cb: (abs: string) => void): () => void;
  resolvePaths(cwd: string | null, targets: string[]): Promise<({ abs: string; dir: boolean } | null)[]>;
  openPath(abs: string): Promise<string>;
  openUrl(url: string): Promise<boolean>;
  showInFolder(abs: string): Promise<boolean>;
}

const isMd = (p: string) => /\.(md|markdown|mdown)$/i.test(p.replace(/[#?].*$/, ''));
export { isMd as isMarkdownPath };

/** Folder of a Windows or POSIX path. */
function dirOf(p: string): string { return p.replace(/[\\/][^\\/]*$/, ''); }
/** Join and normalize ("..", "."), keeping the drive. */
export function joinPath(dir: string, rel: string): string {
  if (/^[A-Za-z]:[\\/]/.test(rel) || rel.startsWith('/') || rel.startsWith('\\')) return rel;
  const parts = `${dir}/${rel}`.split(/[\\/]+/);
  const out: string[] = [];
  for (const s of parts) { if (s === '..') out.pop(); else if (s !== '.' && s !== '') out.push(s); }
  return dir.startsWith('/') ? '/' + out.join('/') : out.join('\\'); // macOS keeps its root and separator
}
const slug = (s: string) => s.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-');

/** Markdown to sanitized HTML (same rules as the viewer), for other panes (the Reports tab). */
export function renderMarkdown(text: string): string {
  return DOMPurify.sanitize(md.render(text), { ADD_ATTR: ['checked', 'disabled'] });
}

/** Local images in rendered Markdown: relative ones resolve against baseDir, absolute ones become file:/// URLs. */
export function fixImages(el: HTMLElement, baseDir: string): void {
  for (const img of el.querySelectorAll('img')) {
    const src = img.getAttribute('src') ?? '';
    if (src && !/^(https?:|data:|file:)/i.test(src)) img.src = fileUrlOf(joinPath(baseDir, decodeURI(src)));
  }
}

const fileUrlOf = (p: string) => 'file:///' + p.replace(/\\/g, '/').replace(/^\/+/, '');
/** file:///C:/x -> C:/x, file:///Users/x -> /Users/x */
export function pathOfFileUrl(href: string): string {
  const p = decodeURI(href.replace(/^file:\/*/i, ''));
  return /^[A-Za-z]:/.test(p) ? p : '/' + p;
}

/**
 * A click in rendered Markdown outside the viewer: http(s) to his browser, .md files to the viewer (openMd), other files to their
 * default program. Returns true when the click was a link.
 */
export function markdownLinkClick(e: MouseEvent, api: ViewerApi, say: (m: string) => void, baseDir: string, openMd: (abs: string) => void): boolean {
  const a = (e.target as HTMLElement).closest('a');
  if (!a) return false;
  e.preventDefault();
  const href = a.getAttribute('href') ?? '';
  if (!href || href.startsWith('#')) return true;
  if (/^https?:/i.test(href)) { void api.openUrl(href); return true; }
  if (/^file:/i.test(href)) { void api.openPath(pathOfFileUrl(href)); return true; }
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^[A-Za-z]:[\\/]/.test(href)) return true;
  const target = joinPath(baseDir, decodeURI(href.replace(/[#?].*$/, '')));
  void api.resolvePaths(null, [target]).then(([r]) => {
    if (!r) { say(`Not found: ${target}`); return; }
    if (!r.dir && isMd(r.abs) && !e.ctrlKey) openMd(r.abs);
    else void api.openPath(r.abs).then((why) => { if (why) say(`Could not open ${r.abs}: ${why}.`); });
  });
  return true;
}

export class MdViewer {
  readonly el: HTMLElement;
  private body: HTMLElement;
  private head: HTMLElement;
  private history: string[] = [];
  private at = -1;
  private anchor: string | null = null; // a #fragment to show after the next load
  private off: () => void;
  /** Called when the file shown (or its title) changes, so the tab strip can update. */
  onChange: () => void = () => {};

  constructor(private api: ViewerApi, private say: (msg: string) => void) {
    this.el = document.createElement('div');
    this.el.className = 'md-view';
    this.el.hidden = true;
    this.head = document.createElement('div');
    this.head.className = 'md-head';
    this.body = document.createElement('article');
    this.body.className = 'md-body';
    this.el.append(this.head, this.body);
    this.body.addEventListener('click', (e) => this.onClick(e));
    this.off = api.onMdChanged((abs) => { if (abs === this.path) void this.load(true); });
  }

  get path(): string | null { return this.at >= 0 ? this.history[this.at] : null; }
  get title(): string { return this.path ? this.path.split(/[\\/]/).pop()! : 'Markdown'; }

  open(abs: string, anchor: string | null = null): void {
    this.anchor = anchor;
    if (abs === this.path) { void this.load(true); return; }
    this.history.splice(this.at + 1);
    this.history.push(abs);
    this.at = this.history.length - 1;
    void this.load(false);
  }
  back(): void { if (this.at > 0) { this.at--; void this.load(false); } }
  forward(): void { if (this.at < this.history.length - 1) { this.at++; void this.load(false); } }
  close(): void { this.api.mdWatch(null); this.history = []; this.at = -1; this.onChange(); }
  dispose(): void { this.off(); }

  private async load(keepScroll: boolean): Promise<void> {
    const abs = this.path;
    if (!abs) return;
    const top = this.el.scrollTop;
    const r = await this.api.mdRead(abs);
    if (abs !== this.path) return;
    this.renderHead(abs);
    if (!r.ok) {
      this.body.replaceChildren(Object.assign(document.createElement('p'), { className: 'md-error', textContent: `Could not read ${abs}: ${r.error}` }));
    } else {
      this.body.innerHTML = DOMPurify.sanitize(md.render(r.text), { ADD_ATTR: ['checked', 'disabled'] });
      this.fixUp(dirOf(abs));
    }
    this.api.mdWatch(abs);
    this.el.scrollTop = keepScroll ? top : 0;
    if (this.anchor && !keepScroll) { this.scrollToAnchor(this.anchor); this.anchor = null; }
    this.onChange();
  }

  private renderHead(abs: string): void {
    const btn = (label: string, title: string, fn: () => void, disabled = false) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'md-btn'; b.textContent = label; b.title = title; b.disabled = disabled;
      b.onclick = fn;
      return b;
    };
    const p = document.createElement('span');
    p.className = 'md-path mono';
    p.textContent = abs.replace(/\\/g, '/');
    p.title = 'The file shown; it reloads when it changes on disk';
    this.head.replaceChildren(
      btn('←', 'Back', () => this.back(), this.at <= 0), btn('→', 'Forward', () => this.forward(), this.at >= this.history.length - 1),
      p,
      btn('Open in default program', '', () => { void this.api.openPath(abs).then((why) => { if (why) this.say(`Could not open ${abs}: ${why}.`); }); }),
      btn('Show in Explorer', '', () => { void this.api.showInFolder(abs); }));
  }

  /** Images from the file's folder, heading anchors. */
  private fixUp(dir: string): void {
    for (const img of this.body.querySelectorAll('img')) {
      const src = img.getAttribute('src') ?? '';
      if (src && !/^(https?:|data:|file:)/i.test(src)) img.src = fileUrlOf(joinPath(dir, decodeURI(src)));
    }
    const used = new Map<string, number>();
    for (const hd of this.body.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
      let id = slug(hd.textContent ?? '');
      const n = used.get(id) ?? 0;
      used.set(id, n + 1);
      if (n) id = `${id}-${n}`;
      hd.id = id;
    }
  }

  private scrollToAnchor(a: string): void {
    this.body.querySelector(`[id="${CSS.escape(decodeURIComponent(a))}"]`)?.scrollIntoView();
  }

  private onClick(e: MouseEvent): void {
    const a = (e.target as HTMLElement).closest('a');
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute('href') ?? '';
    if (!href) return;
    if (href.startsWith('#')) { this.scrollToAnchor(href.slice(1)); return; }
    if (/^https?:/i.test(href)) { void this.api.openUrl(href); return; }
    if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^[A-Za-z]:[\\/]/.test(href)) return; // mailto: and other schemes: nothing
    const target = joinPath(dirOf(this.path ?? ''), decodeURI(href.replace(/[#?].*$/, '')));
    void this.api.resolvePaths(null, [target]).then(([r]) => {
      if (!r) { this.say(`Not found: ${target}`); return; }
      if (!r.dir && isMd(r.abs) && !e.ctrlKey) this.open(r.abs, /#(.+)$/.exec(href)?.[1] ?? null);
      else void this.api.openPath(r.abs).then((why) => { if (why) this.say(`Could not open ${r.abs}: ${why}.`); });
    });
  }
}
