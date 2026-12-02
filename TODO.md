# Open work

- [ ] Install the fleet hooks globally (written and tested; hosted tabs already get them through `--settings`): needs his OK
- [ ] He tries step 0 himself with music playing: any stutter or audio dropout is a bug (fallback: Tauri backend)
- [ ] Check the Windows toast actually appears (the app logs `[notify]`; toasts from an unpackaged dev Electron may need a Start-menu shortcut)
- [ ] Install the status-line tap globally (written and tested; hosted tabs already use it): changes his statusLine setting, needs his OK.
      Until then, sessions started outside the app get context % from the transcript and the header shows usage only while a hosted tab runs
- [ ] Context window table (`src/core/usage.ts`) knows only Opus 5.5 and `[1m]` ids; add others (e.g. Fable 5.2) when a status line shows them
- [ ] Many tabs: dispose the WebGL addon on hidden tabs (Chromium caps live WebGL contexts at ~16 per page)
- [ ] Subagent transcripts (`<session>/subagents/*.jsonl`) are ignored; decide whether the Status column shows them
- [ ] Hosted tabs do not survive an app restart or a renderer reload (the ptys die with the app; a reload orphans them until quit).
      Offer "resume the tabs you had open" on start (the session ids are known)
- [ ] Closed-ticket memory lives in the renderer's localStorage; move it to `~/.claude/fleet/tickets/` with step 3 so agents and the app share it
- [ ] Permission tickets in sessions outside the app can only be answered in their own terminal (the PermissionRequest hook could change that later)
- [ ] Step 3: MCP tools ask / close + global CLAUDE.md rules (needs his OK)
- [ ] Step 4: Queue tab (locks, waits, blocked chains)
- [ ] Step 5: relay for non-hosted sessions
