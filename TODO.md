# To do

Open work only, in the format of docs/TODO-FORMAT.md (the Queue tab reads it). Finished work goes in docs/NOTES.md and git.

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

