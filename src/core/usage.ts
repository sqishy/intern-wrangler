// Context-window use per session and account-wide rate limits. Pure (no fs, no Electron).
// Exact source: the status-line JSON, saved by hooks/statusline_tap.py to ~/.claude/fleet/status/<session_id>.json.
// Fallback: the newest assistant usage in the transcript ÷ a small table of context windows.

export interface StatusSnapshot {
  ts: number; // ms epoch, written by the tap
  session_id: string;
  model?: { id?: string; display_name?: string };
  context_window?: {
    context_window_size?: number;
    used_percentage?: number; // integer
    total_input_tokens?: number;
    current_usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; output_tokens?: number } | null;
  };
  rate_limits?: Partial<Record<'seven_day' | 'five_hour', { used_percentage?: number; resets_at?: number }>>;
}

export function parseStatusSnapshot(raw: string): StatusSnapshot | null {
  try {
    const o = JSON.parse(raw);
    if (!o || typeof o !== 'object' || typeof o.session_id !== 'string' || typeof o.ts !== 'number') return null;
    return o as StatusSnapshot;
  } catch {
    return null;
  }
}

// Context windows by model id. Claude Code marks 1M variants with a "[1m]" suffix on the id; Opus 5.5 reports 1,000,000
// with no suffix (status line, 2026-12-02). Unknown models: no %, the row shows the token count.
const WINDOWS: [RegExp, number][] = [
  [/\[1m\]$/i, 1_000_000],
  [/^claude-opus-5-5/, 1_000_000],
];

export function contextWindowFor(model: string | null | undefined): number | null {
  if (!model) return null;
  for (const [re, n] of WINDOWS) if (re.test(model)) return n;
  return null;
}

export interface ContextUse {
  tokens: number;
  window: number | null;
  pct: number | null; // 0-100, one decimal; null when the window is unknown
  source: 'statusline' | 'transcript';
}

function round1(x: number): number { return Math.round(x * 10) / 10; }

export function contextFromSnapshot(s: StatusSnapshot): ContextUse | null {
  const cw = s.context_window;
  if (!cw) return null;
  const size = cw.context_window_size ?? null;
  const u = cw.current_usage;
  // Claude Code's used_percentage = (input + cache read + cache write) ÷ window, rounded to a whole number.
  const tokens = u ? (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
    : size && cw.used_percentage != null ? Math.round((size * cw.used_percentage) / 100) : null;
  if (tokens == null) return null;
  const pct = size ? (u ? round1((100 * tokens) / size) : cw.used_percentage ?? null) : null;
  return { tokens, window: size, pct, source: 'statusline' };
}

export function contextFromTranscript(tokens: number | null, model: string | null): ContextUse | null {
  if (tokens == null) return null;
  const window = contextWindowFor(model);
  return { tokens, window, pct: window ? round1((100 * tokens) / window) : null, source: 'transcript' };
}

/**
 * Prefer the status-line snapshot unless the transcript has a newer usage figure (more than a few seconds newer: the status
 * line is redrawn right after each message, and after a /compact).
 */
export function pickContext(snap: StatusSnapshot | null | undefined, transcriptTokens: number | null, model: string | null, transcriptUsageAt: number): ContextUse | null {
  const fromSnap = snap ? contextFromSnapshot(snap) : null;
  const fromLog = contextFromTranscript(transcriptTokens, model);
  if (fromSnap && (!fromLog || snap!.ts >= transcriptUsageAt - 5_000)) return fromSnap;
  return fromLog ?? fromSnap;
}

export type Level = 'normal' | 'yellow' | 'amber' | 'red';
/** Normal under 70 %, amber 70-85 %, red above 85 %. */
export function levelFor(pct: number | null | undefined): Level {
  if (pct == null) return 'normal';
  if (pct > 85) return 'red';
  if (pct >= 70) return 'amber';
  return 'normal';
}

/** A session's context: yellow from 35 % (a big session), orange (amber) from 50 %, red from 75 % (his ruling, 2026-12-04).
 *  The account limits keep levelFor. */
export function contextLevelFor(pct: number | null | undefined): Level {
  if (pct == null) return 'normal';
  if (pct >= 75) return 'red';
  if (pct >= 50) return 'amber';
  if (pct >= 35) return 'yellow';
  return 'normal';
}

export interface LimitView { key: 'seven_day' | 'five_hour'; label: string; pct: number; resetsAt: number | null; level: Level }

/** Account-wide limits from the newest snapshot that has them; limits whose reset time has passed are dropped (stale). */
export function accountLimits(snaps: Iterable<StatusSnapshot>, now: number): LimitView[] {
  let best: StatusSnapshot | null = null;
  for (const s of snaps) if (s.rate_limits && (!best || s.ts > best.ts)) best = s;
  if (!best?.rate_limits) return [];
  const out: LimitView[] = [];
  for (const [key, label] of [['seven_day', 'Week'], ['five_hour', '5-hour']] as const) {
    const r = best.rate_limits[key];
    if (!r || typeof r.used_percentage !== 'number') continue;
    const resetsAt = typeof r.resets_at === 'number' ? r.resets_at * 1000 : null;
    if (resetsAt != null && resetsAt <= now) continue;
    out.push({ key, label, pct: r.used_percentage, resetsAt, level: levelFor(r.used_percentage) });
  }
  return out;
}

/** "3pm", "3:30pm" today; "Saturday 12pm" on another day. Always am/pm, local time. */
export function formatReset(at: number, now: number): string {
  const d = new Date(at);
  const h = d.getHours() % 12 || 12;
  const ap = d.getHours() < 12 ? 'am' : 'pm';
  const clock = d.getMinutes() === 0 ? `${h}${ap}` : `${h}:${String(d.getMinutes()).padStart(2, '0')}${ap}`;
  const n = new Date(now);
  const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
  if (sameDay) return clock;
  return `${d.toLocaleDateString('en-US', { weekday: 'long' })} ${clock}`;
}

/** "22%" or, with no known window, "57k". */
export function formatContext(c: ContextUse | null): string {
  if (!c) return '';
  if (c.pct != null) return `${Math.round(c.pct)}%`;
  return `${Math.round(c.tokens / 1000)}k`;
}
