# Notes and gotchas

## Stack choices (step 0, 2026-12-02)

- **pty: `node-pty` 1.1.0** (the official package). Since 1.1.0 it ships prebuilt binaries for win32-x64 (`prebuilds/win32-x64/pty.node`,
  `conpty.node`, plus its own `conpty.dll` / `OpenConsole.exe`), so it installs without MSVC. It is N-API, so the same binary loads in
  Node 22 and Electron 45 with no rebuild. No fork needed.
- **Build: esbuild + tsc**, not electron-vite. Three small bundles (main, preload, renderer) from `build.mjs`, ~150 ms; `tsc --noEmit`
  checks types. Fewer moving parts and nothing Vite-specific to port if the backend moves to Tauri (the renderer is plain TS + DOM).
- **UI: plain TypeScript and DOM**, no framework yet. Revisit if the Queue tab and question pane get heavy.
- **Terminal font:** JetBrains Mono / Cascadia are not installed on this machine; xterm falls back to Consolas.

## Pure core (portable to Rust)

`src/core/transcript.ts` is the whole status logic and has no fs/Electron: lines in, state out. `src/core/tail.ts` (fs only) and
`src/core/fleetWatcher.ts` (fs + EventEmitter) are the Node shell around it. Tests: `npm test` (vitest).

## Transcript format (Claude Code 2.1.334, read from real files 2026-12-02)

`~/.claude/projects/<slug>/<session-id>.jsonl`, one JSON object per line. Subagents write to `<session-id>/subagents/agent-*.jsonl`
(ignored for now). Files get huge (465 MB seen): never read a whole file; the watcher reads the last 512 KB (widening up to 16 MB until it
holds a user/assistant line) and afterwards only appended bytes.

- Bookkeeping lines start with `{"type":"<name>"` and can be skipped without parsing: `api-request`, `api-request-blob` (up to ~2 MB a line),
  `data-flow-records`, `file-history-snapshot`, `mode`, `permission-mode`, `session-owner`, `atis-latch`, `queue-operation`, ...
- Conversation lines start with `{"parentUuid":...` and carry `type` (`user` / `assistant` / `system` / `attachment`), `timestamp` (UTC ISO),
  `cwd`, `sessionId`, `isSidechain`, `message`.
- `assistant`: one line per content block; several lines share `message.id`. `message.stop_reason` is `tool_use`, `end_turn`,
  `stop_sequence`, or **null on a partial block** (streaming / interrupted). `message.usage` gives the prompt size
  (`input_tokens + cache_read_input_tokens + cache_creation_input_tokens`). A synthetic `model: "<synthetic>"` line with
  `isApiErrorMessage: true` and text "No response requested." ends some turns (print mode).
- `user`: a prompt (`content` string or text blocks), a `tool_result` block, an injected message (`<task-notification>`, "Another Claude
  session sent a message", `isMeta: true` skill bodies), or `[Request interrupted by user]` / `[Request interrupted by user for tool use]`.
- `system` with `subtype: "turn_duration"` is written when a turn ends (also `stop_hook_summary` when Stop hooks ran).
- Titles: `ai-title` (`aiTitle`), `custom-title` (`customTitle`), `agent-name` (`agentName`).
- A **pending permission prompt is invisible in the transcript** (it looks like a long tool call). Only the Notification hook tells.

## Hook payloads (checked live 2026-12-02, hosted sessions with `--settings`)

Common: `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `permission_mode` (not on SessionStart).
- SessionStart: `source` = `startup` (also `resume`, `clear`, `compact`).
- UserPromptSubmit: `prompt`.
- Notification: `notification_type: "permission_prompt"`, `message: "Claude needs your permission"` (generic: the ticket title comes from
  the transcript's pending tool call instead, e.g. "Allow Bash: mkdir x?").
- Stop: `stop_hook_active`.
- SessionEnd: `reason` (`other` when the pty was killed).
`hooks/fleet-hook.mjs` keeps a whitelist of these fields (never tool inputs) and stamps `ts` (ms). Node start-up makes each hook ~70 ms.

## Gotchas

- **Inherited session variables.** If the app is started from inside a Claude Code session (as when an agent tests it), the env has
  `CLAUDECODE`, `CLAUDE_CODE_CHILD_SESSION`, `CLAUDE_CODE_MESSAGING_SOCKET`, ... A `claude` started with those thinks it is a child:
  "Transcript saving is off — inherited CLAUDE_CODE_CHILD_SESSION". `ptyHost.childEnv()` strips them. (`ANTHROPIC_API_KEY` is passed on
  untouched; the test sessions still showed the Claude Ultra subscription.)
- **`--settings <file>` adds hooks per process.** Hosted sessions get the fleet hooks that way with nothing global installed; sessions started
  elsewhere need the global install.
- **`--session-id <uuid>`** lets the app know a hosted tab's transcript before it exists (the file appears at the first prompt).
- node-pty on Windows keeps the Node process alive after the child exits until the pty is killed or the process exits; the app kills all ptys on
  quit (checked: no claude.exe or electron.exe left behind).
- The first run in a new folder shows Claude's "trust this folder" prompt; arrow keys + Enter pass through fine.
- `app.getAppMetrics().cpu.percentCPUUsage` reads very low (0.1-0.5 %) on this 24-thread machine; cross-check with
  `tools/cpu-sample.ps1`, which reports % of one core from process CPU times (15.6 ms granularity, so small values are noisy).
- Writing JSON with backslashes through the Bash tool mangles escapes; test hook payloads from vitest (`test/hook.test.ts`), not shell echo.
- WebGL: Chromium allows ~16 live WebGL contexts per page. One per tab is fine for now; with many tabs, dispose the addon on hidden tabs.

## CPU, step 0 (2026-12-02, one hosted claude, WebGL renderer, window 1600x960)

From `tools/cpu-sample.ps1`, % of one core, whole electron tree (3 processes) unless noted:

| phase | electron avg | electron peak (1 s) | claude.exe avg / peak |
|---|---|---|---|
| idle, claude open | 0.6 % | ~4 % | 0.7 / 2.5 % |
| streaming 400 lines (~50 s reply) | 3.7 % | ~15 % | 3.2 / 11 % |
| typing 10 chars/s during the stream | 6.9 % | ~29 % | 8.4 / 39 % |

Memory: ~460 MB working set across the four Electron processes (GPU 181, browser 129, renderer 108, utility 46).
No stutter test with audio has been possible from here; the user should run music while using it.

## Dev control (for agents testing the app)

`npm run build && electron . --dev-control=47011 --cpu-log=scratch/cpu.csv`, then `curl 127.0.0.1:47011/spawn`, `/type?tab=t1&text=...`,
`/shot?name=x` (PNG in `scratch/shots/`), `/phase?name=...`, `/eval?js=...`, `/quit`. See `src/main/devControl.ts`. Only listens on
127.0.0.1 and only with the flag.
