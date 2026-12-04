import { describe, expect, it } from 'vitest';
import {
  accountLimits, contextFromSnapshot, contextWindowFor, formatContext, formatReset, levelFor, contextLevelFor, parseStatusSnapshot, pickContext,
  type StatusSnapshot,
} from '../src/core/usage';
import { applyHookEvent, applyRawLine, newSession, ticketFor } from '../src/core/transcript';

// Trimmed from a real status-line payload (Claude Code 2.1.334, 2026-12-02).
const REAL = {
  session_id: 'ce380e7c', transcript_path: 'C:\\x.jsonl', cwd: 'C:\\x', model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' },
  context_window: {
    total_input_tokens: 57364, total_output_tokens: 27, context_window_size: 1000000,
    current_usage: { input_tokens: 2, output_tokens: 27, cache_creation_input_tokens: 25523, cache_read_input_tokens: 31839 },
    used_percentage: 6, remaining_percentage: 94,
  },
  rate_limits: { seven_day: { used_percentage: 80, resets_at: 1796497200 } },
};
const snap = (ts: number, extra: Partial<StatusSnapshot> = {}): StatusSnapshot => ({ ...(REAL as unknown as StatusSnapshot), ts, ...extra });

describe('context from the status line', () => {
  it('matches what Claude Code reports: input + cache tokens, output not counted', () => {
    const c = contextFromSnapshot(snap(1))!;
    expect(c.tokens).toBe(57364);
    expect(c.window).toBe(1_000_000);
    expect(Math.round(c.pct!)).toBe(REAL.context_window.used_percentage);
    expect(c.source).toBe('statusline');
  });
  it('falls back to used_percentage when current_usage is missing', () => {
    const c = contextFromSnapshot(snap(1, { context_window: { context_window_size: 200000, used_percentage: 22, current_usage: null } }))!;
    expect(c.tokens).toBe(44000);
    expect(c.pct).toBe(22);
  });
  it('parses snapshots and rejects junk', () => {
    expect(parseStatusSnapshot(JSON.stringify(snap(5)))?.session_id).toBe('ce380e7c');
    expect(parseStatusSnapshot('{')).toBeNull();
    expect(parseStatusSnapshot('{"session_id":"x"}')).toBeNull(); // no ts
  });
});

describe('context from the transcript (fallback)', () => {
  it('knows Opus 5.5 is 1M and 1M-suffixed ids; unknown models give tokens only', () => {
    expect(contextWindowFor('claude-opus-5-5')).toBe(1_000_000);
    expect(contextWindowFor('claude-sonnet-x[1m]')).toBe(1_000_000);
    expect(contextWindowFor('claude-fable-5-2')).toBeNull();
    expect(formatContext(pickContext(null, 220_000, 'claude-opus-5-5', 0))).toBe('22%');
    expect(formatContext(pickContext(null, 57_400, 'claude-fable-5-2', 0))).toBe('57k');
  });
  it('prefers a fresh snapshot, but not one older than the newest transcript usage', () => {
    expect(pickContext(snap(10_000), 300_000, 'claude-opus-5-5', 12_000)!.source).toBe('statusline');
    expect(pickContext(snap(10_000), 300_000, 'claude-opus-5-5', 60_000)!.source).toBe('transcript');
    expect(pickContext(snap(10_000), null, null, 0)!.source).toBe('statusline');
  });
  it('drops after a compaction (shape of a real compact_boundary line)', () => {
    const s = newSession('S');
    const asst = (t: string, tokens: number) => JSON.stringify({ parentUuid: 'p', isSidechain: false, type: 'assistant', timestamp: t,
      message: { model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text: 'x' }], stop_reason: 'end_turn', usage: { input_tokens: 2, cache_read_input_tokens: tokens, cache_creation_input_tokens: 0 } } });
    applyRawLine(s, asst('2026-12-02T10:00:00Z', 180_984), 0);
    expect(s.contextTokens).toBe(180_986);
    applyRawLine(s, JSON.stringify({ parentUuid: null, isSidechain: false, type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', timestamp: '2026-12-02T10:01:00Z',
      compactMetadata: { trigger: 'manual', preTokens: 181267, postTokens: 16676 } }), 0);
    expect(s.contextTokens).toBe(16676);
    applyRawLine(s, asst('2026-12-02T10:02:00Z', 68_143), 0);
    expect(s.contextTokens).toBe(68_145);
  });
});

describe('levels and limits', () => {
  it('normal under 70, amber 70-85, red above 85', () => {
    expect(levelFor(69.9)).toBe('normal');
    expect(levelFor(70)).toBe('amber');
    expect(levelFor(85)).toBe('amber');
    expect(levelFor(85.1)).toBe('red');
    expect(levelFor(null)).toBe('normal');
    expect(contextLevelFor(34.9)).toBe('normal');
    expect(contextLevelFor(35)).toBe('yellow');
    expect(contextLevelFor(49.9)).toBe('yellow');
    expect(contextLevelFor(50)).toBe('amber');
    expect(contextLevelFor(74.9)).toBe('amber');
    expect(contextLevelFor(75)).toBe('red');
    expect(contextLevelFor(null)).toBe('normal');
  });
  it('takes limits from the newest snapshot and drops ones whose reset has passed', () => {
    const now = 1796400000_000;
    const older = snap(1, { rate_limits: { seven_day: { used_percentage: 50, resets_at: 1796497200 } } });
    const newer = snap(2, { rate_limits: { seven_day: { used_percentage: 80, resets_at: 1796497200 }, five_hour: { used_percentage: 35, resets_at: 1796390000 } } });
    const got = accountLimits([older, newer], now);
    expect(got.map((l) => [l.label, l.pct])).toEqual([['Week', 80]]); // five_hour reset already passed: stale
    expect(got[0].level).toBe('amber');
    expect(accountLimits([], now)).toEqual([]);
  });
  it('formats reset times in am/pm, with the weekday when not today', () => {
    const now = new Date(2026, 11, 2, 11, 0).getTime(); // Wednesday 11am local
    expect(formatReset(new Date(2026, 11, 2, 15, 0).getTime(), now)).toBe('3pm');
    expect(formatReset(new Date(2026, 11, 2, 15, 30).getTime(), now)).toBe('3:30pm');
    expect(formatReset(new Date(2026, 11, 5, 12, 0).getTime(), now)).toBe('Saturday 12pm');
    expect(formatReset(new Date(2026, 11, 3, 0, 0).getTime(), now)).toBe('Thursday 12am');
  });
});

describe('hook details', () => {
  const T = Date.parse('2026-12-02T18:00:00Z');
  it('Stop carries the last message: a question becomes a ticket without the transcript line', () => {
    const s = newSession('S');
    applyHookEvent(s, { ts: T, event: 'UserPromptSubmit', session_id: 'S' });
    applyHookEvent(s, { ts: T + 1000, event: 'Stop', session_id: 'S', last_assistant_message: 'Tea or coffee?' });
    expect(ticketFor(s)?.title).toBe('Tea or coffee?');
  });
  it('elicitation and agent_needs_input wait on the user; idle_prompt does not', () => {
    for (const [type, want] of [['elicitation_dialog', 'decision'], ['agent_needs_input', 'decision'], ['idle_prompt', null]] as const) {
      const s = newSession('S');
      applyHookEvent(s, { ts: T, event: 'Notification', session_id: 'S', notification_type: type, message: 'm' });
      expect(ticketFor(s)?.kind ?? null).toBe(want);
    }
  });
});
