// The fleet MCP server: one per session, over stdio (newline-delimited JSON-RPC 2.0).
// Started by Claude Code from the --mcp-config the app writes for each hosted tab:  node out/fleet/mcp.js --session <id>
// Tools: ask, close, rename, tag, who, wait_for, done_waiting, lock, unlock, report, build_request, build_done, build_cancel, builders, keep_awake,
// allow_sleep (src/fleet/awake.ts), and the session API (beta): session_spawn, session_prompt, session_read, session_end. Rules for agents: docs/agent-rules.md.
import * as path from 'node:path';
import * as readline from 'node:readline';
import { readClaudeSessions } from '../core/claudeSessions';
import { currentSession } from '../core/clears';
import { readSuccessors } from '../core/clearsFile';
import { describeTimers, keepAwake, releaseAwake } from './awake';
import { cancelBuild, finishBuild, lineOrder, readBuilders, requestBuild, reviewCount, runningCount, pausedBy, setLimits, tickBuilders, type BuildersFile } from './builders';
import {
  cleanName, clearWait, closeTickets, createTicket, fleetDir, hasTag, listTags, lock, setName, setTags, readRoster, roundFor, setWait, unlock, writeReply,
  type ReportLink, type TicketKind,
} from './store';
import { awaitResult, lastMessages, submitRequest, transcriptOf, MAX_PER_PARENT, type SessionOp } from './sessions';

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
    name: 'tag',
    description: 'Add or remove tags on YOURSELF (never on another session), e.g. add ["mc_listener"] so the user\'s in-game Minecraft /fb notes are relayed to you. Your other tags are kept; with neither `add` nor `remove` it just returns your current tags. Tags are case-insensitive, at most 32 characters each and 12 in all. Special tags such as mc_listener decide where things go, so only take one when the user asked you to: it is the user who decides which session holds it.',
    inputSchema: {
      type: 'object',
      properties: {
        add: { type: 'array', items: { type: 'string' }, description: 'Tags to add, e.g. ["mc_listener"]' },
        remove: { type: 'array', items: { type: 'string' }, description: 'Tags to remove (case ignored)' },
      },
    },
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
    name: 'keep_awake',
    description: "Keep his PC from going to sleep while you run something long (an overnight run, a long render or build). Sessions share it: the first one turns Windows' sleep and hibernate timers off, and when the last one calls allow_sleep his own timers come back. Shown on the Resources tab. Call allow_sleep as soon as the long job is done, also when it fails or you stop.",
    inputSchema: { type: 'object', properties: { why: { type: 'string', description: 'What runs, shown to him, e.g. "NPC deck run, done about 1 pm"' } }, required: ['why'] },
  },
  { name: 'allow_sleep', description: 'You no longer need the PC kept awake (ends keep_awake). When no session is left keeping it awake, his sleep settings are put back.', inputSchema: { type: 'object', properties: {} } },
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
          items: { type: 'object', properties: { label: { type: 'string' }, target: { type: 'string', description: 'Absolute path or URL' } }, required: ['target'] },
        },
      },
      required: ['text'],
    },
  },
  {
    name: 'build_request',
    description: 'Ask for a builder slot BEFORE starting a build: an agent building a Minecraft build in Blender, or placing buildings in the world. One call per build. Only a limited number of builds run at once across the fleet. Never blocks: answers "granted" (start the builder now), or the job\'s place in line plus a command to run in the background that exits when it may start. When the build is finished call build_done; if it is abandoned call build_cancel.',
    inputSchema: {
      type: 'object',
      properties: {
        what: { type: 'string', description: 'The build, e.g. "Tagwa market hall, concept b"' },
        priority: { type: 'boolean', description: 'Put it at the front of the line. Only when it truly cannot wait its turn; give the reason.' },
        reason: { type: 'string', description: 'Why it has priority (shown to the user)' },
      },
      required: ['what'],
    },
  },
  {
    name: 'build_done',
    description: 'The build is finished: frees its builder slot and puts its review in the user\'s list. Give the full path of the build\'s HTML review page (pictures of the whole build and close-ups, each opening larger when clicked, with your questions beside them); do not also call `ask` for it. The answer names the review ticket: close it with `close` when the user has reviewed. Use no_review only when there is nothing for the user to look at.',
    inputSchema: {
      type: 'object',
      properties: {
        job: { type: 'string', description: 'The job id from build_request, e.g. "b-mxc1a2b3-4d5e"' },
        page: { type: 'string', description: 'Full path of the HTML review page (.../review.html), or a URL' },
        title: { type: 'string', description: 'A few words for the review in his list (optional)' },
        question: { type: 'string', description: 'What he should look at or decide (optional)' },
        no_review: { type: 'boolean', description: 'Nothing for him to review (e.g. a placement you checked yourself)' },
      },
      required: ['job'],
    },
  },
  {
    name: 'build_cancel',
    description: 'Take a build job off the builder list: leave the line, or give up the slot of a build that was abandoned or failed.',
    inputSchema: { type: 'object', properties: { job: { type: 'string', description: 'The job id from build_request' } }, required: ['job'] },
  },
  {
    name: 'builders',
    description: 'Show the builder limit, the running builds, the line and the reviews waiting. Give `limit`, `review_backlog` and / or `per_session` to change them, ONLY when the user asks ("increase builders to 6", "review backlog off", "max 4 per session"). Lowering the limit stops no running build.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'How many builds may run at once' },
        review_backlog: { description: 'How many finished builds may wait on his review before new builds stop starting: a number, or "off"', anyOf: [{ type: 'number' }, { type: 'string' }] },
        per_session: { description: 'The most builds one session may run at once: a number, or "off"', anyOf: [{ type: 'number' }, { type: 'string' }] },
      },
    },
  },
  {
    name: 'session_spawn',
    description: `BETA, only with the user's yes for this job (agent rule 12). Start a new Claude Code session as a tab in his app, with a first prompt (its brief). Unlike a subagent it is a full session he can see, talk to and answer questions from, it has its own status row, and it wakes reliably from its own background commands. Use it for long jobs he may want to watch or steer (a build, a long render or bake); keep subagents for lookups and short decided jobs. At most ${MAX_PER_PARENT} running at once per session. The answer gives its id and a command that waits until it is done.`,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Its name in his app, 2-4 words, e.g. "Halcyra builder"' },
        cwd: { type: 'string', description: 'Full path of the folder it works in (its project)' },
        prompt: { type: 'string', description: 'The brief: everything it needs, as for a subagent. It is told the prompt comes from you, not the user.' },
        model: { type: 'string', description: 'Optional: opus, sonnet, haiku or a full model id (default: his default model)' },
      },
      required: ['name', 'cwd', 'prompt'],
    },
  },
  {
    name: 'session_prompt',
    description: 'BETA. Type a message into a session you started with session_spawn (only those), as its next prompt. Refused while it is working, or waiting on the user (a question or a permission prompt: only he answers those). The answer gives a command that waits until it is done.',
    inputSchema: {
      type: 'object',
      properties: { session: { type: 'string', description: 'Its 8-character id' }, text: { type: 'string', description: 'The message' } },
      required: ['session', 'text'],
    },
  },
  {
    name: 'session_read',
    description: 'BETA. The last messages of a session (its own words from its transcript, not the screen) and its state. Works on any session in the fleet.',
    inputSchema: {
      type: 'object',
      properties: { session: { type: 'string', description: 'Its 8-character id (from session_spawn or who)' }, messages: { type: 'number', description: 'How many of its last messages (default 1, at most 10)' } },
      required: ['session'],
    },
  },
  {
    name: 'session_end',
    description: 'BETA. End a session you started with session_spawn, when its work is done and its report is in (closes its tab; its transcript stays and can be resumed).',
    inputSchema: { type: 'object', properties: { session: { type: 'string', description: 'Its 8-character id' } }, required: ['session'] },
  },
];

/** The builder list in words, for the tools' answers. */
export function buildersText(s: BuildersFile, names: (id: string) => string = (id) => id.slice(0, 8)): string {
  const p = pausedBy(s);
  const lines = [`Builders: ${runningCount(s)} of ${s.limit} running${s.session_limit === null ? '' : `, at most ${s.session_limit} per session`}. Reviews waiting on the user: ${reviewCount(s)}${s.review_limit === null ? ' (review backlog off)' : ` of ${s.review_limit}`}.` +
    (p === 'reviews' ? ' New builds are paused until he has reviewed some.' : '')];
  for (const j of s.jobs.filter((x) => x.state === 'running')) lines.push(`  running  ${j.id}  ${names(j.session_id)}  ${j.what}`);
  lineOrder(s).forEach((j, i) => lines.push(`  #${i + 1} in line  ${j.id}  ${names(j.session_id)}  ${j.what}${j.priority ? `  [priority${j.reason ? `: ${j.reason}` : ''}]` : ''}`));
  for (const j of s.jobs.filter((x) => x.state === 'review')) lines.push(`  in review  ${j.id}  ${names(j.session_id)}  ${j.what}  ${j.page ?? ''}`);
  return lines.join('\n');
}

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
    case 'tag': {
      const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
      const add = strs(a.add), remove = strs(a.remove).map((x) => x.trim().toLowerCase());
      let tags = listTags(dir).find((t) => t.session_id === session)?.tags ?? [];
      if (add.length || remove.length) {
        tags = setTags(dir, session, [...tags.filter((t) => !remove.includes(t.toLowerCase())), ...add.filter((t) => !remove.includes(t.trim().toLowerCase()))]);
      }
      const now = tags.length ? `Your tags: ${tags.join(', ')}.` : 'You have no tags.';
      return text(add.length || remove.length ? `${now} The app shows the change within a moment.` : now);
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
    case 'keep_awake': {
      try {
        const r = keepAwake(dir, session, s('why'));
        return text(`The PC stays awake${r.turnedOff ? ` (sleep was turned off; his settings, ${r.saved ? describeTimers(r.saved) : ''}, come back when the last session leaves)` : ''}. ${r.holders} session${r.holders === 1 ? '' : 's'} keep${r.holders === 1 ? 's' : ''} it awake. Call allow_sleep when your job is done, also if it fails.\n` +
          `A script can let go without you: node "${CLI}" allow-sleep --session ${session}`);
      } catch (e) { return text(`Could not change the sleep settings: ${e instanceof Error ? e.message : e}`, true); }
    }
    case 'allow_sleep': {
      try {
        const r = releaseAwake(dir, session);
        if (!r.released) return text('You were not keeping the PC awake.');
        return text(r.restored ? `Done. You were the last one: his sleep settings are back (${describeTimers(r.restored)}).` : `Done. ${r.left} other session${r.left === 1 ? '' : 's'} still keep${r.left === 1 ? 's' : ''} the PC awake.`);
      } catch (e) { return text(`Could not restore the sleep settings: ${e instanceof Error ? e.message : e}`, true); }
    }
    case 'build_request': {
      if (!s('what')) return text('build_request needs what: the build.', true);
      const r = requestBuild(dir, session, s('what'), a.priority === true, s('reason'));
      if (r.granted) return text(`Granted: job ${r.job.id} has a builder slot (${r.running} of ${r.limit} running). Start the build now. When it is finished call build_done with job "${r.job.id}" and the path of its HTML review page; if it is abandoned call build_cancel.`);
      const why = r.paused === 'reviews' ? `${r.reviews} finished builds wait on the user's review (the backlog is ${r.review_limit}), so no new build starts until he has reviewed some`
        : r.paused === null && r.session_limit !== null && r.session_running >= r.session_limit ? `this session already runs ${r.session_running} builds, the most one session may run at once`
        : `${r.running} of ${r.limit} builders are running`;
      return text(`Job ${r.job.id} is #${r.position} in line: ${why}. Do NOT start this build yet.\n` +
        `Run this as a background command (run_in_background) and end your turn or do other work; it exits when the build may start, and you will be woken:\n` +
        `node "${CLI}" await-build ${r.job.id}\n` +
        `To leave the line instead, call build_cancel with job "${r.job.id}".`);
    }
    case 'build_done': {
      if (!s('job')) return text('build_done needs the job id from build_request.', true);
      const r = finishBuild(dir, s('job'), { page: s('page') || undefined, title: s('title') || undefined, question: s('question') || undefined, noReview: a.no_review === true });
      if (!r.ok) return text(`Not done: ${r.why}.`, true);
      return text(`Slot freed.${r.ticket ? ` The review is in his list as ${r.ticket}: do not ask again for it; his reply comes as a normal message, and you close ${r.ticket} with \`close\` then.` : ''}` +
        (r.started.length ? ` Next in line started: ${r.started.join(', ')}.` : ''));
    }
    case 'build_cancel': {
      if (!s('job')) return text('build_cancel needs the job id.', true);
      const j = cancelBuild(dir, s('job'));
      if (!j) return text(`No build job ${s('job')}.`, true);
      return text(j.state === 'queued' ? `${j.id} left the line.` : j.state === 'running' ? `${j.id} gave up its slot.` : `${j.id} is off the review backlog.`);
    }
    case 'builders': {
      const o: { limit?: number; review_limit?: number | null; session_limit?: number | null } = {};
      if (typeof a.limit === 'number' && Number.isFinite(a.limit)) o.limit = a.limit;
      const ps = a.per_session;
      if (typeof ps === 'number' && Number.isFinite(ps)) o.session_limit = ps > 0 ? ps : null;
      else if (typeof ps === 'string' && ps.trim()) {
        if (/^(off|none|no|0)$/i.test(ps.trim())) o.session_limit = null;
        else if (/^\d+$/.test(ps.trim())) o.session_limit = Number(ps.trim());
        else return text('per_session is a number or "off".', true);
      }
      const rb = a.review_backlog;
      if (typeof rb === 'number' && Number.isFinite(rb)) o.review_limit = rb;
      else if (typeof rb === 'string' && rb.trim()) {
        if (/^(off|none|no|0)$/i.test(rb.trim())) o.review_limit = null;
        else if (/^\d+$/.test(rb.trim())) o.review_limit = Number(rb.trim());
        else return text('review_backlog is a number or "off".', true);
      }
      if (o.review_limit === 0) o.review_limit = null;
      const st = Object.keys(o).length ? setLimits(dir, o) : tickBuilders(dir);
      const roster = readRoster(dir);
      return text(buildersText(st, (id) => roster?.sessions.find((x) => x.id === id)?.title ?? id.slice(0, 8)));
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

// ---------- the session API (beta): the app carries out spawn / prompt / end; read needs no app ----------

export const SESSION_TOOLS = new Set(['session_spawn', 'session_prompt', 'session_read', 'session_end']);

function awaitCommand(child: string, since: number, session: string): string {
  return `node "${CLI}" await-session ${child} --since ${since} --session ${session}`;
}

export async function callSessionTool(name: string, a: Record<string, unknown>, session = SESSION, dir = DIR): Promise<ReturnType<typeof text>> {
  if (!session) return text('fleet: this server was started without --session <id>, so it cannot tell who you are.', true);
  session = currentSession(readSuccessors(dir), session);
  const s = (k: string) => (typeof a[k] === 'string' ? (a[k] as string).trim() : '');
  if (name === 'session_read') {
    const ref = s('session').toLowerCase();
    if (!ref) return text('session_read needs session: its 8-character id.', true);
    const roster = readRoster(dir);
    const hit = roster?.sessions.filter((x) => x.id.toLowerCase().startsWith(ref)) ?? [];
    const id = hit.length === 1 ? hit[0].id : ref.length === 36 ? ref : null;
    if (!id) return text(hit.length > 1 ? `"${ref}" matches ${hit.length} sessions; give more of the id.` : `No running session "${ref}" in the roster (it may have ended; give the full id to read its transcript).`, true);
    const file = transcriptOf(id);
    if (!file) return text(`No transcript for ${id} yet (it may still be starting).`, true);
    const n = Math.max(1, Math.min(10, typeof a.messages === 'number' ? Math.floor(a.messages) : 1));
    const msgs = lastMessages(file, n);
    const entry = hit[0];
    const head = entry ? `${entry.title} (${id.slice(0, 8)}), state: ${entry.state}${entry.state === 'you' ? ' (waiting on the user)' : ''}.` : `${id.slice(0, 8)}, not running.`;
    return text([head, msgs.length ? `Its last ${msgs.length === 1 ? 'message' : `${msgs.length} messages`}:` : 'It has written nothing yet.', ...msgs.map((m, i) => `--- ${i + 1} ---\n${m}`)].join('\n'));
  }
  const op: SessionOp = name === 'session_spawn' ? 'spawn' : name === 'session_prompt' ? 'prompt' : 'end';
  const args: Record<string, string> = {};
  for (const k of ['name', 'cwd', 'prompt', 'model', 'session', 'text']) if (s(k)) args[k] = op === 'spawn' && k === 'prompt' ? (a[k] as string) : s(k);
  if (op === 'prompt' && typeof a.text === 'string') args.text = a.text;
  const req = submitRequest(dir, session, op, args);
  const r = await awaitResult(dir, req.id);
  if (!r) return text('The Intern Wrangler app did not answer (it is closed or busy), so nothing was done. The session API needs the app running.', true);
  if (!r.ok) return text(r.message, true);
  if (op === 'end') return text(r.message);
  const child = r.session!;
  return text(`${r.message}\n` +
    `To wait until it is done (its turn ends, it asks the user something, or it ends), run this as a background command (run_in_background) and end your turn or do other work; you are woken when it exits, and the Resources tab shows you waiting on it meanwhile:\n` +
    `${awaitCommand(child.slice(0, 8), r.at ?? Date.now(), session)}\n` +
    `Then call session_read with session "${child.slice(0, 8)}" for what it said.`);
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
        instructions: 'Fleet tools: ask the user through his waiting list, say what you wait on, take turns on shared resources, and take a builder slot (build_request) before every build. Rules: docs/agent-rules.md in agent-ide.',
      });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: TOOLS });
    case 'tools/call': {
      const p = m.params as { name?: string; arguments?: Record<string, unknown> } | undefined;
      const nm = p?.name ?? '';
      if (SESSION_TOOLS.has(nm)) { callSessionTool(nm, p?.arguments ?? {}).then(reply, (e) => reply(text(`fleet error: ${e}`, true))); return; }
      try { return reply(callTool(nm, p?.arguments ?? {})); } catch (e) { return reply(text(`fleet error: ${e}`, true)); }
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
