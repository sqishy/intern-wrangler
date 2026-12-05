// The fleet MCP server: one per session, over stdio (newline-delimited JSON-RPC 2.0).
// Started by Claude Code from the --mcp-config the app writes for each hosted tab:  node out/fleet/mcp.js --session <id>
// Tools: ask, close, rename, who, wait_for, done_waiting, lock, unlock, report. Rules for agents: docs/agent-rules.md.
import * as path from 'node:path';
import * as readline from 'node:readline';
import { readClaudeSessions } from '../core/claudeSessions';
import { currentSession } from '../core/clears';
import { readSuccessors } from '../core/clearsFile';
import {
  cleanName, clearWait, closeTickets, createTicket, fleetDir, hasTag, lock, setName, readRoster, roundFor, setWait, unlock, writeReply,
  type ReportLink, type TicketKind,
} from './store';

const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const SESSION = arg('session') ?? process.env.AGENT_IDE_SESSION_ID ?? '';
const DIR = fleetDir();
const CLI = path.join(__dirname, 'cli.js').replace(/\\/g, '/');

export const TOOLS = [
  {
    name: 'ask',
    description: 'Put a question to the user in his "Waiting on you" list. Use it whenever you need a decision, a review or an answer from him, then end your turn: his reply arrives as a normal message. Close it with `close` once his message has answered it.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'A few words, e.g. "Inn roof overhang"' },
        question: { type: 'string', description: 'The question itself, with the context he needs' },
        options: { type: 'array', items: { type: 'string' }, description: 'Optional choices, e.g. ["a. 1 block", "b. 2 blocks"]' },
        kind: { type: 'string', enum: ['decision', 'review'], description: 'decision (default) or review (finished work to look at)' },
      },
      required: ['title', 'question'],
    },
  },
  {
    name: 'close',
    description: 'Close your open question(s) in his list, once his message answered them. Without an id, closes all of yours.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Ticket id from ask (optional)' } } },
  },
  {
    name: 'rename',
    description: 'Give yourself a short name (2-4 words) that says what you work on, e.g. "Solcruz rails". It is shown in his app and becomes your messaging address (the app applies it with /rename when you are next idle). Call it when your task becomes clear, and again when it changes.',
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'The new name, 2-4 words' } }, required: ['name'] },
  },
  {
    name: 'who',
    description: 'List the Claude Code sessions in the fleet: id prefix, messaging address (the name for SendMessage), title, tags, state, folder. Give `tag` to list only the sessions with that tag (e.g. "minecraft builder"), say to message all of them. Look the address up here right before every SendMessage; never reuse a name from earlier.',
    inputSchema: { type: 'object', properties: { tag: { type: 'string', description: 'Only sessions with this tag (case ignored)' } } },
  },
  {
    name: 'wait_for',
    description: 'Say that you are waiting on another agent (by its id prefix from `who`, or its name) for something, so the Queue shows who waits on whom. Call done_waiting when it has arrived.',
    inputSchema: {
      type: 'object',
      properties: { agent: { type: 'string', description: 'The other agent: its name or session id' }, why: { type: 'string', description: 'What you are waiting for, e.g. "the road plan"' } },
      required: ['agent', 'why'],
    },
  },
  { name: 'done_waiting', description: 'You are no longer waiting (clears wait_for).', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'lock',
    description: 'Take a shared resource only one agent may use at a time (e.g. "blender", "world-save", "gradle"). Never blocks: answers "granted", or your place in line plus a command to run in the background that exits when the resource is yours. Always unlock when done.',
    inputSchema: {
      type: 'object',
      properties: { resource: { type: 'string' }, doing: { type: 'string', description: 'What you will do with it, shown to others' } },
      required: ['resource', 'doing'],
    },
  },
  {
    name: 'unlock',
    description: 'Let go of a resource you hold (the next in line gets it at once), or leave its line.',
    inputSchema: { type: 'object', properties: { resource: { type: 'string' } }, required: ['resource'] },
  },
  {
    name: 'report',
    description: "Answer the user's status report request (\"[Status report r-...]\"): a short update in Markdown, written for him. Say what you finished, what you are doing now, what comes next, and anything stuck or waiting on him or on another session. Put images, screenshots, artifacts, docs and files worth looking at in `links` (full paths or URLs). Calling it again replaces your earlier reply.",
    inputSchema: {
      type: 'object',
      properties: {
        round: { type: 'string', description: 'The round id from the request, e.g. "r-mx8a1b2c-9f3e" (optional: the newest round that asked you)' },
        text: { type: 'string', description: 'The update, in Markdown, a few lines to a short paragraph or list' },
        links: {
          type: 'array', description: 'Images, artifacts, files or pages to show with it',
          items: { type: 'object', properties: { label: { type: 'string' }, target: { type: 'string', description: 'Absolute path (C:/...) or URL' } }, required: ['target'] },
        },
      },
      required: ['text'],
    },
  },
];

function text(t: string, isError = false) { return { content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) }; }

export function callTool(name: string, a: Record<string, unknown>, session = SESSION, dir = DIR): ReturnType<typeof text> {
  if (!session) return text('fleet: this server was started without --session <id>, so it cannot tell who you are.', true);
  // Started with the first session of its claude process; after /clear another session runs there (core/clears.ts).
  session = currentSession(readSuccessors(dir), session);
  const s = (k: string) => (typeof a[k] === 'string' ? (a[k] as string).trim() : '');
  switch (name) {
    case 'ask': {
      if (!s('title') || !s('question')) return text('ask needs a title and a question.', true);
      const options = Array.isArray(a.options) ? a.options.filter((o): o is string => typeof o === 'string') : [];
      const kind: TicketKind = s('kind') === 'review' ? 'review' : 'decision';
      const t = createTicket(dir, { session_id: session, kind, title: s('title'), question: s('question'), options });
      return text(`Question ${t.id} is in his list. End your turn now; his answer comes as a normal message. Call close when it has answered the question.`);
    }
    case 'close': {
      const ids = closeTickets(dir, session, 'agent', s('id') || undefined);
      return text(ids.length ? `Closed ${ids.join(', ')}.` : 'You have no open questions.');
    }
    case 'rename': {
      const name = cleanName(s('name'));
      if (!name) return text('rename needs a name.', true);
      if (name.split(' ').length > 6) return text('Keep it short: 2-4 words.', true);
      // Claude Code's current title, so the app can tell a later /rename typed in the session apart from this one.
      const reg = readClaudeSessions().get(session);
      setName(dir, session, name, reg?.nameSource === 'user' ? reg.name : null);
      return text(`Named "${name}". The app shows it now and makes it your messaging address with /rename when you are next idle.`);
    }
    case 'who': {
      const r = readRoster(dir);
      if (!r) return text('No roster: the Intern Wrangler app is not running, so the fleet is unknown.');
      const age = Math.round((Date.now() - r.written) / 60_000);
      const tag = s('tag').trim();
      const list = tag ? r.sessions.filter((x) => hasTag(x.tags, tag)) : r.sessions;
      if (tag && !list.length) {
        const all = [...new Set(r.sessions.flatMap((x) => x.tags ?? []))];
        return text(`No session has the tag "${tag}". Tags in use: ${all.length ? all.map((t) => JSON.stringify(t)).join(', ') : 'none'}.`);
      }
      const lines = list.map((x) => `${x.id.slice(0, 8)}${x.id === session ? ' (you)' : ''}  to: ${x.address ? JSON.stringify(x.address) : '(unknown)'}  ${x.title}${x.tags?.length ? `  tags: ${x.tags.join(', ')}` : ''}  [${x.state}]  ${x.folder ?? ''}`);
      const head = `${list.length} sessions${tag ? ` tagged "${tag}"` : ''} (as of ${age < 1 ? 'now' : `${age} min ago`}). SendMessage takes the "to:" address (it changes when a session is renamed, so look it up right before sending); wait_for takes the 8-character id.`;
      return text([head, ...lines].join('\n'));
    }
    case 'wait_for': {
      if (!s('agent') || !s('why')) return text('wait_for needs agent and why.', true);
      setWait(dir, session, { type: 'agent', id: s('agent'), why: s('why') });
      return text(`Noted: you are waiting on ${s('agent')} for ${s('why')}. Call done_waiting when it arrives.`);
    }
    case 'done_waiting':
      return text(clearWait(dir, session) ? 'No longer waiting.' : 'You were not waiting on anything.');
    case 'lock': {
      if (!s('resource')) return text('lock needs a resource.', true);
      const r = lock(dir, s('resource'), session, s('doing') || 'unspecified');
      if (r.granted) return text(`Granted: you hold "${r.resource}". Call unlock with resource "${r.resource}" as soon as you are done with it.`);
      return text(`"${r.resource}" is held by session ${r.holder} (${r.holderDoing || 'no note'}). You are #${r.position} in line.\n` +
        `Run this as a background command (run_in_background) and end your turn or do other work; it exits when "${r.resource}" is yours, and you will be woken:\n` +
        `node "${CLI}" await ${r.resource} --session ${session}\n` +
        `To leave the line instead, call unlock with resource "${r.resource}".`);
    }
    case 'unlock': {
      if (!s('resource')) return text('unlock needs a resource.', true);
      const r = unlock(dir, s('resource'), session);
      if (!r.released) return text(`You neither hold "${s('resource')}" nor wait for it.`);
      return text(r.next ? `Released. It went to session ${r.next}, next in line.` : 'Released. Nobody was waiting.');
    }
    case 'report': {
      if (!s('text')) return text('report needs text.', true);
      const r = roundFor(dir, session, s('round') || undefined);
      if (!r) return text(s('round') ? `No status report round ${s('round')}.` : 'No status report asked you; nothing to answer.', true);
      const links: ReportLink[] = (Array.isArray(a.links) ? a.links : []).map((l): ReportLink | null => {
        if (typeof l === 'string') return l.trim() ? { label: '', target: l.trim() } : null;
        const o = l as { label?: unknown; target?: unknown };
        return typeof o?.target === 'string' && o.target.trim() ? { label: typeof o.label === 'string' ? o.label.trim() : '', target: o.target.trim() } : null;
      }).filter((x): x is ReportLink => x !== null).slice(0, 30);
      writeReply(dir, r.id, { session_id: session, at: Date.now(), text: s('text').slice(0, 20_000), links });
      return text(`Sent to round ${r.id}. Carry on with your work.`);
    }
    default:
      return text(`Unknown tool ${name}.`, true);
  }
}

// ---------- JSON-RPC over stdio ----------
function send(msg: unknown): void { process.stdout.write(JSON.stringify(msg) + '\n'); }

function handle(m: { id?: number | string; method?: string; params?: Record<string, unknown> }): void {
  const reply = (result: unknown) => { if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, result }); };
  const fail = (code: number, message: string) => { if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, error: { code, message } }); };
  switch (m.method) {
    case 'initialize':
      return reply({
        protocolVersion: (m.params?.protocolVersion as string) ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'fleet', version: '0.1.0' },
        instructions: 'Fleet tools: ask the user through his waiting list, say what you wait on, and take turns on shared resources. Rules: docs/agent-rules.md in agent-ide.',
      });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: TOOLS });
    case 'tools/call': {
      const p = m.params as { name?: string; arguments?: Record<string, unknown> } | undefined;
      try { return reply(callTool(p?.name ?? '', p?.arguments ?? {})); } catch (e) { return reply(text(`fleet error: ${e}`, true)); }
    }
    default:
      if (m.method?.startsWith('notifications/')) return; // initialized, cancelled: nothing to do
      return fail(-32601, `Method not found: ${m.method}`);
  }
}

if (require.main === module) {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let m: unknown;
    try { m = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
    if (Array.isArray(m)) m.forEach((x) => handle(x)); else handle(m as Parameters<typeof handle>[0]);
  });
  rl.on('close', () => process.exit(0));
}
