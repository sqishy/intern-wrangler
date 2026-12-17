# Intern Wrangler

(Repo folder and internal ids such as the host pipe, AppUserModelID, env vars and package name still say `agent-ide`; renamed 2026-12-04.)

A desktop IDE for running many Claude Code sessions at once: a status pane for every session, a queue of
questions waiting on the user, a terminal-like pane for talking over one question, and a Queue tab showing who
is waiting on whom and on which shared resource. Design: `docs/DESIGN.md`. Approved mock-up:
`docs/mockup/Main.dc.html` (live: https://claude.ai/artifact/2FtN19xSnWnaagXScCicNn).

Read `docs/DESIGN.md` and `TODO.md` before working. Commit after each change. Add gotchas to `docs/NOTES.md`.

## Standing rules (user, 2026-12-02)

- **Electron now, Rust if it stutters.** His words: "lets start the implementation in electron but note that if we have
  performance issues we will move to rust." So build on Electron + xterm.js + node-pty, keep the UI and the
  `~/.claude/fleet/` file formats independent of Electron (so a move to Tauri swaps only the backend), and measure CPU
  when testing. The reason he cares: the IntelliJ terminal makes his machine stutter and his music cut out while
  talking to Claude. Any stutter here is a bug, not a polish item.
- **Sessions live in the app.** He chose this (2026-12-02: "This is actually ideal"): sessions are started inside the
  app and the app types into their terminals; IntelliJ is for code only. 
- **Only the app's own sessions.** His words (2026-12-17): "the resume ended sessions/managing sessions that weren't started in this app
  causes more problems than it solves. Can we make this just manage agents started within the ide? I still want it to reconnect to
  agents that I opened in this app when I restart the app though". No rows, questions or "Resume here" for outside or ended sessions;
  never add them back. Reconnecting to the host, and the offer to resume tabs lost with it (crash, reboot), stay.
- **Question pane: one Send (left), Close (right).** Whatever he sends is a plain message; agents close their own
  tickets; Close is only for when they fail to. No separate Ask / Answer buttons.
- **Global changes need his OK.** Installing hooks or an MCP server into `~/.claude/settings.json` (or any global
  config) affects every session on the machine: build and test them locally, then ask before installing.
- **No Windows notifications (toasts).** His words (2026-12-02): "I don't care about windows notifications. I hate them".
  They are off for his account and stay off. The app signals with its taskbar flash and its own UI only.
- **Never force a session host update.** His words (2026-12-09), after an "Update now" button ended and resumed every session:
  "never do that button. ever." The button is gone; a host update happens only when every hosted session is idle, subagents included (his condition, 2026-12-09: "so long as this includes sub agents too"). Never add a
  force or "update now" path back, and never shut the host down while sessions are busy.
- No AskUserQuestion clickable prompts; plain-text numbered choices. Paths shown to him as `C:/...`.
- **Task lists hold big tasks only.** His words (2026-12-02): "I'd prefer just big tasks. full features or builds really". The Work tab
  and agent rule 7 (`docs/agent-rules.md`) are for whole features, builds or jobs, never the small steps inside them.
- **Task tools only in the app's own sessions.** He declined (2026-12-02) setting CLAUDE_CODE_ENABLE_TODO_TOOLS globally: "the app's own sessions are enough".
- **Top tabs, in this order (his ruling, 2026-12-02; Sprint moved and Queue renamed Todo 2026-12-07):** Workspace, Sprint (his week's objectives), Todo (each session's task list and the repos' TODO.md; was "Work", then "Queue"), Reports, Resources (who waits on whom + locks; was "Queue"), Messages. Older docs and code ids still say Queue/Work for the old meanings.
