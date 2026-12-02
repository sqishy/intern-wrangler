# Open work

- [ ] He tries step 0 himself with music playing: any stutter or audio dropout is a bug (fallback: Tauri backend)
- [ ] Context window table (`src/core/usage.ts`) knows only Opus 5.5 and `[1m]` ids; add others (e.g. Fable 5.2) when a status line shows them
- [ ] Subagent transcripts (`<session>/subagents/*.jsonl`) are ignored; decide whether the Status column shows them
- [ ] Permission tickets in sessions outside the app can only be answered in their own terminal (the PermissionRequest hook could change that later)
- [ ] Fleet tools for sessions outside the app: install the MCP server and docs/agent-rules.md globally (needs his OK; he sees the rules first)
- [ ] (Parked: he chose sessions in the app) Step 5: relay for sessions started outside the app
- [ ] Session host: started without CREATE_BREAKAWAY_FROM_JOB (Node cannot set it); fine from the Start menu, but a launcher that puts
      the app in a kill-on-close job would take the host with it. A tiny native or PowerShell/WMI starter could avoid that
- [ ] Locks of hosted sessions that end while the app is closed are released only when the app next sees their SessionEnd
- [ ] Sessions idle since before the hook recorded pids only show once they have a fresh event (their next prompt); a running claude.exe
      cannot be tied to its session without one
