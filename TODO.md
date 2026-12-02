# Open work

- [ ] Install the fleet hooks globally (written and tested; hosted tabs already get them through `--settings`): needs his OK
- [ ] He tries step 0 himself with music playing: any stutter or audio dropout is a bug (fallback: Tauri backend)
- [ ] Check the Windows toast actually appears (the app logs `[notify]`; toasts from an unpackaged dev Electron may need a Start-menu shortcut)
- [ ] Context %: the window size per model is not in the transcript (the status line shows 1,000,000 for Opus 5.5); the status-line
      wrapper in DESIGN.md is the exact source. Until then the Status row shows "57k context", not a percentage
- [ ] Header usage (week / 5-hour) from the status-line wrapper (DESIGN.md; changes the global statusLine: needs his OK)
- [ ] Many tabs: dispose the WebGL addon on hidden tabs (Chromium caps live WebGL contexts at ~16 per page)
- [ ] Subagent transcripts (`<session>/subagents/*.jsonl`) are ignored; decide whether the Status column shows them
- [ ] Step 2: hosted terminals, question pane typing into the pty (Send / Close), `claude --resume` to move a session in
- [ ] Step 3: MCP tools ask / close + global CLAUDE.md rules (needs his OK)
- [ ] Step 4: Queue tab (locks, waits, blocked chains)
- [ ] Step 5: relay for non-hosted sessions
