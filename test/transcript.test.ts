import { describe, expect, it } from 'vitest';
import {
  applyHookEvent, applyRawLine, deriveStatus, endsInQuestion, isRunning, lineMatters, newSession, parseOptions, questionLine, sameEvent, ticketFor,
} from '../src/core/transcript';

// Lines shaped like real Claude Code 2.1 transcript lines (trimmed to the fields that matter).
const T0 = Date.parse('2026-12-02T18:00:00.000Z');
const ts = (s: number) => new Date(T0 + s * 1000).toISOString();
const user = (s: number, content: unknown, extra: object = {}) =>
  JSON.stringify({ parentUuid: 'p', isSidechain: false, type: 'user', message: { role: 'user', content }, uuid: 'u', timestamp: ts(s), cwd: 'C:\\Users\\x\\IdeaProjects\\demo', sessionId: 'S', ...extra });
const asst = (s: number, content: unknown[], stop: string | null, extra: object = {}) =>
  JSON.stringify({ parentUuid: 'p', isSidechain: false, type: 'assistant', message: { model: 'claude-opus-5-5', role: 'assistant', content, stop_reason: stop }, uuid: 'a', timestamp: ts(s), cwd: 'C:\\Users\\x\\IdeaProjects\\demo', sessionId: 'S', ...extra });
const text = (t: string) => ({ type: 'text', text: t });
const toolUse = (name: string, input: object = { command: 'mkdir x' }) => ({ type: 'tool_use', id: 't1', name, input });
const toolResult = [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }];

function run(lines: string[]) {
  const s = newSession('S');
  for (const l of lines) applyRawLine(s, l, T0);
  return s;
}

describe('applyLine', () => {
  it('a prompt starts a turn: working', () => {
    const s = run([user(0, 'list the files')]);
    expect(s.phase).toBe('working');
    expect(s.lastPrompt).toBe('list the files');
    expect(s.cwd).toBe('C:\\Users\\x\\IdeaProjects\\demo');
    expect(deriveStatus(s, T0 + 1000)).toBe('working');
  });

  it('/compact and its summary start no turn (Story Agent showed Stalled after a /compact, 2026-12-02)', () => {
    const s = run([user(0, 'go'), asst(1, [text('Done.')], 'end_turn'),
      user(10, '<command-name>/compact</command-name> <command-message>compact</command-message>'),
      user(50, 'This session is being continued from a previous conversation...', { isCompactSummary: true }),
      user(51, '<local-command-stdout>Compacted</local-command-stdout>')]);
    expect(s.phase).toBe('idle');
    expect(deriveStatus(s, T0 + 3600_000)).toBe('finished');
  });

  it('an idle_prompt notification ends a turn the transcript left open', () => {
    const s = run([user(0, 'go')]);
    applyHookEvent(s, { ts: T0 + 60_000, event: 'Notification', session_id: 'S', notification_type: 'idle_prompt' });
    expect(s.phase).toBe('idle');
  });

  it('tool use and results keep it working and name the tool', () => {
    const s = run([user(0, 'go'), asst(1, [{ type: 'thinking', thinking: '' }], 'tool_use'), asst(2, [toolUse('Bash')], 'tool_use')]);
    expect(s.phase).toBe('working');
    expect(s.currentTool).toBe('Bash');
    applyRawLine(s, user(3, toolResult), T0);
    expect(s.phase).toBe('working');
  });

  it('end_turn without a question: finished', () => {
    const s = run([user(0, 'go'), asst(5, [text('Done. Three files changed.')], 'end_turn')]);
    expect(s.phase).toBe('idle');
    expect(s.lastAssistantText).toBe('Done. Three files changed.');
    expect(deriveStatus(s, T0 + 3600_000)).toBe('finished');
    expect(ticketFor(s)).toBeNull();
  });

  it('end_turn with a question: waiting on you, with a decision ticket', () => {
    const s = run([user(0, 'go'), asst(5, [text('The inn is up.\n\nWhich overhang do you want?\n1. One block\n2. Two blocks')], 'end_turn')]);
    expect(deriveStatus(s, T0 + 10_000)).toBe('you');
    const t = ticketFor(s)!;
    expect(t.kind).toBe('decision');
    expect(t.title).toBe('Which overhang do you want?');
    expect(t.since).toBe(T0 + 5000);
  });

  it('working with no new lines for N minutes: stalled', () => {
    const s = run([user(0, 'go'), asst(1, [toolUse('Bash')], 'tool_use')]);
    expect(deriveStatus(s, T0 + 9 * 60_000)).toBe('working');
    expect(deriveStatus(s, T0 + 11 * 60_000)).toBe('stalled');
    expect(deriveStatus(s, T0 + 3 * 60_000, { stalledAfterMs: 2 * 60_000 })).toBe('stalled');
  });

  it('an interrupt ends the turn', () => {
    const s = run([user(0, 'go'), asst(1, [toolUse('Bash')], 'tool_use'), user(2, [text('[Request interrupted by user for tool use]')])]);
    expect(s.phase).toBe('idle');
    expect(s.interrupted).toBe(true);
    expect(deriveStatus(s, T0 + 3000)).toBe('finished');
  });

  it('a synthetic "No response requested." ends the turn but keeps the real last text', () => {
    const s = run([
      user(0, 'go'), asst(1, [text('Should I go on?')], 'end_turn'),
      user(2, 'x'), asst(3, [text('No response requested.')], 'stop_sequence', { isApiErrorMessage: true, message: { model: '<synthetic>', role: 'assistant', content: [text('No response requested.')], stop_reason: 'stop_sequence' } }),
    ]);
    expect(s.phase).toBe('idle');
    expect(s.lastAssistantText).toBe('Should I go on?');
  });

  it('a task notification or message from another session starts a turn but is not the prompt', () => {
    const s = run([user(0, 'real prompt'), asst(1, [text('ok')], 'end_turn'), user(5, '<task-notification>\n<task-id>b1</task-id>')]);
    expect(s.phase).toBe('working');
    expect(s.lastPrompt).toBe('real prompt');
  });

  it('meta user lines (skill bodies) do not start a turn', () => {
    const s = run([user(0, 'go'), asst(1, [text('ok')], 'end_turn'), user(2, [text('Base directory for this skill')], { isMeta: true })]);
    expect(s.phase).toBe('idle');
  });

  it('sidechain lines are ignored', () => {
    const s = run([user(0, 'go'), asst(1, [text('Done')], 'end_turn'), user(2, 'sub prompt', { isSidechain: true })]);
    expect(s.phase).toBe('idle');
  });

  it('turn_duration marks the end of a turn', () => {
    const s = run([user(0, 'go'), JSON.stringify({ type: 'system', subtype: 'turn_duration', durationMs: 100, timestamp: ts(4), isSidechain: false })]);
    expect(s.phase).toBe('idle');
  });

  it('titles: custom > agent name > ai title', () => {
    const s = run([JSON.stringify({ type: 'ai-title', aiTitle: 'AI', sessionId: 'S' })]);
    expect(s.title).toBe('AI');
    applyRawLine(s, JSON.stringify({ type: 'agent-name', agentName: 'roads', sessionId: 'S' }), T0);
    expect(s.title).toBe('roads');
    applyRawLine(s, JSON.stringify({ type: 'custom-title', customTitle: 'Mine', sessionId: 'S' }), T0);
    expect(s.title).toBe('Mine');
  });

  it('skips the huge bookkeeping lines without parsing them, ignores broken lines', () => {
    expect(lineMatters('{"type":"api-request-blob","sessionId":"x"}')).toBe(false);
    expect(lineMatters('{"type":"data-flow-records","v":1}')).toBe(false);
    expect(lineMatters('{"type":"ai-title","aiTitle":"x"}')).toBe(true);
    expect(lineMatters('{"parentUuid":"x","type":"user"}')).toBe(true);
    const s = newSession('S');
    expect(applyRawLine(s, '{"parentUuid":"x", broken', T0)).toBe(false);
  });
});

describe('hook events', () => {
  it('a permission notification puts the session on the waiting list until the tool result arrives', () => {
    const s = run([user(0, 'go'), asst(1, [toolUse('Bash')], 'tool_use')]);
    applyHookEvent(s, { ts: T0 + 2000, event: 'Notification', session_id: 'S', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' });
    expect(deriveStatus(s, T0 + 60 * 60_000)).toBe('you'); // never stalled while it waits for you
    expect(ticketFor(s)!.kind).toBe('permission');
    expect(ticketFor(s)!.title).toBe('Allow Bash: mkdir x?');
    applyRawLine(s, user(30, toolResult), T0);
    expect(deriveStatus(s, T0 + 31_000)).toBe('working');
    expect(ticketFor(s)).toBeNull();
  });

  it('an idle notification is not a permission ticket', () => {
    const s = run([user(0, 'go'), asst(1, [text('Done.')], 'end_turn')]);
    applyHookEvent(s, { ts: T0 + 60_000, event: 'Notification', session_id: 'S', notification_type: 'idle_prompt', message: 'Claude is waiting for your input' });
    expect(ticketFor(s)).toBeNull();
  });

  it('events older than the newest transcript line do not override it (start-up ordering)', () => {
    const s = run([user(0, 'go'), asst(1, [toolUse('Bash')], 'tool_use'), user(30, toolResult)]);
    applyHookEvent(s, { ts: T0 + 2000, event: 'Notification', session_id: 'S', notification_type: 'permission_prompt', message: 'perm' });
    expect(s.permission).toBeNull();
    applyHookEvent(s, { ts: T0 + 2000, event: 'Stop', session_id: 'S' });
    expect(s.phase).toBe('working');
  });

  it('SessionEnd ends it; a later line (resume) brings it back', () => {
    const s = run([user(0, 'go'), asst(1, [text('Done.')], 'end_turn')]);
    applyHookEvent(s, { ts: T0 + 5000, event: 'SessionEnd', session_id: 'S', reason: 'prompt_input_exit' });
    expect(deriveStatus(s, T0 + 6000)).toBe('ended');
    applyRawLine(s, user(10, 'again'), T0);
    expect(deriveStatus(s, T0 + 11_000)).toBe('working');
  });

  it('UserPromptSubmit starts work before the transcript line lands', () => {
    const s = run([user(0, 'go'), asst(1, [text('Done.')], 'end_turn')]);
    applyHookEvent(s, { ts: T0 + 5000, event: 'UserPromptSubmit', session_id: 'S' });
    expect(s.phase).toBe('working');
  });
});

describe('endsInQuestion', () => {
  const yes = [
    'Which overhang do you want?',
    'All done. Should I commit it?',
    'Here is the plan.\n\nWant me to start on step 2?\n',
    'I can do either:\n\nWhich do you want:\n1. Keep the combo\n2. Add a sweeper',
    'Pick one:\n  a. Two lifegain cards\n  b. A fourth sweeper',
    'Two ways to go.\n\n**Which one?**',
    'Is this the right file (`src/x.ts`)?',
    'Let me know which you prefer.',
  ];
  const no = [
    'Done. Three files changed and the tests pass.',
    'Why did it fail? Because the path was wrong. Fixed it, tests pass.\n\nCommitted as abc123.\nPushed to main.\nAll green.\nNothing left to do.',
    'The steps were:\n1. read the file\n2. fix it',
    '',
  ];
  for (const t of yes) it(`yes: ${JSON.stringify(t).slice(0, 50)}`, () => expect(endsInQuestion(t)).toBe(true));
  for (const t of no) it(`no: ${JSON.stringify(t).slice(0, 50)}`, () => expect(endsInQuestion(t)).toBe(false));

  it('questionLine picks the question, not the options', () => {
    expect(questionLine('Intro.\nWhich do you want?\n1. a\n2. b')).toBe('Which do you want?');
    expect(questionLine('Pick one:\n  a. x\n  b. y')).toBe('Pick one:');
  });
});

describe('context size', () => {
  it('takes the prompt size from the newest real assistant usage', () => {
    const s = run([asst(1, [text('hi')], 'end_turn', { message: { model: 'claude-opus-5-5', role: 'assistant', content: [text('hi')], stop_reason: 'end_turn', usage: { input_tokens: 2, cache_read_input_tokens: 1000, cache_creation_input_tokens: 30, output_tokens: 50 } } })]);
    expect(s.contextTokens).toBe(1032);
    expect(s.model).toBe('claude-opus-5-5');
  });
});

describe('question pane material', () => {
  it('keeps the last steps (prompt, tool calls, text) for the run-up', () => {
    const s = run([
      user(0, 'remake the inn'),
      asst(1, [toolUse('Read', { file_path: 'kit/inn.py' })], 'tool_use'),
      user(2, toolResult),
      asst(3, [text('The inn is up.\n\nWhich overhang?\na. 1 block\nb. 2 blocks')], 'end_turn'),
    ]);
    expect(s.steps.map((x) => x.k)).toEqual(['you', 'tool', 'agent']);
    expect(s.steps[1].t).toBe('Read: kit/inn.py');
    const t = ticketFor(s)!;
    expect(t.steps).toHaveLength(3);
    expect(t.options).toEqual(['a. 1 block', 'b. 2 blocks']);
    expect(t.key).toBe(`S:${t.since}`);
  });
  it('caps the steps', () => {
    const lines = [user(0, 'go')];
    for (let i = 1; i < 20; i++) lines.push(asst(i, [toolUse('Bash', { command: `echo ${i}` })], 'tool_use'));
    const s = run(lines);
    expect(s.steps).toHaveLength(8);
    expect(s.steps[7].t).toBe('Bash: echo 19');
  });
});

describe('parseOptions', () => {
  it('reads a trailing list, or a list followed by one closing line', () => {
    expect(parseOptions('Which?\n1. Keep\n2. Swap')).toEqual(['1. Keep', '2. Swap']);
    expect(parseOptions('Pick:\n- a) tea\n- b) coffee\nWhich do you want?')).toEqual(['a) tea', 'b) coffee']);
    expect(parseOptions('**Which one?**\n  a. **One**\n  b. Two')).toEqual(['a. One', 'b. Two']);
  });
  it('no list, or a single item: nothing', () => {
    expect(parseOptions('Should I commit it?')).toEqual([]);
    expect(parseOptions('Do it?\n1. yes')).toEqual([]);
  });
});

describe('sameEvent', () => {
  it('a second copy of an event within 2 s is the same event', () => {
    const a = { ts: 1000, event: 'Stop', session_id: 'S' };
    expect(sameEvent(a, { ...a, ts: 1004 })).toBe(true);
    expect(sameEvent(a, { ...a, ts: 4000 })).toBe(false);
    expect(sameEvent(a, { ...a, ts: 1004, session_id: 'T' })).toBe(false);
    expect(sameEvent({ ...a, event: 'Notification', notification_type: 'permission_prompt' }, { ...a, event: 'Notification', notification_type: 'idle_prompt', ts: 1001 })).toBe(false);
    expect(sameEvent(undefined, a)).toBe(false);
  });
});

describe('background tasks', () => {
  it('counts the running entries of the last Stop (real shape)', () => {
    const s = newSession('S');
    applyHookEvent(s, { ts: T0, event: 'Stop', session_id: 'S', background_tasks: [
      { id: 'bkqsnitde', type: 'shell', status: 'running', description: 'counter', command: 'for i in ...' },
      { id: 'b2', type: 'shell', status: 'completed' },
      { id: 'b3', type: 'agent' },
    ] });
    expect(s.backgroundTasks).toBe(2);
    applyHookEvent(s, { ts: T0 + 5000, event: 'Stop', session_id: 'S', background_tasks: [] });
    expect(s.backgroundTasks).toBe(0);
  });
  it('does not count the monitor armed on publishing an artifact as work', () => {
    const s = newSession('S');
    applyHookEvent(s, { ts: T0, event: 'Stop', session_id: 'S', background_tasks: [
      { id: 'm1', type: 'monitor', status: 'running', description: 'live updates for artifact https://claude.ai/artifact/x (auto-armed on publish)' },
      { id: 'm2', type: 'monitor', status: 'running', description: 'wait for the build' },
    ] });
    expect(s.backgroundOther).toBe(1);
  });
});

describe('running or not', () => {
  it('takes the claude pid from any event, newest wins', () => {
    const s = newSession('S');
    applyHookEvent(s, { ts: T0, event: 'SessionStart', session_id: 'S', claude_pid: 111, claude_started: 5 });
    applyHookEvent(s, { ts: T0 - 10, event: 'Stop', session_id: 'S', claude_pid: 99, claude_started: 1 });
    expect([s.pid, s.pidStarted]).toEqual([111, 5]);
  });
  it('everything is listed except what has ended (hosted: the pty decides)', () => {
    expect(isRunning({ liveness: 'dead' }, true)).toBe(true);
    expect(isRunning({ liveness: 'alive' }, false)).toBe(false);
    expect(isRunning({ liveness: 'alive' }, null)).toBe(true);
    expect(isRunning({ liveness: 'unknown' }, null)).toBe(true);
    expect(isRunning({ liveness: 'dead' }, null)).toBe(false);
  });
});

describe('subagents', () => {
  it('reads a subagent transcript tail', async () => {
    const { subagentWorking } = await import('../src/core/subagents');
    const a = (stop: string | null) => JSON.stringify({ parentUuid: 'p', isSidechain: true, type: 'assistant', message: { stop_reason: stop, content: [] } });
    const u = JSON.stringify({ parentUuid: 'p', isSidechain: true, type: 'user', message: { content: [{ type: 'tool_result' }] } });
    expect(subagentWorking([u, a('end_turn')])).toBe(false);
    expect(subagentWorking([a('end_turn'), u])).toBe(true); // a message or tool result just came in
    expect(subagentWorking([u, a('tool_use'), '{"type":"attachment"}'])).toBe(true);
    expect(subagentWorking([u, a(null)])).toBe(true); // still streaming
    expect(subagentWorking(['{"type":"mode"}'])).toBe(null);
    // SubagentHandback's result ends the subagent's turn: done, not working (Solcruz builder showed "Subagents working", 2026-12-02)
    const handback = JSON.stringify({ type: 'user', toolEndsTurn: true, message: { content: [{ type: 'tool_result' }] } });
    expect(subagentWorking([a('tool_use'), handback])).toBe(false);
    // A teammate that approved shutdown exits; its last line is that tool result (todo rework, 2026-12-04)
    const shutdown = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result' }] }, toolUseResult: { success: true, message: 'Shutdown approved. Agent x is now exiting.', request_id: 'shutdown-1796429023598@x' } });
    expect(subagentWorking([a('tool_use'), shutdown])).toBe(false);
  });
});
