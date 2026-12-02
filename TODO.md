# Open work

- [ ] Install the fleet hooks globally (written and tested; hosted tabs already get them through `--settings`): needs his OK
- [ ] He tries step 0 himself with music playing: any stutter or audio dropout is a bug (fallback: Tauri backend)
- [ ] Windows toasts are off for his whole account (`ToastEnabled = 0`), so the app's toasts are dropped. Ask him: turn notifications on
      (all, or only Agent IDE), or rely on the taskbar flash the app now does
- [ ] Install the status-line tap globally (written and tested; hosted tabs already use it): changes his statusLine setting, needs his OK.
      Until then, sessions started outside the app get context % from the transcript and the header shows usage only while a hosted tab runs
- [ ] Context window table (`src/core/usage.ts`) knows only Opus 5.5 and `[1m]` ids; add others (e.g. Fable 5.2) when a status line shows them
- [ ] Subagent transcripts (`<session>/subagents/*.jsonl`) are ignored; decide whether the Status column shows them
- [ ] A renderer reload orphans the hosted ptys until quit (not a user action today; matters if a reload button is added)
- [ ] Permission tickets in sessions outside the app can only be answered in their own terminal (the PermissionRequest hook could change that later)
- [ ] Fleet tools for sessions outside the app: install the MCP server and docs/agent-rules.md globally (needs his OK; he sees the rules first)
- [ ] (Parked: he chose sessions in the app) Step 5: relay for sessions started outside the app
