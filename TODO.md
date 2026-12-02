# Open work

## Queue from the user, 2026-12-02 (in this order; delete each when committed)
- [ ] Hide test sessions from his app entirely (env marker from the dev host via the fleet hook; anything under agent-ide/scratch;
      postman and auto-name runs). Only the dev app shows them. Hide today's leftovers too
- [ ] End leftover test sessions still running (envtest-81 / -61 / -9d, "Rename tool test")
- [ ] Image paste into the question pane (Ctrl+V, drag-drop, thumbnails; Claude Code's own paste if reliable, else saved PNG paths)
- [ ] Dropping a session into a tag section also adds that tag (his answer; keeps other tags; Untagged = no change)
- [ ] Ctrl+Alt+M + "Mark stutter": append "<HH:mm:ss>,_MARK_,0,0,0" to E:\cpu-log\cpu-YYYY-MM-DD.csv, flash "Marked h:mm:ss pm"
- [ ] Messages tab: an "Ignore" button on flagged messages (already resolved). It clears the flag and drops it from the "N flagged"
      badge; the row stays in the feed, marked "ignored", with Undo. Stored per msg_id in ~/.claude/fleet/ (survives restarts)
- [ ] Work tab: per-session columns (grouped by tag) of each session's unfinished task list from its transcript, current item on top,
      teammates nested; NOT in the Status column. Agent rule: keep a task list for multi-step jobs

- [ ] He tries step 0 himself with music playing: any stutter or audio dropout is a bug (fallback: Tauri backend)
- [ ] Context window table (`src/core/usage.ts`) knows only Opus 5.5 and `[1m]` ids; add others (e.g. Fable 5.2) when a status line shows them
- [ ] Subagent transcripts (`<session>/subagents/*.jsonl`) are ignored; decide whether the Status column shows them
- [ ] Permission tickets in sessions outside the app can only be answered in their own terminal (the PermissionRequest hook could change that later)
- [ ] Fleet tools for sessions outside the app: install the MCP server and docs/agent-rules.md globally (needs his OK; he sees the rules first)
- [ ] (Parked: he chose sessions in the app) Step 5: relay for sessions started outside the app
- [ ] Session host: started without CREATE_BREAKAWAY_FROM_JOB (Node cannot set it); fine from the Start menu, but a launcher that puts
      the app in a kill-on-close job would take the host with it. A tiny native or PowerShell/WMI starter could avoid that
- [ ] Locks of hosted sessions that end while the app is closed are released only when the app next sees their SessionEnd
