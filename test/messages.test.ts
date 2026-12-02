import { describe, expect, it } from 'vitest';
import { applyMessageLine, buildFeed, newMsgLog } from '../src/core/messages';

// Shapes copied from real transcripts (Claude Code 2.1.334, test sessions B -> A, 2026-12-02).
const send = (id: string, to: string, message: string) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'SendMessage', input: { to, message, recipient: to } }] } });
const result = (id: string, text: string) => ({ type: 'user', message: { content: [{ tool_use_id: id, type: 'tool_result', content: [{ type: 'text', text }] }] } });
const peer = (msgId: string, name: string, body: string) => ({ type: 'user', isMeta: true, message: { content: 'Another Claude session sent a message: ...' }, origin: { kind: 'peer', from: 'uds:x', msg_id: msgId, name, body } });

describe('messages feed', () => {
  it('joins sender and receiver by msg_id; failed and unread states; teammate messages left out', () => {
    const b = newMsgLog(), a = newMsgLog();
    applyMessageLine(b, send('t1', 'envtest-6e', 'old name test'), 1);
    applyMessageLine(b, result('t1', "Error: no session 'envtest-6e' is reachable."), 2);
    applyMessageLine(b, send('t2', 'alpha-test', 'new name test'), 3);
    applyMessageLine(b, result('t2', JSON.stringify({ success: true, message: '“new name test” → alpha-test (... not yet read ...)', msg_id: 'm2' })), 4);
    applyMessageLine(b, send('t3', 'alpha-test', 'second'), 5);
    applyMessageLine(b, result('t3', JSON.stringify({ success: true, message: 'x', msg_id: 'm3' })), 6);
    applyMessageLine(b, send('t4', 'team-lead', 'to my lead'), 7);
    applyMessageLine(b, result('t4', JSON.stringify({ success: true, message: 'inbox', msg_id: 'm4', routing: { sender: 'x' } })), 8);
    applyMessageLine(a, peer('m2', 'envtest-68', 'new name test'), 9);
    const feed = buildFeed(new Map([['B', b], ['A', a]]), [
      { sessionId: 'A', address: 'alpha-test', title: 'A things', ended: false },
      { sessionId: 'B', address: 'envtest-68', title: 'B things', ended: false },
    ]);
    expect(feed.map((f) => [f.body, f.status, f.from.name, f.to.name, f.to.sessionId])).toEqual([
      ['second', 'delivered', 'envtest-68', 'alpha-test', 'A'],
      ['new name test', 'read', 'envtest-68', 'alpha-test', 'A'],
      ['old name test', 'failed', 'envtest-68', 'envtest-6e', null],
    ]);
    expect(feed[2].flags[0]).toMatch(/not delivered: Error: no session/);
  });

  it('flags a message that names another session, and one to an ended session', () => {
    const b = newMsgLog();
    applyMessageLine(b, send('t1', 'alpha-test', 'story-agent: here is the quest draft you asked for'), 1);
    applyMessageLine(b, result('t1', JSON.stringify({ success: true, message: 'x', msg_id: 'm1' })), 2);
    const sessions = [
      { sessionId: 'A', address: 'alpha-test', title: 'A things', ended: true },
      { sessionId: 'B', address: 'envtest-68', title: 'B things', ended: false },
      { sessionId: 'S', address: 'story-agent', title: 'story-agent', ended: false },
    ];
    const [f] = buildFeed(new Map([['B', b]]), sessions);
    expect(f.flags).toEqual(['alpha-test has ended', 'may be meant for story-agent']);
    expect(f.meantFor).toBe('S');
  });
});

describe('misroute cues', () => {
  const sessions = [
    { sessionId: '11111111-a', address: 'cobblemon-adventure-world-29', title: 'IDE agent', ended: false },
    { sessionId: '59a386c6-b', address: 'solcruz-builder', title: 'Solcruz builder', ended: false },
    { sessionId: '9acf417b-c', address: 'psionic-builder', title: 'Minecraft rails, paths', ended: false },
  ];
  const one = (body: string) => {
    const log = newMsgLog();
    applyMessageLine(log, send('t', 'cobblemon-adventure-world-29', body), 1);
    applyMessageLine(log, result('t', JSON.stringify({ success: true, message: 'x', msg_id: 'm' })), 2);
    return buildFeed(new Map([['59a386c6-b', log]]), sessions)[0];
  };
  it('flags "meant for" another session by fleet id', () => {
    const f = one('From the Solcruz session (fleet 59a386c6), meant for the rails/castle session (fleet 9acf417b "Minecraft rails"): the join is yours.');
    expect(f.meantFor).toBe('9acf417b-c');
  });
  it('does not flag a mere mention', () => {
    expect(one('FYI the psionic-builder finished the rails; nothing for you to do.').flags).toEqual([]);
  });
});
