// Messages between sessions, read from their transcripts (pure; checked against real lines 2026-12-02, Claude Code 2.1.334).
//
// Sender: an assistant `tool_use` named SendMessage, input {to, message (or content), summary}; its `tool_result` (a user line) is
// JSON text {success, message: "“<body>” → <to> (... inbox, not yet read ...)", msg_id} or an error ("no session '<to>' is
// reachable"). Results that carry "routing" are messages to in-process teammates (same session family): left out.
// Receiver: a user line with `origin: {kind: "peer", from: <socket>, msg_id, name: <sender address>, body}` once the message is taken
// into a turn (until then it sits in the inbox as a `queue-operation` line, which the reader skips).

export interface SentMsg { toolUseId: string; to: string; body: string; at: number; ok: boolean | null; msgId: string | null; error: string | null }
export interface RecvMsg { msgId: string; fromName: string; body: string; at: number }
export interface MsgLog { sent: SentMsg[]; received: RecvMsg[] }

const KEEP = 100;

export function newMsgLog(): MsgLog { return { sent: [], received: [] }; }

function bodyOf(input: Record<string, unknown>): string | null {
  const m = input.message ?? input.content;
  return typeof m === 'string' ? m : null; // structured protocol messages (shutdown, plan approval) are left out
}

/** Feed one parsed transcript line (main thread only). */
export function applyMessageLine(log: MsgLog, o: Record<string, unknown>, at: number): void {
  const msg = o.message as { content?: unknown } | undefined;
  const content = Array.isArray(msg?.content) ? (msg!.content as Record<string, unknown>[]) : [];
  if (o.type === 'assistant') {
    for (const b of content) {
      if (b?.type !== 'tool_use' || b.name !== 'SendMessage') continue;
      const input = (b.input ?? {}) as Record<string, unknown>;
      const body = bodyOf(input);
      const to = typeof input.to === 'string' ? input.to : typeof input.recipient === 'string' ? input.recipient : '';
      if (body == null || !to || typeof b.id !== 'string') continue;
      if (log.sent.some((x) => x.toolUseId === b.id)) continue;
      log.sent.push({ toolUseId: b.id, to, body, at, ok: null, msgId: null, error: null });
      if (log.sent.length > KEEP) log.sent.shift();
    }
    return;
  }
  if (o.type !== 'user') return;
  const origin = o.origin as { kind?: string; msg_id?: string; name?: string; body?: string } | undefined;
  if (origin?.kind === 'peer' && typeof origin.msg_id === 'string') {
    if (!log.received.some((x) => x.msgId === origin.msg_id)) {
      log.received.push({ msgId: origin.msg_id, fromName: origin.name ?? '?', body: origin.body ?? '', at });
      if (log.received.length > KEEP) log.received.shift();
    }
    return;
  }
  for (const b of content) {
    if (b?.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue;
    const sent = log.sent.find((x) => x.toolUseId === b.tool_use_id);
    if (!sent) continue;
    const text = Array.isArray(b.content) ? (b.content as { text?: string }[]).map((c) => c.text ?? '').join('') : String(b.content ?? '');
    if (/"routing"\s*:/.test(text)) { log.sent.splice(log.sent.indexOf(sent), 1); continue; } // an in-process teammate
    let parsed: { success?: boolean; msg_id?: string; message?: string; error?: string } | null = null;
    try { parsed = JSON.parse(text); } catch { /* plain text: an error */ }
    if (parsed && parsed.success === true) { sent.ok = true; sent.msgId = parsed.msg_id ?? null; }
    else { sent.ok = false; sent.error = (parsed?.error ?? parsed?.message ?? text).slice(0, 300); }
  }
}

// ---------- the feed ----------

export interface FeedSession { sessionId: string; address: string | null; title: string; ended: boolean }
export type MsgStatus = 'failed' | 'sending' | 'delivered' | 'read';
export interface FeedItem {
  key: string;
  at: number;
  from: { sessionId: string | null; name: string };
  to: { sessionId: string | null; name: string };
  body: string;
  status: MsgStatus;
  error: string | null;
  /** Why it may have gone to the wrong place; empty when nothing looks off. */
  flags: string[];
  /** For "Forward to…": the session it seems meant for, when a flag names one. */
  meantFor: string | null;
  /** He marked its flags as dealt with (Ignore): it stays in the feed but is not counted as flagged. */
  ignored?: boolean;
}

const words = (s: string) => s.toLowerCase();

/** Join senders and receivers by msg_id and flag likely misroutes. `logs` by session id. */
/** `pastAddresses`: older addresses (before a rename) to session id, so a message sent to an old name still finds its session. */
export function buildFeed(logs: Map<string, MsgLog>, sessions: FeedSession[], limit = 200, pastAddresses: Map<string, string> = new Map()): FeedItem[] {
  const byId = new Map(sessions.map((s) => [s.sessionId, s]));
  const byAddress = new Map<string, FeedSession>();
  for (const [a, sid] of pastAddresses) { const s = sessions.find((x) => x.sessionId === sid); if (s) byAddress.set(a, s); }
  for (const s of sessions) if (s.address) byAddress.set(s.address, s);
  const receivedBy = new Map<string, { sessionId: string; r: RecvMsg }>();
  for (const [sid, log] of logs) for (const r of log.received) receivedBy.set(r.msgId, { sessionId: sid, r });
  // Old addresses also show in the messages themselves: a delivered message pairs the sender's session with the name it was sent
  // from (the receiver's origin.name) and the receiver's session with the name it was sent to.
  for (const [sid, log] of logs) {
    for (const m of log.sent) {
      const recv = m.msgId ? receivedBy.get(m.msgId) : undefined;
      if (!recv) continue;
      const from = byId.get(sid), to = byId.get(recv.sessionId);
      if (from && !byAddress.has(recv.r.fromName)) byAddress.set(recv.r.fromName, from);
      if (to && !byAddress.has(m.to)) byAddress.set(m.to, to);
    }
  }
  const items: FeedItem[] = [];
  const seen = new Set<string>();
  const nameOf = (sid: string) => { const s = byId.get(sid); return s?.address ?? s?.title ?? sid.slice(0, 8); };
  for (const [sid, log] of logs) {
    for (const m of log.sent) {
      const recv = m.msgId ? receivedBy.get(m.msgId) : undefined;
      if (m.msgId) seen.add(m.msgId);
      const toSession = recv ? byId.get(recv.sessionId) : byAddress.get(m.to);
      const status: MsgStatus = m.ok === false ? 'failed' : m.ok == null ? 'sending' : recv ? 'read' : 'delivered';
      items.push({
        key: m.msgId ?? m.toolUseId, at: m.at, from: { sessionId: sid, name: nameOf(sid) },
        to: { sessionId: toSession?.sessionId ?? null, name: m.to }, body: m.body, status, error: m.error, flags: [], meantFor: null,
      });
    }
  }
  for (const [msgId, { sessionId, r }] of receivedBy) {
    if (seen.has(msgId)) continue; // the sender's transcript is not one we read (a subagent, or outside the app's window)
    const from = byAddress.get(r.fromName);
    items.push({
      key: msgId, at: r.at, from: { sessionId: from?.sessionId ?? null, name: r.fromName }, to: { sessionId, name: nameOf(sessionId) },
      body: r.body, status: 'read', error: null, flags: [], meantFor: null,
    });
  }
  for (const it of items) flagItem(it, sessions, byId, byAddress);
  return items.sort((a, b) => b.at - a.at).slice(0, limit);
}

function flagItem(it: FeedItem, sessions: FeedSession[], byId: Map<string, FeedSession>, byAddress: Map<string, FeedSession>): void {
  if (it.status === 'failed') it.flags.push(`not delivered: ${it.error ?? 'error'}`);
  const target = it.to.sessionId ? byId.get(it.to.sessionId) : undefined;
  if (target?.ended && it.status !== 'read') it.flags.push(`${it.to.name} has ended`);
  // Addressed to someone else in its own words: the opening greets another session ("story-agent: ...", "@x", "To x,"), or a cue
  // ("meant for", "intended for", "for the ... session", "addressed to") names one, by address, title (two words or more) or fleet id
  // prefix. Naming the sender or the recipient does not count.
  const head = words(it.body.slice(0, 400));
  const esc = (x: string) => x.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const namesOf = (s: FeedSession) => [s.address, s.title.split(/\s+/).length >= 2 ? s.title : null, s.sessionId.slice(0, 8)]
    .filter((x): x is string => !!x && x.length >= 4).map(esc);
  const meant = (s: FeedSession) => namesOf(s).some((n) =>
    new RegExp(`^\\W*(?:@|to |for |hi |hello |dear )?${n}(?:[^\\w-]|$)`).test(head) ||
    new RegExp(`(?:meant for|intended for|addressed to|for the)\\b[^.\\n]{0,80}?(?:^|[^\\w-])${n}(?:[^\\w-]|$)`).test(head));
  const self = target ?? byAddress.get(it.to.name);
  if (self && meant(self)) return;
  const other = sessions.find((s) => s.sessionId !== it.from.sessionId && s.sessionId !== self?.sessionId && !s.ended && meant(s));
  if (other) { it.flags.push(`may be meant for ${other.address ?? other.title}`); it.meantFor = other.sessionId; }
}
