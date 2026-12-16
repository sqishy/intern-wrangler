# To do

Open work only, in the format of docs/TODO-FORMAT.md (the Todo tab reads it). Finished work goes in docs/NOTES.md and git.

## Performance

- [ ] He tries the app with music playing: any stutter or audio dropout is a bug [waits: user]
  The fallback is a Tauri (Rust) backend. The stutter marker (Ctrl+Alt+M) writes the moment into E:/cpu-log for the lead's logger.

## Status column

- [ ] Context window table knows only Opus 5.5 and 1M ids
  `src/core/usage.ts`: add others (e.g. Fable 5.2) when a status line shows them.
- [ ] Decide whether the Status column shows subagent transcripts [waits: user]
  `<session>/subagents/*.jsonl` only feed "Subagents working (n)" and the Queue tab's nested teammate tasks now.

## Sessions outside the app

- [ ] Answer permission prompts of sessions outside the app [parked]
  They can only be answered in their own terminal. The PermissionRequest hook (tool_name, tool_input; can answer allow/deny
  through hookSpecificOutput.decision.behavior) could let the question pane answer them.
- [ ] Fleet tools for sessions outside the app [waits: user]
  Install the MCP server and docs/agent-rules.md globally; needs his OK, and he sees the rules first.
- [ ] Relay for sessions started outside the app (old step 5) [parked]
  Parked: he chose sessions in the app.

## Session host

- [ ] Start the session host outside any kill-on-close job
  Node cannot set CREATE_BREAKAWAY_FROM_JOB. Fine from the Start menu, but a launcher that puts the app in a kill-on-close job
  would take the host with it. A tiny native or PowerShell/WMI starter could avoid that.
- [ ] Release locks of hosted sessions that end while the app is closed
  Today they are released only when the app next sees their SessionEnd.

## Builder limit

- [ ] Look at the Builders card in the running app
  Built 2026-12-06 with typecheck and tests only (docs/NOTES.md "Builder limit"). After the app is rebuilt and restarted: check the card
  on the Resources tab (limit and review backlog steppers, Free / To front / Remove / Open page / Reviewed), and one live queue hand-over.

- [ ] Park a builder that waits on a lock
  Owner 2026-12-15 (pick "a. Both", from the Dauit manager): an agent that only waits on a resource (a fleet lock such as "world-133" or a
  kitbash file) should not hold a builder slot. A fleet call (e.g. `build_park <job> <lock>`) gives the slot back and puts the job in the
  lock's line; when the lock is granted the job takes a slot back ahead of the builder line. Also their word: the builder role is for
  token-heavy work; light jobs such as stamps take no slot.

- [ ] Locks per subagent
  2026-12-15: lock/unlock key on the session, so two subagents of one session are both "Granted" the same resource and one's unlock
  frees the other's hold (two real world stamps ran at once in cobblemon-adventure-world; caught in the backup step). Give each subagent
  its own holder id (agent id from the hook context) so a lock serialises them too; until then managers hand out turns by message.

## Session API (beta)

- [ ] Trial runs of the session API, then decide whether it may become a default [waits: user]
  Built 2026-12-09 (docs/NOTES.md "Session API"): fleet tools session_spawn / session_prompt / session_read / session_end and
  `fleet await-session`. Agent rule 12: agents propose it with `ask` and use it only on his yes. Suggested first trial: the next
  Cobblemon city build (Halcyra) as a spawned session instead of a `worker` subagent. Checked live 2026-12-09 (spawn, prompt,
  refusal while working, wait through a 17 s turn, read, end); only sessions started after that day's app restart have the tools. Open: spawned sessions do not get worker.md's
  350k compaction; a "started by" line in the Status column; folders not yet trusted stop at Claude Code's trust prompt.
