// Pure derivation of a session's state from Claude Code transcript lines and fleet hook events.
// No Electron, no fs: a Rust backend can port this one-to-one. Formats are documented in docs/NOTES.md.

export type Phase = 'working' | 'idle';
export type Status = 'working' | 'you' | 'finished' | 'stalled' | 'ended';
export type TicketKind = 'decision' | 'permission' | 'review';

import { applyMessageLine, newMsgLog, type MsgLog } from './messages';

export interface SessionState {
  /** SendMessage calls and peer messages received (src/core/messages.ts). */
  msgs: MsgLog;
  /** Started by an agent's test run (its hooks said so). */
  test: boolean;
  sessionId: string;
  cwd: string | null;
  title: string | null; // custom-title > agent-name > ai-title
  aiTitle: string | null;
  customTitle: string | null;
  agentName: string | null;
  lastActivity: number; // ms epoch of the newest line or event seen
  lastLineAt: number; // ms epoch of the newest transcript line with a timestamp
  phase: Phase;
  phaseSince: number; // when the phase last changed (turn start / turn end)
  currentTool: string | null; // tool(s) the agent is waiting on, while working
  currentToolInput: string | null; // short form of the newest tool call's input (command, file path)
  lastAssistantText: string | null; // text of the newest assistant message that had text
  lastPrompt: string | null; // newest real prompt from the user
  endedInQuestion: boolean; // the last finished turn ended with a question to the user
  interrupted: boolean; // the last turn was stopped by the user (Esc)
  permission: { since: number; message: string; type: string } | null; // from a Notification hook (needs the user)
  ended: boolean; // SessionEnd hook seen, and no transcript line since
  endedAt: number;
  model: string | null; // model of the newest real assistant message
  contextTokens: number | null; // prompt size of the newest assistant message (input + cache read + cache write)
  contextAt: number; // when contextTokens was last set
  backgroundTasks: number;
  /** Running background tasks at the last Stop that are not agents (shells, monitors); agents are read from their transcripts. */
  backgroundOther: number;
  pid: number | null; // the claude process, from the hooks
  pidStarted: number | null;
  pidAt: number; // time of the event that told us // background shells / agents still running at the last Stop (from the hook's background_tasks)
  steps: Step[]; // the last few things that happened (prompt, tool calls, text), oldest first, for the question pane's run-up
}

export interface Step { k: 'you' | 'tool' | 'agent'; t: string }
const MAX_STEPS = 8;

function pushStep(s: SessionState, k: Step['k'], t: string): void {
  s.steps.push({ k, t: t.length > 2000 ? t.slice(0, 2000) + ' ...' : t });
  if (s.steps.length > MAX_STEPS) s.steps.splice(0, s.steps.length - MAX_STEPS);
}

export function newSession(sessionId: string): SessionState {
  return {
    sessionId, cwd: null, title: null, aiTitle: null, customTitle: null, agentName: null,
    lastActivity: 0, lastLineAt: 0, phase: 'idle', phaseSince: 0, currentTool: null, currentToolInput: null, lastAssistantText: null,
    lastPrompt: null, endedInQuestion: false, interrupted: false, permission: null, ended: false, endedAt: 0, model: null, contextTokens: null, contextAt: 0, backgroundTasks: 0, backgroundOther: 0, msgs: newMsgLog(), test: false, pid: null, pidStarted: null, pidAt: 0, steps: [],
  };
}

// Line types that never change the state. They can be skipped before JSON.parse: these lines all start
// with {"type":"<name>" and some are megabytes long (api-request-blob, data-flow-records).
const SKIP_TYPES = new Set([
  'api-request', 'api-request-blob', 'api-request-shape', 'data-flow-records', 'file-history-snapshot',
  'file-history-delta', 'mode', 'permission-mode', 'session-owner', 'atis-latch', 'tools-used',
  'artifact-autoreact-ledger', 'bridge-session', 'derived-from', 'queue-operation',
]);

/** Cheap pre-check on a raw line: false when the line can be skipped without parsing. */
export function lineMatters(raw: string): boolean {
  if (!raw.startsWith('{"type":"')) return true;
  const end = raw.indexOf('"', 9);
  if (end < 0) return true;
  return !SKIP_TYPES.has(raw.slice(9, end));
}

function parseTime(ts: unknown): number {
  if (typeof ts !== 'string') return 0;
  const t = Date.parse(ts);
  return Number.isFinite(t) ? t : 0;
}

function refreshTitle(s: SessionState): void {
  s.title = s.customTitle ?? s.agentName ?? s.aiTitle;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && typeof b === 'object' && (b as { type?: string }).type === 'text')
    .map((b) => (b as { text?: string }).text ?? '')
    .join('\n');
}

function setPhase(s: SessionState, phase: Phase, at: number): void {
  if (s.phase !== phase) {
    s.phase = phase;
    s.phaseSince = at;
  }
}

// Text the harness injects as a "user" line that is not the user typing.
const NOT_A_PROMPT = /^\s*(<task-notification>|<local-command|<command-name>|<system-reminder>|Another Claude session sent a message|Caveat:)/;
const INTERRUPTED = /^\[Request interrupted by user/;

/**
 * Apply one parsed transcript line. `now` is used only when the line has no timestamp of its own
 * (title lines etc.), so pass the file's mtime or the time it was read.
 */
export function applyLine(s: SessionState, o: Record<string, unknown>, now: number): void {
  const type = o.type as string | undefined;
  if (o.isSidechain === true) return; // subagent traffic inside a main transcript
  const stamped = parseTime(o.timestamp);
  const at = stamped || now;
  if (stamped) s.lastLineAt = Math.max(s.lastLineAt, stamped);
  if (s.ended && (type === 'user' || type === 'assistant') && at > s.endedAt) s.ended = false; // resumed
  if (typeof o.cwd === 'string' && o.cwd) s.cwd = o.cwd;
  if (type === 'user' || type === 'assistant') applyMessageLine(s.msgs, o, at);

  switch (type) {
    case 'ai-title': s.aiTitle = (o.aiTitle as string) ?? s.aiTitle; refreshTitle(s); return;
    case 'custom-title': s.customTitle = (o.customTitle as string) ?? s.customTitle; refreshTitle(s); return;
    case 'agent-name': s.agentName = (o.agentName as string) ?? s.agentName; refreshTitle(s); return;
    case 'last-prompt': return; // a copy of the prompt; the user line itself carries the time
    case 'system': {
      s.lastActivity = Math.max(s.lastActivity, at);
      // turn_duration is written when a turn ends.
      if (o.subtype === 'turn_duration') { setPhase(s, 'idle', at); s.currentTool = null; s.currentToolInput = null; }
      // After /compact (or auto-compact) the context drops at once; the next assistant usage confirms it.
      if (o.subtype === 'compact_boundary') {
        const post = (o.compactMetadata as { postTokens?: unknown } | undefined)?.postTokens;
        if (typeof post === 'number') { s.contextTokens = post; s.contextAt = at; }
      }
      return;
    }
    case 'attachment':
      s.lastActivity = Math.max(s.lastActivity, at);
      return;
    case 'user': {
      s.lastActivity = Math.max(s.lastActivity, at);
      if (s.permission && at >= s.permission.since) s.permission = null; // whatever was asked has been answered
      const msg = o.message as { content?: unknown } | undefined;
      const content = msg?.content;
      const isToolResult = Array.isArray(content) && content.some((b) => (b as { type?: string })?.type === 'tool_result');
      const text = textOf(content);
      if (INTERRUPTED.test(text)) {
        setPhase(s, 'idle', at);
        s.interrupted = true;
        s.endedInQuestion = false;
        s.currentTool = null; s.currentToolInput = null;
        return;
      }
      if (isToolResult) { setPhase(s, 'working', at); return; }
      if (o.isMeta === true) return; // skill bodies, injected context
      // A local command (/compact, /rename, ...), its output, and the summary /compact leaves start no turn: after a /compact the
      // session sits idle, and these lines made it look Working and then Stalled (Story Agent, 2026-12-02). A command that does
      // start a turn (a skill) is followed by assistant lines, which set Working anyway.
      if (o.isCompactSummary === true || /^\s*(<local-command|<command-name>)/.test(text)) return;
      if (text && !NOT_A_PROMPT.test(text)) { s.lastPrompt = text; pushStep(s, 'you', text); }
      // Any other user line (a prompt, a task notification, a message from another session) starts a turn.
      setPhase(s, 'working', at);
      s.interrupted = false;
      s.endedInQuestion = false;
      s.currentTool = null; s.currentToolInput = null;
      return;
    }
    case 'assistant': {
      s.lastActivity = Math.max(s.lastActivity, at);
      if (s.permission && at >= s.permission.since) s.permission = null;
      const msg = (o.message ?? {}) as { content?: unknown; stop_reason?: string | null; model?: string; usage?: Record<string, unknown> };
      const synthetic = msg.model === '<synthetic>' || o.isApiErrorMessage === true;
      if (!synthetic && msg.usage) {
        const n = (k: string) => (typeof msg.usage![k] === 'number' ? (msg.usage![k] as number) : 0);
        s.contextTokens = n('input_tokens') + n('cache_read_input_tokens') + n('cache_creation_input_tokens');
        s.contextAt = at;
        if (msg.model) s.model = msg.model;
      }
      const text = textOf(msg.content).trim();
      if (text && !synthetic) { s.lastAssistantText = text; pushStep(s, 'agent', text); }
      const uses = Array.isArray(msg.content)
        ? (msg.content.filter((b) => (b as { type?: string })?.type === 'tool_use') as { name?: string; input?: unknown }[])
        : [];
      for (const u of uses) {
        const inp = toolInputSummary(u.input);
        pushStep(s, 'tool', `${u.name ?? '?'}${inp ? ': ' + inp : ''}`);
      }
      const tools = uses.map((b) => b.name ?? '?');
      if (msg.stop_reason === 'end_turn' || msg.stop_reason === 'stop_sequence' || msg.stop_reason === 'max_tokens' || synthetic) {
        setPhase(s, 'idle', at);
        s.currentTool = null; s.currentToolInput = null;
        s.interrupted = false;
        if (!synthetic) s.endedInQuestion = !!text && endsInQuestion(text);
      } else {
        setPhase(s, 'working', at);
        if (tools.length) { s.currentTool = tools.join(', '); s.currentToolInput = toolInputSummary(uses[uses.length - 1].input); }
      }
      return;
    }
    default:
      return;
  }
}

/** Parse a raw line and apply it. Returns false for lines that were skipped or unparseable. */
export function applyRawLine(s: SessionState, raw: string, now: number): boolean {
  if (!raw || !lineMatters(raw)) return false;
  let o: unknown;
  try { o = JSON.parse(raw); } catch { return false; }
  if (!o || typeof o !== 'object') return false;
  applyLine(s, o as Record<string, unknown>, now);
  return true;
}

// ---- hook events (~/.claude/fleet/events.jsonl, written by hooks/fleet-hook.mjs) ----

export interface HookEvent {
  ts: number; // ms epoch, stamped by the hook script
  event: string; // hook_event_name
  session_id: string;
  cwd?: string;
  transcript_path?: string;
  notification_type?: string;
  message?: string;
  source?: string;
  reason?: string;
  last_assistant_message?: string; // Stop
  background_tasks?: unknown[]; // Stop
  test?: boolean; // started by an agent's test run of the app (AGENT_IDE_TEST=1)
  claude_pid?: number; // the claude process (hook walks up to it); with its start time, to tell pid reuse apart
  claude_started?: number;
}

const NEEDS_USER = new Set(['permission_prompt', 'elicitation_dialog', 'agent_needs_input']);

export function applyHookEvent(s: SessionState, e: HookEvent): void {
  s.lastActivity = Math.max(s.lastActivity, e.ts);
  if (e.cwd && !s.cwd) s.cwd = e.cwd;
  if (e.test === true) s.test = true;
  // The process is known from any event, in any order: keep the newest.
  if (typeof e.claude_pid === 'number' && e.ts >= s.pidAt) { s.pid = e.claude_pid; s.pidStarted = e.claude_started ?? null; s.pidAt = e.ts; }
  // Events and transcript lines are read from two files, so they can arrive out of order (always at start-up).
  // A transcript line newer than the event already says what happened after it.
  if (e.event !== 'SessionEnd' && e.event !== 'SessionStart' && e.ts < s.lastLineAt) return;
  switch (e.event) {
    case 'SessionStart':
      s.ended = false;
      return;
    case 'UserPromptSubmit':
      s.permission = null;
      s.ended = false;
      setPhase(s, 'working', e.ts);
      return;
    case 'Notification': {
      // permission_prompt, elicitation_dialog (an MCP server asks), agent_needs_input: all wait on the user.
      // idle_prompt: the session sits at its prompt waiting for input, so no turn is running whatever the transcript suggested.
      const type = e.notification_type ?? (/permission/i.test(e.message ?? '') ? 'permission_prompt' : '');
      if (NEEDS_USER.has(type)) s.permission = { since: e.ts, message: e.message ?? 'Waiting for you', type };
      else if (type === 'idle_prompt' && s.phase === 'working' && e.ts >= s.lastActivity) setPhase(s, 'idle', e.ts);
      return;
    }
    case 'Stop':
      s.permission = null;
      // Entries look like {id, type: "shell", status: "running", description, command}; count the ones still running.
      if (Array.isArray(e.background_tasks)) {
        const running = e.background_tasks.filter((t) => {
          const st = t && typeof t === 'object' ? (t as { status?: unknown }).status : undefined;
          return typeof st !== 'string' || st === 'running' || st === 'pending';
        });
        s.backgroundTasks = running.length;
        // A teammate stays "running" while it sits idle waiting for messages, so agents are judged by their transcripts instead.
        // The monitor Claude Code arms by itself on publishing an artifact ("live updates for artifact ...") runs for good and is
        // no work either (Solcruz builder showed "Subagents working" for it, 2026-12-02).
        s.backgroundOther = running.filter((t) => {
          const o = t && typeof t === 'object' ? (t as { type?: unknown; description?: unknown }) : {};
          if (typeof o.type === 'string' && /agent|teammate/i.test(o.type)) return false;
          return !(o.type === 'monitor' && typeof o.description === 'string' && /^live updates for artifact|auto-armed on publish/i.test(o.description));
        }).length;
      }
      // Stop carries the final message: no need to wait for the transcript line.
      if (typeof e.last_assistant_message === 'string' && e.last_assistant_message.trim()) {
        s.lastAssistantText = e.last_assistant_message.trim();
        s.endedInQuestion = endsInQuestion(s.lastAssistantText);
        s.interrupted = false;
      }
      setPhase(s, 'idle', e.ts);
      s.currentTool = null; s.currentToolInput = null;
      return;
    case 'SessionEnd':
      if (e.ts < s.lastLineAt) return; // lines after the end: it was resumed
      s.ended = true;
      s.endedAt = e.ts;
      s.permission = null;
      setPhase(s, 'idle', e.ts);
      return;
    default:
      return;
  }
}

// ---- derived view ----

export interface StatusOptions { stalledAfterMs: number }
export const DEFAULT_STATUS_OPTIONS: StatusOptions = { stalledAfterMs: 10 * 60_000 };

export function deriveStatus(s: SessionState, now: number, opt: StatusOptions = DEFAULT_STATUS_OPTIONS): Status {
  if (s.ended) return 'ended';
  if (s.permission) return 'you';
  if (s.phase === 'working') return now - s.lastActivity > opt.stalledAfterMs ? 'stalled' : 'working';
  return s.endedInQuestion ? 'you' : 'finished';
}

export interface Ticket {
  sessionId: string;
  kind: TicketKind;
  since: number;
  key: string; // sessionId:since, stable while the ticket is open (the user's Close is remembered by it)
  title: string; // the question line itself
  context: string; // the agent's last message (run-up + question)
  steps: Step[]; // the agent's last steps before the question, oldest first
  options: string[]; // answer options listed at the end of the question ("a. ...", "1. ..."), if any
  source?: 'agent' | 'derived'; // made by the agent with ask, or derived here from the transcript / hooks (default)
  ticketId?: string; // the ticket file's id, for agent tickets
}

/** The "Waiting on you" ticket this session implies, if any. */
export function ticketFor(s: SessionState): Ticket | null {
  if (s.ended) return null;
  const base = (kind: TicketKind, since: number, title: string, context: string): Ticket =>
    ({ sessionId: s.sessionId, kind, since, key: `${s.sessionId}:${since}`, title, context, steps: s.steps.slice(), options: kind === 'decision' ? parseOptions(context) : [] });
  if (s.permission) {
    // The hook's message is generic ("Claude needs your permission"); the transcript knows which tool and what for.
    if (s.permission.type !== 'permission_prompt') return base('decision', s.permission.since, s.permission.message, s.lastAssistantText ?? '');
    const title = s.currentTool ? `Allow ${s.currentTool}${s.currentToolInput ? ': ' + s.currentToolInput : ''}?` : s.permission.message;
    return base('permission', s.permission.since, title, s.lastAssistantText ?? '');
  }
  if (s.phase === 'idle' && s.endedInQuestion && s.lastAssistantText) {
    return base('decision', s.phaseSince, questionLine(s.lastAssistantText), s.lastAssistantText);
  }
  return null;
}

/** The options listed at the end of a question: "a. One block" / "1) Keep it" / "- b. Two". Empty when there is no such list. */
export function parseOptions(text: string): string[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  // The list ends the message, or is followed by one closing line ("Which do you want?").
  for (const end of [lines.length, lines.length - 1]) {
    const out: string[] = [];
    for (let i = end - 1; i >= 0; i--) {
      const l = stripMd(lines[i]);
      if (!OPTION.test(l)) break;
      out.unshift(l.replace(/^[-*]\s+/, ''));
    }
    if (out.length >= 2) return out;
  }
  return [];
}

/** One line describing a tool call's input: the command, the file, the pattern, or a cut JSON. */
export function toolInputSummary(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null;
  const o = input as Record<string, unknown>;
  for (const k of ['command', 'file_path', 'path', 'pattern', 'url', 'description', 'prompt']) {
    if (typeof o[k] === 'string' && o[k]) return (o[k] as string).split(/\r?\n/)[0].slice(0, 160);
  }
  const j = JSON.stringify(o);
  return j === '{}' ? null : j.slice(0, 160);
}

// ---- the question heuristic ----

function stripMd(line: string): string {
  return line.replace(/[*_`>#]+/g, '').replace(/\s+$/, '').trim();
}

const ASKING = /\b(which|what|should i|shall i|do you want|would you like|want me to|or should|ok to|okay to|can i|may i|is that ok|are you ok|let me know|tell me|your call|pick one|choose)\b/i;
const OPTION = /^\s*(?:[-*]\s+)?(?:\(?[a-z1-9]\)|[a-z1-9][.)])\s+\S/i;

/**
 * Heuristic: did this assistant message end by asking the user something?
 * True when one of the last few lines ends with "?", or the message ends with a list of options
 * (1. / a. / a)) introduced by a line that reads like a request for a choice.
 */
export function endsInQuestion(text: string): boolean {
  const lines = text.split(/\r?\n/).map(stripMd).filter((l) => l.length > 0);
  if (lines.length === 0) return false;
  const tail = lines.slice(-4);
  if (tail.some((l) => /\?["')\]]*$/.test(l))) return true;
  // Trailing options list: walk back over option lines, then look at the line that introduces them.
  let i = lines.length - 1;
  let options = 0;
  while (i >= 0 && OPTION.test(lines[i])) { options++; i--; }
  if (options >= 2 && i >= 0) {
    const intro = lines[i];
    if (/\?$/.test(intro) || (/:$/.test(intro) && ASKING.test(intro))) return true;
  }
  // A closing line like "Let me know which you want." or "Your call."
  const last = lines[lines.length - 1];
  if (/^(let me know|tell me|your call|say (the word|go|which))/i.test(last)) return true;
  return false;
}

/** The line that carries the question, for the ticket title. */
export function questionLine(text: string): string {
  const lines = text.split(/\r?\n/).map(stripMd).filter((l) => l.length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/\?["')\]]*$/.test(lines[i]) && !OPTION.test(lines[i])) return lines[i];
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!OPTION.test(lines[i])) return lines[i];
  }
  return lines[lines.length - 1] ?? '';
}

/**
 * Two copies of one hook (a global install plus a per-session one, or a hook listed twice) write the same event twice, a few
 * milliseconds apart. The second is the same event if it matches the previous one of the same session and kind within 2 s.
 */
export function sameEvent(prev: HookEvent | undefined, e: HookEvent): boolean {
  if (!prev) return false;
  return prev.session_id === e.session_id && prev.event === e.event && prev.notification_type === e.notification_type &&
    prev.source === e.source && prev.reason === e.reason && Math.abs(e.ts - prev.ts) < 2000;
}

/** Is the session's claude process running? alive / dead (ended, or its process is gone) / unknown (no process known). */
export type Liveness = 'alive' | 'dead' | 'unknown';

/**
 * Whether a session is listed (Status column, waiting list): everything except the ended ones (his rule, 2026-12-02: "just
 * filter out the ones marked ended"). A hosted session is ended when its pty has exited; any other when a SessionEnd was seen
 * or its claude process (pid from the hooks) is gone.
 */
export function isRunning(v: { liveness: Liveness }, hostedAlive: boolean | null): boolean {
  if (hostedAlive !== null) return hostedAlive;
  return v.liveness !== 'dead';
}
