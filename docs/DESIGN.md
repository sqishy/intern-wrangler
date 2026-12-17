# Intern Wrangler: implementation design (agreed 2026-12-02)

## The UI (from the approved mock-up, `docs/mockup/Main.dc.html`)

Two top-level tabs.

**Workspace:** Status column | session terminal (tabs like IntelliJ's, one per session, status dot + "?" badge)
| question pane (resizable, terminal-like, shows one question with its run-up) | "Waiting on you" list.
- Status states: Working, Waiting on you, Subagents working (blue: its own turn ended, subagents or background tasks still run), Waiting on something else (teal), Blocked, Stalled, Finished.
- Each Status row shows the context used after the state (user, 2026-12-02): "kitbash" / "Waiting on you (22%)".
  From the latest assistant usage in the transcript ÷ the model's context window; amber from 70%, red from 85%.
- The header shows account-wide usage (user, 2026-12-02): "Week 80% used · resets Saturday 12pm" and the 5-hour figure.
  Exact source for both this and context %: the status line's stdin JSON (`context_window`, `rate_limits`). A wrapper
  script writes it to `~/.claude/fleet/status/<session_id>.json` and passes the JSON on to his `statusline.py` unchanged
  (installing it changes the global statusLine setting: needs his OK). Transcript usage is the fallback.
- Waiting on you: tickets (decision / permission / review), longest wait first. Clicking one opens it in the question pane.
- Question pane: header (session, kind, waited, "show the whole session"), the agent's last steps and the question,
  option buttons, a text box, **Send** (left) and **Close** (right). Send types the message into the session.
  The agent decides whether it was an answer and closes its own ticket; Close is the user's fallback.

**Queue:** who-waits-on-whom chains followed to the root (Blocked when the root waits on the user, has stalled, or
the chain loops), and resource cards (holder, what it is doing, who is in line).

**Sprint** (added 2026-12-07, his ask: "like queue but focused towards short term objectives. Maybe a weeks work"): the week's
objectives across all projects, from `~/.claude/fleet/sprint.md` (docs/SPRINT-FORMAT.md). Goals fold, with done-of-total, a progress
bar and cost left; items carry a state badge and a cost (rough % of a weekly limit), totalled against the week's limit left. Agents
keep it by rule 11 of docs/agent-rules.md. Modelled on the Dauit page's To-do tab.

**Reports** (added 2026-12-03, between Queue and Resources): ask every session in the app (or one tag) for a status update; each
answers with the fleet `report` tool (Markdown + links to images, artifacts, files); one Haiku run compiles the replies into one page
(Needs you / Stuck / Moving / Sessions). Details: docs/NOTES.md, "Reports tab".

## Architecture

**Sessions are hosted.** The app starts `claude` in a pseudo-terminal per tab (node-pty, ConPTY on Windows) and shows it
with xterm.js (WebGL renderer). Answering = writing text + Enter into that pty, so the agent sees the user's own words
(no trust problem) and permission prompts can be answered from the pane. Sessions started elsewhere are
not shown (his ruling, 2026-12-17); the app manages only its own.

**Status sources.**
1. Transcripts: `~/.claude/projects/<project-slug>/<session-id>.jsonl`. Watched for last message, current tool, last
   activity time. Stalled = working but no new lines for N minutes.
2. A few global hooks (`SessionStart`, `UserPromptSubmit`, `Notification`, `Stop`, `SessionEnd`) appending one JSON line
   each to `~/.claude/fleet/events.jsonl`. No per-tool-call hooks (process start cost on Windows).
   Hooks are installed only with the user's OK.

**Agent tools (MCP server, later step).** `ask(title, question, options)`, `close()`, `wait_for(agent, why)`,
`done_waiting()`, `lock(resource)`, `unlock(resource)`. Locks never block the tool call: `lock` answers granted or
"#2 in line", and the agent runs `fleet await <resource>` as a background command that exits when the lock is free
(Claude Code wakes the agent when a background command exits). A turn that ends in a question with no `ask` gets an
"unlabelled" ticket from the last message. Rules for agents go in the user's global CLAUDE.md.

**Shared state.** `~/.claude/fleet/`: `events.jsonl`, `tickets/`, `locks/`, `waits/`, plain JSON. The app, hooks and MCP
tools all read/write it; nothing must be running for agents to work, and the app catches up on start. Formats must not
depend on Electron (a Tauri backend may replace it).

## Stack

Electron + TypeScript, xterm.js (+ WebGL and fit addons), node-pty. Node 22 is installed. If performance is a problem
(stutter, audio dropouts), the backend moves to Tauri/Rust; the UI and file formats stay.

## Build order

0. Spike: node-pty installs on this machine; `claude` renders correctly in xterm.js; typing works; text typed while the
   session is busy queues cleanly; CPU of the app's processes while Claude streams, compared with IntelliJ.
1. Status + Waiting, read-only, from transcripts (+ hooks once installed), with desktop notifications.
2. Hosted terminals: tabs, launch / resume sessions, question pane typing into the pty.
3. Agent tools: `ask` / `close` + CLAUDE.md rules.
4. Queue tab: locks, waits, blocked chains.
5. (Dropped 2026-12-17: the relay for sessions not hosted. The app manages only its own sessions.)
