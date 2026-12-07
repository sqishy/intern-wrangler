// The sprint push (optional; his ask 2026-12-07, "1. Hidden Haiku session, new Sprint page but only launch haiku if the file has been
// modified. the ide should check that not haiku"): sprint.md is published to a Sprint artifact he reads on his phone.
//
// Off unless <fleet dir>/sprint-mirror.json exists: {"artifact": "<slug>", "url": "<its claude.ai link, shown in the tab>",
// "minMinutes": 15}. The artifact is per person, so it is never in the repo; assets/sprint-page/index.html is the page to publish there.
//
// The app decides: it hashes sprint.md and launches a push only when the hash differs from the last pushed one, at most once every
// minMinutes. The push itself is tools/sprint-push.ts (a hidden interactive Haiku session; `claude -p` has no artifact tools), run
// with the system Node in the postman's folder, so its transcript stays hidden like the postman's.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface MirrorConfig { artifact: string; url: string | null; minMinutes: number }
export interface MirrorState {
  /** Hash of the sprint.md content last pushed successfully. */
  hash: string | null;
  /** When the last push started (ms), successful or not. */
  at: number;
  ok: boolean | null;
  detail: string;
  /** Pushing now, or waiting for minMinutes to pass (ms of the next try); null = idle. */
  running?: boolean;
  next?: number | null;
}
export interface MirrorView extends MirrorState { enabled: boolean; url: string | null }

export function readMirrorConfig(fleetDir: string): MirrorConfig | null {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(fleetDir, 'sprint-mirror.json'), 'utf8')) as Partial<MirrorConfig>;
    if (!o || typeof o.artifact !== 'string' || !o.artifact.trim()) return null;
    const min = Number(o.minMinutes);
    return { artifact: o.artifact.trim(), url: typeof o.url === 'string' ? o.url : null, minMinutes: Number.isFinite(min) && min >= 1 ? min : 15 };
  } catch { return null; }
}

export const hashText = (text: string) => createHash('sha1').update(text).digest('hex');

/** What to do now: nothing (unchanged, or busy), wait until a time, or push. Pure, for tests. */
export function decide(o: { hash: string; state: MirrorState; now: number; minMinutes: number; running: boolean }): { kind: 'none' } | { kind: 'wait'; until: number } | { kind: 'push' } {
  if (o.running || o.hash === o.state.hash) return { kind: 'none' };
  const due = o.state.at + o.minMinutes * 60_000;
  return o.now < due ? { kind: 'wait', until: due } : { kind: 'push' };
}

/** The snapshot the page reads: a first line with the push time and the week's limit left, then sprint.md unchanged. */
export function snapshotText(sprint: string, now: Date, weekLeft: number | null): string {
  const when = now.toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true });
  return `<!-- pushed: ${when}${weekLeft != null ? `; week left: ${weekLeft}` : ''} -->\n${sprint}`;
}

export class SprintMirror {
  private state: MirrorState;
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private lastMtime = -1;
  private weekLeft: number | null = null;

  constructor(private o: {
    fleetDir: string; sprintFile: string; userData: string; workDir: string; node: string; script: string;
    log: (line: string) => void; onChange: (v: MirrorView) => void; disabled?: boolean;
  }) {
    this.state = this.load();
  }

  private stateFile() { return path.join(this.o.userData, 'sprint-mirror-state.json'); }
  private load(): MirrorState {
    try { return { hash: null, at: 0, ok: null, detail: '', ...JSON.parse(fs.readFileSync(this.stateFile(), 'utf8')) }; } catch { return { hash: null, at: 0, ok: null, detail: '' }; }
  }
  private save(): void {
    try { fs.writeFileSync(this.stateFile(), JSON.stringify({ hash: this.state.hash, at: this.state.at, ok: this.state.ok, detail: this.state.detail })); } catch { /* next time */ }
  }

  view(): MirrorView {
    const cfg = this.o.disabled ? null : readMirrorConfig(this.o.fleetDir);
    return { ...this.state, running: this.running, next: this.timer ? this.state.at + (cfg?.minMinutes ?? 15) * 60_000 : null, enabled: !!cfg, url: cfg?.url ?? null };
  }

  /** On every fleet snapshot: cheap unless sprint.md's mtime moved (or a wait ended). */
  update(sprintMtime: number, weekLeft: number | null): void {
    this.weekLeft = weekLeft;
    if (sprintMtime === this.lastMtime) return;
    this.lastMtime = sprintMtime;
    this.check();
  }

  private check(): void {
    if (this.o.disabled) return;
    const cfg = readMirrorConfig(this.o.fleetDir);
    if (!cfg || this.running) return;
    let text: string;
    try { text = fs.readFileSync(this.o.sprintFile, 'utf8'); } catch { return; }
    const hash = hashText(text);
    const d = decide({ hash, state: this.state, now: Date.now(), minMinutes: cfg.minMinutes, running: this.running });
    if (d.kind === 'none') return;
    if (d.kind === 'wait') {
      if (!this.timer) { this.timer = setTimeout(() => { this.timer = null; this.check(); }, d.until - Date.now() + 500); this.o.onChange(this.view()); }
      return;
    }
    this.push(cfg, text, hash);
  }

  private push(cfg: MirrorConfig, text: string, hash: string): void {
    this.running = true;
    this.state = { ...this.state, at: Date.now() };
    this.save();
    this.o.onChange(this.view());
    fs.mkdirSync(this.o.workDir, { recursive: true });
    const file = path.join(this.o.workDir, 'sprint.md');
    fs.writeFileSync(file, snapshotText(text, new Date(), this.weekLeft));
    this.o.log(`[sprint] pushing sprint.md to the phone page`);
    let out = '';
    const child = spawn(this.o.node, [this.o.script, '--slug', cfg.artifact, '--file', file, '--cwd', this.o.workDir, '--timeout', '300'],
      { cwd: path.dirname(path.dirname(path.dirname(this.o.script))), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const done = (ok: boolean, detail: string) => {
      this.running = false;
      this.state = { ...this.state, ok, detail, hash: ok ? hash : this.state.hash };
      this.save();
      this.o.log(`[sprint] push ${ok ? 'done' : 'failed'}: ${detail}`);
      this.o.onChange(this.view());
      this.lastMtime = -1; // the file may have changed while pushing: look again (waits minMinutes if so)
      this.check();
    };
    child.on('error', (e) => done(false, `could not start node: ${e.message}`));
    child.on('close', () => {
      const line = out.trim().split('\n').reverse().find((l) => l.startsWith('{'));
      try { const r = JSON.parse(line ?? '') as { ok: boolean; version?: string; detail?: string }; done(r.ok, r.ok ? `version ${r.version}` : r.detail ?? 'failed'); }
      catch { done(false, out.trim().slice(-300) || 'no result'); }
    });
  }

  stop(): void { if (this.timer) clearTimeout(this.timer); }
}
