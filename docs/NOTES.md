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
- Stop: `stop_hook_active`, `last_assistant_message` (kept, last 4000 chars: the app takes the final message and the "ended in a
  question" check from it without waiting for the transcript line), `background_tasks` (not kept yet).
- SessionEnd: `reason` (`other` when the pty was killed). Its default timeout is only 1.5 s: keep the hook trivial.
`hooks/fleet-hook.mjs` keeps a whitelist of these fields (never tool inputs) and stamps `ts` (ms). Node start-up makes each hook ~70 ms.
The hooks are marked `"async": true` (no blocking, no enforced timeout); they print nothing and exit 0.

From the hooks docs (https://code.claude.com/docs/en/hooks, via the lead):
- Notification types: `permission_prompt`, `idle_prompt`, `agent_needs_input`, `elicitation_dialog`, ... The app treats
  `permission_prompt` as a Permission ticket, `agent_needs_input` and `elicitation_dialog` as Decision tickets, and ignores `idle_prompt`.
- SessionStart `source` also has `fork`. UserPromptSubmit and Stop ignore matchers. Subagent hooks add `agent_id` / `agent_type`.
- Shell-form hook commands run in Git Bash on this machine; an exec form with `"args"` skips the shell (faster). Not used yet.
- **Later idea, not built:** a `PermissionRequest` hook (input `tool_name`, `tool_input`; can answer allow/deny through
  `hookSpecificOutput.decision.behavior`) could let the question pane answer permission prompts directly instead of typing into the tab.

## Status-line JSON and the tap (checked live 2026-12-02)

Claude Code sends the status-line command a JSON on stdin with (among others) `session_id`, `transcript_path`, `cwd`, `model.id` /
`model.display_name`, `version`, `effort.level`, `workspace`, `cost`, `prompt_cache`, `exceeds_200k_tokens`, and:
- `context_window`: `context_window_size` (1000000 for `claude-opus-5-5`), `used_percentage` (integer), `remaining_percentage`,
  `total_input_tokens`, `total_output_tokens`, `current_usage` {`input_tokens`, `output_tokens`, `cache_creation_input_tokens`,
  `cache_read_input_tokens`} (null, with null percentages, before the first reply).
- `rate_limits`: `seven_day` / `five_hour` {`used_percentage`, `resets_at` (epoch seconds)}; only the ones the account has
  (today only `seven_day` appeared).
Checked: `used_percentage` = (input + cache read + cache write) ÷ window; output tokens are not counted (57,364 of 1M = 6%).

`hooks/statusline_tap.py` saves a whitelist of those fields plus `ts` to `~/.claude/fleet/status/<session_id>.json` (write to a temp file,
then rename), then runs the real status line on the same JSON: `python <x>.py` runs inside the same Python process (runpy), anything
else as a child process. A failed write is swallowed. Cost: ~20 ms on top of his statusline.py (about 95 ms vs 75 ms, Python start-up
dominates). Hosted tabs already use it through `--settings` (the app reads his `statusLine.command` and puts it after the tap).

Context % per session: the status-line snapshot when it is not older than the transcript's newest usage (minus 5 s), else the transcript:
newest assistant `usage` (input + cache read + cache write) ÷ a small window table in `src/core/usage.ts` (`[1m]` suffix and
`claude-opus-5-5` = 1M; Opus 5.5 ids carry no 1M marker; unknown models such as `claude-fable-5-2` show the token count, "57k").
A `compact_boundary` line carries `compactMetadata.postTokens`, so the figure drops at once after /compact; checked on real transcripts
(180,986 -> 16,676 at the boundary -> 68,145 at the next reply; auto-compacts seen at 238k-422k on the 1M model).
The header's week / 5-hour figures come from the newest snapshot of any session (the limits are account-wide); a limit whose reset time
has passed is not shown, and nothing is shown without a snapshot.

## Gotchas

- **He may be running the app while an agent tests it.** A test window that pops up over his work gets closed (it happened: the test app
  quit 5 s after start). Test runs use `--hidden` (the window paints off screen; `capturePage` and WebGL still work) and `--dev-control`
  gives them their own profile (`scratch/userdata-dev`), so two copies never fight over the cache ("Unable to move the cache: Access is
  denied") or the settings file. Hosted tabs from his copy and a test copy both write to the same `~/.claude/fleet/`, which is fine.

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

`npm run build && electron . --hidden --dev-control=47011 --cpu-log=scratch/cpu.csv`, then `curl 127.0.0.1:47011/spawn`, `/type?tab=t1&text=...`,
`/shot?name=x` (PNG in `scratch/shots/`), `/phase?name=...`, `/eval?js=...`, `/quit`. See `src/main/devControl.ts`. Only listens on
127.0.0.1 and only with the flag.

## Step 2: answering from the question pane (checked live 2026-12-02, hidden test window)

- **Send** types the message into the tab's pty, waits 120 ms, then sends Enter (`PtyHost.send`). Text and Enter in one write are taken
  as one paste: the Enter becomes a newline instead of submitting. Multi-line messages go in as a bracketed paste
  (`ESC[200~ ... ESC[201~`); checked: a three-line message arrived as one message ("Reply with the number of lines" -> "3").
  While the session is busy, the message queues in Claude's input like typed text.
- **Option buttons** for a decision come from a list at the end of the question (`parseOptions`: "a. ...", "1) ...", optionally
  followed by one closing line). A click fills the text box; Send sends it.
- **Permission prompts** are answered with the item's digit: Claude Code's menus take the number directly, no Enter. Checked on a real
  prompt in default permission mode: "4" = No ("Did not run 1 call"), "1" = Yes (the folder was made). The choices are read off the tab's
  screen (`parseMenu` over the xterm buffer: the last "1. ... 2. ..." block, wrapped labels joined) whenever the screen changes, so the pane
  shows the prompt's own wording, including "Yes, and always allow access to <folder> from this project".
- **Resume**: `claude --resume <id>` in the session's cwd keeps the same session id and appends to the same transcript file (checked).
  A session not seen to end (no SessionEnd) might still be open in another terminal, so Resume asks once ("close it there first") before
  it starts; two copies of one session would both write to it.
- The question pane is rebuilt only when what it shows changes (ticket, steps, menu), so typing in its box survives the many snapshot
  updates (checked: focus and draft kept over 20 s of updates). Drafts are kept per ticket.
- Close (the user's fallback) remembers the ticket key (`<session id>:<since>`) in localStorage for 48 h; a new question from the same
  session has a new key and shows again.
- Splitter: drag or arrow keys (Shift = bigger steps), 360-1000 px but never leaving the terminal under 420 px; the chosen width is kept
  in localStorage and restored when the window grows back.
- Hidden test windows: `capturePage` can return the previous frame; wait a moment after a change before taking a picture.
- Driving the pane from `/eval`: `el.click()` returns undefined, so `click() ?? 'x'` always gives 'x' (that misled one test).

## Steps 3 and 4: fleet tools and the Queue tab (checked live 2026-12-02 with two hosted sessions)

Only hosted tabs get the tools, per process (nothing global): each tab starts claude with
`--mcp-config <userData>/mcp/<session id>.json` (server `fleet`: `node out/fleet/mcp.js --session <id>`; the server must know which
session it serves, and the session id is fixed by `--session-id` / `--resume`) and `--append-system-prompt-file docs/agent-rules.md`.
The hosted `--settings` file allows `mcp__fleet` so the tools never prompt.

**Fleet files** (`~/.claude/fleet/`, plain JSON, one file per item, written via temp file + rename):
- `tickets/<id>.json`: `{id, session_id, kind: decision|review|unlabelled, title, question, options[], created, status: open|closed,
  closed_by: agent|user, closed_at, derived_key?}`. `ask` makes one; `close` (agent) or the pane's Close (user) closes it. When the user
  closes a ticket the app derived from a transcript, the app writes a closed `d-<key>.json` with `derived_key`, so the Close sticks for
  every reader. An open `ask` ticket hides the derived one for that session. Closed tickets are deleted after 7 days (on app start).
- `locks/<resource>.json`: `{resource, holder, since, doing, queue: [{session_id, since, wants}]}`. Changed only under the mutex
  `locks/.<resource>.mutex` (exclusive create; older than 10 s = left by a crash). Unlock hands the resource to the next in line at once.
  Checked: six processes racing for one lock end with one holder and five in line, no duplicates.
- `awake.json`: `{holders: [{session_id, since, why}], saved: {standby_ac, standby_dc, hibernate_ac, hibernate_dc} | null, saved_at}`
  (src/fleet/awake.ts, his ask 2026-12-16). `keep_awake` / `allow_sleep` (and `cli.js keep-awake|allow-sleep`) change it under the mutex
  `locks/._awake.mutex`. The first holder saves the timers (seconds, from `powercfg /q SCHEME_CURRENT SUB_SLEEP STANDBYIDLE|HIBERNATEIDLE`)
  and sets all four to 0; the last one out writes the saved ones back (`/setacvalueindex`, `/setdcvalueindex`, `/setactive`; no admin
  needed, checked live). A session seen to end is taken off too. Why timers: a SetThreadExecutionState keep-awake loop did not stop idle
  sleep on his PC (15 Dec: the PC slept after its 2 h timer while the request was held). The Resources tab's "Keep awake" card lists the
  holders, with Remove each and "Restore sleep now".
- `waits/<session id>.json`: `{session_id, since, on: {type: agent, id, why} | {type: resource, id, wants} | {type: job, what}}`.
  `lock` sets a resource wait when queued; the hand-over clears it; `wait_for` / `done_waiting` set and clear agent waits.

**`fleet await <resource> --session <id>`** (`node out/fleet/cli.js`) polls the lock file once a second and exits 0 when the session holds
it (2 if it is not in line, 3 after `--timeout-min`, default 120). The `lock` tool's answer gives the agent the exact command. Live: B was
queued behind A, ran it as a background command and ended its turn; when A unlocked, B was woken by the command's exit ("Background
command ... completed"), said "got it" and unlocked.

**Status:** between turns, a session with an open `ask` ticket is Waiting on you; one with a wait file is Waiting on something else.
`src/core/queue.ts` follows each wait to its root (an agent wait by session id, id prefix, agent name or title; a resource wait to its
holder). Blocked when the root waits on the user, has stalled, has stopped (finished / ended while others wait on it), or the line loops.
A working session is never blocked by its own wait. A resource is stuck when someone waits and its holder will not move by itself; its card
offers "Free it for the next in line" (`unlock --force`).

**Resume on start:** the main process keeps `<userData>/open-tabs.json` (the live hosted tabs; not cleared when the app quits) and the
renderer offers "N tabs were open when the app last closed: Resume all". Checked: both test sessions came back with their ids and fleet tools.

Gotcha found: a tab opened while another is selected had its xterm at the default 80x24 while the pty was 120x36 (it never got fitted
while hidden), so its screen was garbled until shown. New tabs now start at the size of the terminal on screen.

## Follow-ups to steps 3 and 4 (checked live 2026-12-02)

- **`who`** lists the fleet from `~/.claude/fleet/sessions.json`, a roster the app writes when the sessions' ids, titles or states change
  (`{written, sessions: [{id, title, folder, state, hosted, last_activity}]}`; ended sessions left out). Without the app running there is
  no roster and `who` says so. Live: A called `who`, found B by its title, called `wait_for` with B's 8-character id; the Queue showed
  "A → waits for the colour choice from → B (Waiting on you)", Blocked, with "Answer it" (it opens the question). After the answer B closed
  its ticket and finished, and A's line turned "has stopped" until A called `done_waiting`.
- **Locks of ended sessions are released** by the app: when a hosted tab's claude exits (tab closed, app quit) or a SessionEnd is seen,
  `releaseSession` gives each held resource to the next in line, takes the session out of every line and drops its wait; the Sent list
  says so ("X ended holding R: released to the next in line."). Live: closing A's tab handed `scratch-test2` to B, whose `fleet await`
  exited and woke it. A *finished* session that still holds a lock is not released: its line shows Blocked ("has stopped").
- **WebGL only on the visible tab.** Each tab's WebGL addon is attached when the tab is shown and disposed when hidden, so at most one
  WebGL context is live (Chromium allows ~16 per page). Hidden tabs keep their buffer and use the DOM renderer.
- **Toasts.** Windows shows toasts from an unpackaged app only through a Start-menu shortcut that carries the AppUserModelID. The app now
  writes `%APPDATA%/Microsoft/Windows/Start Menu/Programs/Intern Wrangler.lnk` (target electron.exe with this folder, id `agent-ide`; it also
  starts the app) when it is missing or points elsewhere. Even so, his toasts are dropped: Electron reports "shown" then "failed: Settings
  prevent the notification type from being delivered" (HRESULT 0x803E0114), and `HKCU/Software/Microsoft/Windows/CurrentVersion/
  PushNotifications` has `ToastEnabled = 0`, i.e. notifications are off for the whole account. Not changed (his setting). As a fallback
  the app flashes its taskbar button when something new waits on him and the window is not focused.
- Reading the notification database to check toasts: copy `%LOCALAPPDATA%/Microsoft/Windows/Notifications/wpndatabase.db` (+ -wal, -shm)
  and open the copy with sqlite; never open the live file.

## Session host (checked live 2026-12-02)

- **Layout.** `src/host/host.ts` (plain Node, ~170 lines: pty spawn, 4 MB scrollback per session, pipe server) is built to
  `out/host/host.js` and installed with node-pty's runtime files into `%LOCALAPPDATA%/agent-ide/host/v-<sha1 of host.js + node-pty
  version>/`. It runs under the system `node`, not Electron (so it never locks electron.exe and survives Electron upgrades). Pipe:
  `\.\pipe\agent-ide-host-<user>`; protocol: `src/host/protocol.ts` (NDJSON: hello, spawn, write, resize, kill, forget, replay,
  shutdown / hello, spawned, data, exit, tabs, replay). Log: `<host home>/host.log`; `running.json` has pid and version.
- **Detached for real.** The app starts `node host.js --detach`; that process starts the real host detached and exits at once, so
  the host's parent is gone. Checked: the host's ParentProcessId pointed at a dead process; `taskkill /F /T` on the test app's
  Electron killed all 5 Electron processes and left the host and its claude running.
- **The survival test.** A hosted session started a 180-second background loop writing a counter to `scratch/counter.txt` and a
  background subagent (`sleep 75`, then "finished"). Then: `taskkill /F /T` of the whole Electron tree at counter 22; counter went
  34 -> 53 while no UI ran; the UI reopened and reattached with the full scrollback (`30-reattached.png`); the UI was closed and
  reopened again on a new build; the loop reached 180 without a gap and the session reported "Both are done" (the subagent finished).
- **Host update.** With a changed host build, the reopened UI showed "Session host update waiting for 1 session to go idle"
  (`31-host-update-waiting.png`) for as long as the session's background tasks ran; 4 s after the Stop event with no running
  background tasks it shut the old host down, started the new one and resumed the session (same id, `--resume`), replacing the
  dead tab. Busy = mid-turn (working, or at a permission prompt), running `background_tasks` at its last Stop (entries look like
  `{id, type: "shell", status: "running", description, command}`), or a subagent transcript written in the last 90 s.
- **Reload.** F5 / Ctrl+Shift+R reloads the window; the renderer asks for the host's tabs and replays them (checked).
- **Test isolation.** `--dev-control` runs use their own pipe (`agent-ide-host-dev`) and host folder (`scratch/host-dev`), so a test
  never shows up in or stops the host his copy uses. `AGENT_IDE_HOST_PIPE` / `AGENT_IDE_HOST_HOME` are stripped from the sessions' env.
- **Not covered:** `CREATE_BREAKAWAY_FROM_JOB` is not set (Node cannot). If the app were started inside a Windows job that kills on
  close, the host would be in that job too. Started from the Start menu (Explorer) there is no such job. A host crash ends its
  sessions (resume offer); locks of sessions that end while no UI is running are released when the UI next sees their SessionEnd.

## Global install (2026-12-02, by the lead with his OK)

`~/.claude/settings.json` now has the five fleet hooks (`node .../hooks/fleet-hook.mjs`, async) and the status line runs through
`hooks/statusline_tap.py` (backup: `settings.json.bak-before-agent-ide`). These files in the repo are live for every session on the
machine: change them carefully and run their tests first. Hosted tabs add their own hooks / tap only when the global ones are
missing, and the reader drops an event that repeats the previous one of the same session and kind within 2 s.

## Launch

`launch.js` is the Electron entry (`package.json` main): it rebuilds when any file in `src/`, `build.mjs` or `package.json` is newer
than the oldest output, then loads `out/main.js`; a failed build shows the error and runs the last good build. The Start-menu
shortcut (`npm run install-shortcut`, also repaired on start if it exists but points elsewhere) targets
`node_modules/electron/dist/electron.exe "<repo>"` with `assets/icon.ico` and AppUserModelID `agent-ide`. No Windows toasts (his
rule): new tickets flash the taskbar button.

## Ended sessions are hidden (2026-12-02; the checkbox, "Resume here" and the read-only rows went 2026-12-17, see "Only the app's own sessions")

His rule: "just filter out the ones marked ended". The Status column and the waiting list list every session except the ended ones
(`isRunning` in `src/core/transcript.ts`); a checkbox at the bottom of the Status column, "Show ended sessions (N)" (remembered in
localStorage), lists them greyed, each with "Resume here" (a new tab running `claude --resume <id>` in its folder). Running
read-only sessions also have "Resume here"; it asks once to close the session in its other terminal first. Ended means: a hosted
session whose pty exited; a SessionEnd; a claude process (pid from the hooks) that is gone; or a session with no recorded pid that
the claude process list cannot account for (`src/core/liveness.ts`: a claude.exe whose command line names the session is that
session; otherwise only as many unknown sessions can be running as there are claude.exe processes not known to belong to a session,
and the most recently active of them are kept). Checked on his machine (read-only): 7 claude.exe processes, 7 sessions listed,
17 behind the checkbox; my killed test sessions, which had no pid, were among the ended.

- **The claude pid.** `hooks/fleet-hook.mjs` walks up from its parent to the first `claude.exe` (checked: node <- bash <- bash <-
  bash <- claude.exe for a Bash-tool child; for a hook the shell chain is shorter) using one PowerShell CIM query (~0.4 s), and
  stores `{pid, started}` in `~/.claude/fleet/pids/<session>.json`. Every event carries `claude_pid` and `claude_started`. The lookup
  runs on SessionStart (a resume is a new process), when no cache exists, or when the cached pid has died; other events cost only a
  file read (~75 ms total per hook, as before). Checked with a print-mode session in scratch: pid recorded on SessionStart, the
  session listed while its process ran and moved to the ended list when it exited.
- **In the app** (`src/main/procs.ts`): `process.kill(pid, 0)` on every snapshot; one background PowerShell query at start and every
  2 minutes lists processes (start times, and the claude.exe command lines), so a reused pid is not taken for the session. A dead process marks the session ended: its question leaves the waiting list and its locks are released.
- Gotcha: the hook file is live for every session on the machine. An edit through a Python heredoc turned `\r?\n` into a raw line
  break and broke it (a syntax error) for about a minute. Edit it with the Edit tool, then `node --check hooks/fleet-hook.mjs`.

## Terminal colours and font (2026-12-02)

- **NO_COLOR was the colour loss.** Claude Code's Bash tool sets `NO_COLOR=1` for its commands, so an app started by an agent (and his
  copy had IntelliJ's `TERMINAL_EMULATOR=JetBrains-JediTerm` in its env, so it came from that side) passed it to every hosted claude, and
  Claude Code then draws its whole UI monochrome (white logo, no yellow "auto mode on", no blue code). `childEnv` now drops `NO_COLOR`,
  `FORCE_COLOR`, `CLICOLOR*` and the variables naming another terminal (`TERMINAL_EMULATOR`, `TERM_SESSION_ID`, `TERM_PROGRAM*`,
  `WT_*`, `COLORFGBG`) and keeps `TERM=xterm-256color`, `COLORTERM=truecolor` (test: `test/childEnv.test.ts`). Checked with the same
  prompt before/after: `scratch/shots/colour-before.png`, `colour-after.png`. A session keeps the env it started with: sessions started
  before the fix stay grey until they are restarted (`/exit`, then Resume) under an app that has the fix.
- **Theme** (`src/renderer/termTheme.ts`, the one place): his IntelliJ 2025.3 uses the stock "Dark" scheme and default terminal font
  settings. Values read from the install: `lib/app.jar` `themes/expUI/expUI_darkScheme.xml` (background `1e1f22`, text `bcbec4`, caret
  `ced0d6`) and its parent "Darcula" in `DefaultColorSchemesManager.xml` (the 16 `CONSOLE_*_OUTPUT` colours, selection `214283`);
  `plugins/terminal/lib/terminal.jar` (line spacing 1.2); `FontPreferences` defaults (JetBrains Mono 13). IntelliJ's 7 is GRAY `808080`
  and 15 is WHITE. The "Islands Dark" scheme (`191a1c`) is a different, newer scheme; he is not on it.
- **Font files:** JetBrains Mono is not installed system-wide, so four faces (SIL OFL 1.1) were copied from IntelliJ's `jbr/lib/fonts`
  into `assets/fonts`; `build.mjs` copies them to `out/renderer/fonts`, `style.css` declares them. `loadTerminalFont()` runs before the
  first terminal opens, otherwise xterm measures the cell with the fallback font. The UI's other mono text (`--mono`) now uses it too.
- Applying: the theme/font is renderer code (F5 after a build); the env fix is main-process code (app restart). The host is unchanged.

## Renaming sessions (checked live 2026-12-02, test host, hidden window)

- **His rule: right-click only.** Right-click a tab or a Status row, choose Rename, type; Enter saves, Esc cancels, leaving the box
  (blur) saves. An empty name drops his name and the app shows Claude Code's title again. While the box is open the list it sits in
  is not redrawn (a redraw would steal the focus); a tab swaps its `<button>` for a plain `div` while editing (inputs inside buttons
  take typing badly).
- **Store:** `~/.claude/fleet/names/<session id>.json` = `{session_id, name, set_at, claude: pending|synced, claude_before}`, one file
  per session like tickets/locks/waits (no shared file to race on). The watcher reads it with the other fleet state and puts the name
  into `SessionView.title` (Claude Code's own title stays in `claudeTitle`), so the tab, Status row, waiting list, question pane,
  Queue tab and the `who` roster (`sessions.json`) all follow; the queue also keeps Claude Code's title as an alias for `wait_for`.
- **Claude Code has `/rename <name>`** (2.1.334): a local command, no model turn, works before the first prompt, takes spaces. It writes
  `custom-title` and `agent-name` lines to the transcript (what its resume picker shows) and injects a short "The user named this
  session ..." reminder for the model. The app types `/rename <name>` into a hosted tab only when the session is not mid-turn and
  Claude Code's input box is empty (`inputBoxEmpty` in `src/core/promptMenu.ts` reads the bottom of the buffer: rule, `❯ `, rule;
  a draft, a menu or a dialog means wait). It retries on every snapshot and every 3 s. Checked: renamed while the session was writing
  a long reply, it stayed `pending` until the turn ended, then synced; with "half a draft" in the box it waited until the draft was
  cleared. Sessions outside the app keep the name in the app only (synced if they are later resumed here).
- **Renamed in Claude Code itself:** if the transcript's custom title changes to something that is neither his name nor the title it
  had when he named it (`claude_before`), Claude Code's newer title wins and his entry is deleted (checked: `/rename typed-in-claude`
  typed in the tab replaced the app's name everywhere, roster included).
- Clearing his name does not undo the /rename already sent: Claude Code keeps that title, so the app falls back to it.
- Test helper: `/type` on the dev-control port JSON-parses its text, so a double quote in it fails; use single quotes.

## Tab strip scrolling (checked 2026-12-02, hidden test window, strip narrowed to 300 px with 5 tabs)

- The wheel over the strip scrolls it sideways (vertical or horizontal wheel; `preventDefault`, so the page never scrolls); a tab
  chosen anywhere (`select()`: Status row, waiting list, Queue, new tab) is scrolled into view clear of the fades, even if it was
  already the selected tab; `more-left` / `more-right` classes put a 32 px `mask-image` fade on an edge with tabs behind it.
- The glide is our own, time-based (180 ms ease-out on requestAnimationFrame): the browser's smooth `scrollTo` did not move the
  strip at all in the hidden test window, and rAF runs at ~2 fps there, so a frame-count animation crawled. Time-based lands on time
  at any frame rate.
- **Placeholder text in the input box.** A fresh Claude Code session shows a dim suggestion in its empty box (`❯ Try "fix lint
  errors"`), SGR dim. The rename sync reads the box with dim cells blanked (`bottomLinesNoDim`), else it would take the suggestion
  for a draft and wait forever. Checked: a fresh session synced at once; with "my draft" typed it waited. `__dev.cellAttrs(tab, text)`
  dumps a row's cell attributes for checks like this.

## Taskbar pin and Start search (2026-12-02)

- **Cause of "Electron" in Start and the bare-Electron pin:** Electron itself writes `Start Menu/Programs/Electron.lnk` (target bare
  electron.exe, no arguments, carrying the current AppUserModelID) the first time a toast is shown. Checked with a probe app in
  `scratch/lnkprobe` (AUMID `agent-ide-probe`: the link appeared at once, even though the toast was then refused by his settings). Step 0
  showed toasts with id `agent-ide`, so the stray link shared the id with "Intern Wrangler.lnk" and Start listed the app as "Electron". The
  lead deleted it. Now: the app shows no toasts (his rule; `test/noToasts.test.ts` fails if `new Notification(` comes back), and on
  start `removeStrayElectronLink()` deletes an `Electron.lnk` that is exactly ours (our electron.exe, no args, id `agent-ide`); checked
  by recreating it with the probe and starting the test app.
- **Pinning the running window:** `win.setAppDetails` sets the window's relaunch properties (id `agent-ide`, relaunch command
  `"<electron.exe>" "<repo>"`, the same as the shortcut, display name "Intern Wrangler", icon). Read back from the window's property store
  with `tools/window-props.ps1 -ProcessId <electron main pid>`. A pin made before this fix keeps the bare command: unpin it and pin again
  (or pin "Intern Wrangler" from Start).

## Clickable paths and URLs (checked live 2026-12-02, test host, hidden window)

- **Detection** is pure: `src/core/links.ts` (`findLinks`, tests in `test/links.test.ts`). URLs (http/https, balanced `()`/`[]` kept),
  `C:/...` and `C:\...` (spaces only inside quotes/backticks), Git Bash `/c/...` (opened as `C:/...`), `~/...`, and relative paths
  (`docs/x.md`, `TODO.md`); trailing `. , : ; ! ? ' " )` are not part of the link, `:line(:col)` is linked but stripped for opening,
  version numbers (`v2.1.334`) are not paths.
- **Terminals:** `registerTerminalLinks` in `src/renderer/termLinks.ts` (an xterm link provider). The main process resolves every path
  candidate (`path:resolve`: Git Bash form, `~`, relative against the tab's folder) and only paths that exist become links (cached
  10 s). Plain click opens (`path:open`: exists check, then `shell.openPath`, folders in Explorer; `url:open`: http(s) only,
  `shell.openExternal`); a drag selects (the click is ignored while there is a selection). A failure goes to the Sent list, never a
  dialog.
- **OSC 8 links bypass the link provider:** Claude Code prints links as OSC 8 hyperlinks, and xterm activates those with its own
  handler (`confirm()` then `window.open()`), which Electron opened as an app window (claude.ai hung on Cloudflare's "verify you're
  human"). Terminals now pass `linkHandler` (to `url:open`), and the main window denies every `window.open` and `will-navigate`
  away from `file:`, sending http(s) to `shell.openExternal`.
- **Claude Code wraps its own text, and xterm also marks it wrapped:** a long path in a reply came out as
  `● 1. C:/Users/.../docs/NOTES.m` (row filled to the last column) + `     d.` (Ink's indent written into the next row, which xterm
  flags `isWrapped`). So rows are joined when xterm says wrapped or the row above is full, and an indented continuation is read two
  ways: indent dropped (joined) and kept apart; the longer existing link wins. Checked: the split NOTES.md path is one link
  underlined over both rows; `C:/nope/missing.md` is not a link.
- **Question pane:** the run-up and the question are linkified (`linkifyText`): URLs and absolute paths only (relative paths are not
  checked there). Checked on one of his real questions (a `.blend` path).
- Dev checks: `__dev.links(tab)` lists every link in a tab's buffer, `__dev.readings(tab, row)` shows the joined text of a row.
  Clicking was not tried live (it would open his programs over his work); `path:open` on a missing file returns "not found".

## "Subagents working" (checked live 2026-12-02, read-only on his sessions)

- Blue status for a session whose own turn has ended (no question for him, not waiting) while helpers still run; "Waiting on
  something else" moved to teal `#2a9d8f` (clearly darker than the blue `#6aa8f0`), also in the Queue tab.
- **Count** = subagent transcripts that are working + non-agent background tasks running at the last Stop. Agents are judged by their
  transcripts, not by the Stop hook's `background_tasks`: an in-process teammate is listed there as `{type: "teammate", status:
  "running"}` for as long as it exists, also while it sits idle waiting for messages. A subagent transcript
  (`<session>/subagents/agent-*.jsonl`, with a `.meta.json` naming it) is working when its last conversation line is a user line (a
  message or tool result just came in) or an assistant line that did not end its turn (`tool_use`, or null while streaming); done after
  `end_turn`. Silent for 30 min = not counted. `src/core/subagents.ts` (tail read cached by size and mtime).
- Live: the lead session (8d6ade37) showed "Subagents working (1)" while this builder worked, and its earlier builder (idle since
  13:05, last line `end_turn`) was not counted. Subagent transcript changes trigger a fresh snapshot at most every 2 s.
- The host-update gate is unchanged (it still treats any running background task or a subagent transcript written in the last 90 s as busy).

## Messaging addresses (M1/M2, checked live 2026-12-02 with test sessions)

- **`/rename` sets the messaging address at once.** Two hidden test sessions: after `/rename alpha-test` in A, B's ListAgents listed
  `alpha-test [15a101]` (same ref, new name) instead of `envtest-6e`; SendMessage to `alpha-test` delivered, to `envtest-6e` failed
  ("no session ... is reachable"). `claude --name gamma-test` sets it at start. So the app's Rename (which types `/rename` into hosted
  sessions) also renames the address.
- **Claude Code's registry:** `~/.claude/sessions/<pid>.json` = `{pid, sessionId, cwd, status: busy|idle, name, nameSource:
  derived|user, nameSince, messagingSocketPath, ...}`. Derived names are folder + 2 hex digits. Exact mapping of session id to
  address; the watcher reads it (`src/core/claudeSessions.ts`, mtime-cached) into `SessionView.address` / `addressSource`. The
  `<pid>.<hash>.key` files beside them are secrets: never read (the reader only takes `^\d+\.json$`). A dead process's file can stay;
  only sessions the app lists are looked up, newest `updatedAt` per session wins.
- **`who`** prints `id8  to: "<address>"  title  [state]  folder`; agent rule 5: look the address up with `who` right before every
  SendMessage, never reuse an old name.
- **Auto-names:** a hosted session started after the feature first ran (`autoNameSince` in localStorage), still on a derived address,
  with no name from him, is named once from Claude Code's AI title (`shortName`: up to 3 words, lowercase, hyphens, unique) through
  the normal rename path. Live: "Capital of Peru" became `capital-peru` (registry name and roster address). Older sessions keep their
  address (renaming them would break whoever knows it).
- Gotcha for tests: Git Bash converts an argument starting with `/` into a Windows path when passing it to a native program
  (`/rename x` became `C:/Program Files/Git/rename x`). `export MSYS_NO_PATHCONV=1` first.

## Messages tab (M3, checked live 2026-12-02 on his sessions, read-only)

- Built from transcripts (`src/core/messages.ts`): the sender's `SendMessage` tool_use (`input.to`, `input.message`) and its
  tool_result (JSON `{success, msg_id, message}` or an error such as "No agent named 'envtest-6e' is reachable"); the receiver's
  user line with `origin: {kind: "peer", msg_id, name: <sender address>, body}`, written when the message is taken into a turn (while it
  waits in the inbox there is only a `queue-operation` line, which is skipped). Joined by `msg_id`: Not delivered / Sending / Unread
  (delivered, not yet in a turn) / Read. Results with `"routing"` are in-process teammate messages (lead and its builders): left out.
  Only the last 100 per session, and only what the transcript tail the watcher reads holds.
- Flags: not delivered; the receiver has ended while unread; "may be meant for X" when the opening greets another session ("X: ...",
  "@X", "To X") or a cue ("meant for", "intended for", "addressed to", "for the ...") names one by address, title of two words or more,
  or fleet id prefix (the sender and the recipient themselves do not count; a plain mention does not flag). Live: the one real misroute
  of the day (Solcruz builder's "meant for the rails/castle session (fleet 9acf417b ...)" sent to the lead's session) is flagged, and
  nothing else apart from the failed test send.
- Old addresses: a renamed session's earlier address is learned from delivered messages (receiver's `origin.name` = sender's address at
  the time; the sender's `to` = the receiver's address) and from `~/.claude/fleet/addresses.json`, which the watcher keeps from Claude
  Code's registry (every address seen per session). Without it a message to a pre-rename name looked unaddressed and was misflagged.

## Forward / Tell the sender (M4, checked live 2026-12-02 with test sessions)

- **Mechanism: the postman** (`src/main/postman.ts`). Nothing is typed into any session's input. The app runs a one-shot
  `claude -p --model haiku --name agent-ide-postman --session-id <uuid> --allowedTools SendMessage,ToolSearch --settings
  {"disableAllHooks":true}` in `<userData>/agent-ide-postman`, prompt on stdin: one SendMessage with the exact text between BEGIN/END.
  Checked first by hand: a print-mode session can SendMessage to an interactive one by address; the receiver sees a peer message
  from `agent-ide-postman`. After the run the app reads the postman's own transcript and checks the SendMessage `to` and `message`
  are exactly what it asked for (else it reports "the postman changed the text"). Cost: one small Haiku call, ~10-30 s. Nothing global.
- **Texts:** Forward = `[Forwarded by the user from Intern Wrangler] <from> sent this to <to> at <time>; it looks meant for you.` + the
  original. Tell the sender = `[From the user, via Intern Wrangler] Your message to <to> at <time> ("<first line>") <went to X but looks
  meant for Y | was not delivered | went to a session that has ended>. <I forwarded it to Z | Its address now is "Y". Look addresses
  up with the fleet who tool right before sending.>`
- **UI:** on a flagged message: "Forward to" (running sessions, the one it looks meant for preselected), Forward, Tell the sender
  (disabled when the sender is not running). Results go to the Sent list. In the feed the postman shows as "you, via the app"; its
  sessions are hidden from Status (cwd folder `agent-ide-postman`).
- Live: B sent "gamma-test: the colour palette is ready" to alpha-test → flagged "may be meant for gamma-test" → Forward delivered it
  to gamma-test (its transcript has the peer message with the exact text) → Tell the sender reached B.
- A session with no transcript yet (never prompted) is not in the snapshot, so it cannot be flagged or picked as a target.

## Tags and groups (T, checked live 2026-12-02, test sessions)

- Right-click a tab or a Status row → "Tags…": a small box with the tags comma-separated (suggests tags in use); Enter saves, Esc
  cancels, empty removes them. Stored one file per session: `~/.claude/fleet/tags/<session id>.json` = `{session_id, tags, set_at}`
  (`cleanTags`: trimmed, ≤ 32 chars, ≤ 12, duplicates ignoring case dropped).
- Status column: a chip row (All + every tag in use, and a "Group" checkbox) appears once any session has a tag. Grouped: one
  collapsible section per tag, sorted by name (a session with two tags shows in both, like objects in two Blender collections), then
  "Untagged"; collapsed sections, the chosen chip and the Group switch are kept in localStorage. A chip filters to that tag. Rows show
  their tags as small chips.
- The roster carries `tags`; `who` prints them and takes an optional `tag` (case ignored): "message all minecraft builders" = `who`
  with `tag: "minecraft builder"`, then SendMessage to each `to:` address. An unknown tag answers with the tags in use.
- MCP server processes are per session and started with the session: a session started before an mcp.js change keeps the old tools
  until it is restarted or resumed.

## Status order (checked live 2026-12-02, hidden test window)

- Rows never re-sort themselves: the order is his, kept in `~/.claude/fleet/order.json` (`{order: [session ids, top first], written}`).
  Sessions not in it yet go on top (newest first) and are written in at once; the very first time (no file) today's order is kept.
  Ended sessions keep their slot; the "Show ended" list is in the same order. The tab strip follows it. The waiting list keeps its
  longest-wait-first order (a queue).
- Drag a row (HTML5 drag and drop; a blue line above or below the target shows where it lands) or Alt+Up / Alt+Down on a focused row
  (swaps with the neighbour shown; stops at the edge of its tag section; focus stays on it). While dragging, the list is not redrawn.
- Tag groups use the same order. Dropping a row into another tag's section also adds that tag (his rule, 2026-12-02); its other tags
  stay, and dropping into "Untagged" changes no tags. Rows carry `data-section` (the section they are drawn in). Checked live.
- Test runs (`--dev-control`) use `order-dev.json`, so a test never reorders his list. Test sessions are tagged "test".
- Terminal tabs drag the same way (horizontal: a blue bar left or right of the target tab); a drop writes the same order.json, so
  tabs and Status always match. No tags change from a tab drop. The strip is not rebuilt while dragging. Checked: dragging the third
  tab onto the first's left half put it first in both the strip and the Status column; a plain click still selects.

## Agents name themselves (checked live 2026-12-02)

- Fleet tool `rename(name)` (2-4 words, at most 6): writes `names/<own session>.json` like the app's Rename (pending), with
  `claude_before` from Claude Code's registry when the session already has a user-set name. The app's existing sync then types
  `/rename` into the (hosted) session when it is idle with an empty input box, which also sets the messaging address. Agent rule 6:
  name yourself when the task is clear and again when it changes. Live: a test session called it mid-turn ("Rename tool test"); the
  name showed at once and was synced (custom-title written) after its turn ended.
- Sessions started before the build keep the old tool list (each session's MCP server is started with it).

## Auto-name (checked live 2026-12-02)

- Right-click a tab or Status row → "Auto-name": the main process takes the session's folder, Claude Code's title, the first request
  (from the head of the transcript), the latest request and the latest reply, and asks Haiku once: `claude -p --model haiku --tools ""
  --strict-mcp-config --no-session-persistence --settings {"disableAllHooks":true}` in the postman folder, prompt on stdin, env from
  `subscriptionEnv()` (no ANTHROPIC_API_KEY: his subscription). Nothing is saved (no transcript) and the session is not touched. The
  rename box opens with the suggestion selected: Enter takes it, Esc keeps the old name. Live: "Rename tool test" got "Fleet rename
  tool test" in about 10 s.
- A session with no transcript yet (no first message) cannot be auto-named; the Sent list says so.

## Markdown viewer (checked live 2026-12-02, hidden test window, scratch/mdtest)

- A plain click on a `.md` / `.markdown` link (terminal or question pane or Messages tab) opens it in the viewer tab; Ctrl+click opens
  the default program as before. One viewer tab, first in the tab strip, with an "M↓" badge; not a session, not in Status; × closes it.
- `src/renderer/mdViewer.ts`: markdown-it (`html: false`, so raw HTML in a file shows as text; linkify), a small task-list rule
  (`- [ ]` / `- [x]` → disabled checkboxes), highlight.js core with ~15 languages in IntelliJ Dark colours, DOMPurify over the output.
  Checked: `<script>`, `onerror=` and `javascript:` links in a file render as plain text; no element with an `on*` attribute.
- Links: `#x` scrolls to the heading (headings get GitHub-style ids); http(s) → browser; `.md` (relative to the file's folder, with an
  optional `#anchor`) → the viewer, with ← / → history; other files → default program; other schemes ignored. Relative images become
  `file:///` URLs (the page's CSP now allows `img-src file:`).
- Live reload: the main process watches the shown file with `fs.watchFile` (600 ms polling; editors that replace the file break
  `fs.watch`) and the viewer reloads keeping its scroll (checked: appended a line at scrollTop 600; it stayed at 600 with the line in).
- Header: the path, ← →, "Open in default program", "Show in Explorer" (`shell.showItemInFolder`).
- Dev hooks: `__dev.openMd(path)`, `__dev.mdHtml()`, `__dev.clickLink(tab, row, text, ctrl)` (plain click on a terminal .md link
  opened the viewer, checked).

## Test sessions are hidden from his app (2026-12-02)

- An agent's test sessions never show in his app (Status, tabs, Waiting, Queue, Messages, `who`, Show ended). Marked at the source:
  a `--dev-control` run sets `AGENT_IDE_TEST=1` in its own env, so its hosted sessions and postman/auto-name runs inherit it, and
  `hooks/fleet-hook.mjs` records it as `test: true` on every event. Also any session whose folder is under `<repo>/scratch` counts
  (that hides today's leftovers too), and the postman folder as before. The watcher drops them (`showTestSessions` is only on in the
  dev app), and the Messages feed drops messages from or to their addresses. Checked read-only against his real transcripts: only his
  8 real sessions remain, no envtest/alpha/gamma.
- Always end test sessions after a test: stopping the dev host (`scratch/host-dev/running.json` pid, `taskkill /T`) ends them all.

## Images in the question box (checked live 2026-12-02)

- Ctrl+V of an image, or dropping image files, onto the question box adds thumbnails under it (× removes); text pastes as before.
  On Send the images are saved as files in `~/.claude/fleet/pasted/<date>/<session8>-<time>-<n>.<ext>` and their paths are added to
  the message as `[imgN: C:/...]` lines; Claude reads them by path. Live: a red test image was pasted and sent; the session read
  the file and answered "red".
- Why not Claude Code's own image paste (Alt+V reads the system clipboard): the app would have to overwrite his clipboard for each
  image and wait for Claude Code to read it, while he may be copying something himself. Saved files are reliable and never touch his
  clipboard. The fleet folder rather than the session's folder: no stray files in his repos (`git status` stays clean).
- Sending follows the same rule as text: it types into the tab's input like Send always did.
- Tags (his ask, 2026-12-05): a paste puts `[imgN]` into the text at the caret (a drop: at the end), the thumbnail carries the same
  label, and the path lines are `[imgN: C:/...]`, so "the button in [img2]" points at one file. Removing a thumbnail removes its tag
  and renumbers the later ones (`src/renderer/imgTags.ts`). Not checked live yet: only the tag functions are unit-tested.

## New-session folder (2026-12-05)

- The new-session form starts at the folder of the last session opened or resumed in this run of the app; before any, the project
  folder (was `scratch/`, which he never wants). Kept in memory only: a new app instance starts at the project folder again, as he
  asked. Test runs (`--dev-control`) still default to `scratch/`, so their sessions count as tests.

## Stutter marker (2026-12-02)

- Ctrl+Alt+M (Electron `globalShortcut`, works while the app runs, also unfocused) or the header's "Mark stutter" button appends
  `HH:mm:ss,_MARK_,0,0,0` to `E:/cpu-log/cpu-YYYY-MM-DD.csv` (the lead's per-second CPU logger; the file and its header line are created
  if missing, so it works without the logger) and the button flashes "Marked 2:43:01 pm" for 4 s. `src/main/stutterMark.ts`.
- Test runs (`--dev-control`) do not register the global key (his copy owns it) and write to `scratch/cpu-log` instead. Checked there:
  the button wrote the line and flashed. The global key itself is only live in his copy; if another program holds Ctrl+Alt+M the app
  logs "[mark] Ctrl+Alt+M is taken".

## Work tab (checked live 2026-12-02)

- **Task tools are off by default.** In his setup no session had TaskCreate / TaskUpdate / TodoWrite (none in any transcript; a test
  session searched for them and found nothing). `claude -p --output-format stream-json` init lists the tools: with
  `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` they appear (TaskCreate, TaskGet, TaskList, TaskUpdate); `CLAUDE_CODE_ENABLE_TASKS=1` does
  nothing. Hosted sessions now get `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` (`childEnv`); sessions outside the app would need it in their own
  environment (a global change: ask him first).
- **Store** (read-only): `~/.claude/tasks/<list id>/<n>.json` = `{id, subject, description, activeForm, status: pending|in_progress|
  completed, owner?, blocks, blockedBy}`, plus `.highwatermark` / `.lock`. A deleted task's file is removed. List id: the session id
  in print mode; `session-<first 8 of the id>` for interactive sessions (also the in-process team's shared list: teammates' tasks carry
  `owner`). `src/core/tasks.ts` reads both; open items only, `in_progress` first.
- **Work tab** (next to Messages): one column per running session in his order, grouped by tag like the Status column; header = state
  dot, name, state; the current step highlighted (its `activeForm`, "Watering the plants") and the pending ones under it; teammates'
  steps under "↳ <owner>"; "after #n" for blocked steps. Click opens the session. Task file changes refresh within 2 s (fs.watch on
  the tasks folder). Agent rule 7: keep a task list for any job of more than one step.

## Ignore on flagged messages (checked live 2026-12-02)

- "Ignore" beside Forward / Tell the sender: the flag is dealt with. Stored per message key (msg_id, or the tool_use id of a send
  that failed) as `~/.claude/fleet/ignored/<key>.json`; the watcher marks the feed item `ignored`, the "N flagged" badge and "Only
  flagged" leave it out, the row stays with its flags struck through, an "ignored" chip and Undo (deletes the file). Checked: badge
  1 → 0 → 1 with Ignore and Undo.

## Repo task lists in the Queue tab (checked live 2026-12-02)

- `src/core/todoFormat.ts` (pure, `test/todoFormat.test.ts`) reads TODO.md in the format of docs/TODO-FORMAT.md: `## ` areas,
  `- [ ] Title [doing: X] [waits: Y] [parked] [since: D]` tasks (tags read from the end of the line), details = following lines
  indented two spaces (a blank line inside details is kept when the next line is indented again; fenced code inside details is fine).
  Everything else after the first area is a misfit with a reason (ticked task, plain bullet, `###`, prose at column 0, an indented
  line not under a task, unknown tag, a task before any area); the intro before the first `## ` is free.
- `src/core/repoTodos.ts`: the git root above each running (non-test, not ended) session's folder, and its TODO.md parsed, cached
  by mtime; each TODO.md is polled every 1.5 s (`fs.watchFile`) so edits show at once. Snapshot field `repos`.
- Queue tab, under the session columns: one section per repo ("AGENT-IDE · TODO.md", the link opens it in the viewer, and "N lines
  don't fit the format" in pink with the first reasons as a tooltip). Areas collapse (remembered). Inside an area: `[doing: X]`
  tasks first, highlighted, with "▶ X" opening that session (matched by the name shown, its address or Claude Code's title; greyed
  when no running session has the name), then the rest in file order, `[parked]` greyed at the bottom; `[waits: user]` = amber
  "waits on you", other waits blue. A click shows the details (links clickable).
- Live: agent-ide's converted TODO.md showed 4 areas, 8 tasks, 0 misfits; a temporary `[doing: envtest]` showed on top and its link
  opened the session. cobblemon-adventure-world's TODO.md (not converted yet, another agent's job) showed "785 lines don't fit".
- Agent rule 8: keep the repo's TODO.md in this format; `[doing: <your name>]` while working on a task; delete it when done.

## "Frequently used" in the new-session form (checked live 2026-12-02, read-only on his files)

- The "+" form lists the folders he worked in on the most days of the last 30, instead of recent sessions to resume (resuming stays
  under Status → Show ended sessions). Ranked by days used (the lead's call: his sessions live long, so counting sessions undercounts),
  newest use as tiebreak; top 10; row "used N days this month · last used X ago", Start. `src/main/frequentFolders.ts`, IPC
  `folders:frequent`, asked again at most once a minute.
- A folder's day counts on: a transcript's start (first `"timestamp"` in its head) and its mtime (`~/.claude/projects/*/*.jsonl`,
  top level only, mtime in the window; folder from a line's `"cwd"`, head 64 KB else tail 64 KB, cached per file); a
  UserPromptSubmit / SessionStart in `~/.claude/fleet/events.jsonl` (hooks, since 2026-12-02; test events left out); a typed prompt in
  Claude Code's own `~/.claude/history.jsonl` (`{display, timestamp, project, sessionId}`; 14k lines, 4 MB, read incrementally). A
  hook's cwd follows the session's `cd` (it gave rows like "Blender/kit"), so event folders are rolled up to the nearest transcript
  folder above them and skipped when there is none.
- Left out: print-mode / SDK sessions (`"entrypoint":"sdk-cli"`: 95 runs of an experiment in a scratch folder), non-Windows
  paths (`/home/agent` cloud sessions), the home folder, `<repo>/scratch`, the postman folder.
- His list today: majoras slm 17 days, cobblemon-adventure-world 3 (a young repo), agent-mall 3, test-game 2, agent-ide 1, harbor-chat 1.

## Replies from the question pane say which question they answer (checked live 2026-12-02)

- A free-text Send for a ticket (also an option button's text, which goes in as text) is prefixed on its first line:
  `[Re your question "<title>" (<ticket id>)] <his text>` (the id only for `ask` tickets; derived ones have none; quotes in the
  title become '; long titles are cut at 120). Permission prompts are untouched: their menu keys still go in raw. Images' path lines
  follow as before. Agent rule 1 now says such a message is his reply to that ticket: act on it and `close` it by id when it settles
  the question. Live: a test session asked "Fruit to buy" with `ask`; "pear please" sent from the pane arrived as
  `[Re your question "Fruit to buy" (t-mx6s8qnj-5165)] pear please`, and the session closed exactly that ticket (closed_by agent).

## Reports tab: status reports (his idea, checked live 2026-12-03)

- Top tab between Queue and Resources. "Ask for updates" (every running session, or one of his tags) makes a round
  `~/.claude/fleet/reports/<r-id>/round.json` (`{id, created, tag, asked: [{session_id, name, address, delivery: sending|sent|failed,
  detail}], skipped: [{session_id, name, why}], deadline, compile: {state: waiting|compiling|done|failed, at, detail}}`, written by the
  app only) and the postman sends each asked session `[Status report <r-id>] ...` (3 postman runs at a time).
- Only sessions hosted in the app are asked (others have no fleet tools; listed as "Not asked"). His choices: **1a** the request
  arrives as a SendMessage, so a busy session gets it when its turn ends (nothing is interrupted); **2b** free Markdown replies that one
  agent compiles. He also asked for links to images and artifacts: the `report` tool takes `links: [{label, target}]`.
- A session answers with the fleet tool `report(round?, text, links?)` → `reports/<r-id>/<session id>.json`; again replaces it.
  Without `round` it answers the newest round that asked it.
- Compiling: when every *delivered* request has a reply, or 15 min after the start (checked on snapshots and every 30 s), or on
  "Compile now", one `claude -p --model haiku --tools ""` (postman folder, no session saved) writes `report.md`. A round left
  "compiling" by a quit app goes back to waiting on the next start.
- Gotcha: Haiku drops backslashes from Windows paths (`C:\Users\...\rails.png` came back as `C:UsersmePicturesails.png`), so
  link targets go to it with forward slashes, and targets with spaces get `<...>` afterwards (`tidyReport`).
- The tab renders the report and each reply with the markdown viewer's renderer (`renderMarkdown`, `fixImages`,
  `markdownLinkClick` from `mdViewer.ts`): web links to his browser, .md files to the viewer, other files to their program; image
  links in a reply show as thumbnails. Live check (dev app, one test session): asked → reply 1 min later → compiled page and the card.

## /clear changes the session id inside a running tab (2026-12-04)

/clear ends the session (SessionEnd, reason `clear`) and starts a new one with a new id and transcript (SessionStart, source
`clear`) in the same claude process. The pty host and the fleet MCP server (`--session <id>`) keep the first id, so the
app showed the ended session as the running tab and the new one as a read-only row, and fleet tools acted as the old
session. `src/core/clears.ts` links them from the hook events (same claude_pid + start time, within 15 s); the watcher puts
the links in `Snapshot.successors` and `<fleet>/successors.json`; PtyHost.list(), the renderer's tabs and the MCP server
follow them. The host protocol is unchanged: the host still knows only the first id.

## Teammates that approved shutdown (2026-12-04)

A teammate that approves its lead's shutdown request exits right after; its transcript ends on that tool result
(`toolUseResult.request_id` = `shutdown-...`) and its .meta.json never gets `finished`. Counted as done (src/core/subagents.ts).

## Builder limit (2026-12-06)

His ask: a limit on how many agents build at once (Minecraft builds in Blender, placing buildings in the world), changeable at any
time, with a fair line and priority; to keep reviews from flooding him and token use down. `src/fleet/builders.ts`, tools
`build_request`, `build_done`, `build_cancel`, `builders`; agent rule 10; the Builders card on the Resources tab.

- `builders/state.json`: `{limit, review_limit: n|null, session_limit: n|null, seq, pri_seq, last_grant: {session: seq}, jobs: [{id: b-..., session_id, what,
  state: queued|running|review, priority, reason?, pri_order?, queued, started?, finished?, page?, ticket_id?}]}`. Changed only under the
  `builders` mutex (`locks/.builders.mutex`). Starts at limit 4, review backlog 8 (his numbers).
- Lowering the limit stops nothing: no job starts while `running >= limit`.
- `build_done` needs an HTML review page that exists (or a URL), unless `no_review`. It makes a `review` ticket for the asking session
  and the job stays as `review` until that ticket is closed (by the agent's `close`, or his Close); then it is dropped. While
  `review` jobs >= `review_limit`, no job starts. `review_limit: null` = off (his overnight runs).
- The line (`pickNext`): priority jobs in the order they got priority; then sessions with no build running before sessions with one;
  among equals the session whose latest start is the oldest; a session's own jobs in queue order. His example (A queues four, B one
  later) gives A B A A A. He ruled out "fewest running goes first" (B adding jobs one at a time must not starve A).
- Nothing pushes: the state is brought up to date (`settle`) on every change, by each `fleet await-build <job>` poll (2 s) and by the
  app every 5 s. So waiting jobs start with or without the app.
- A session that ends has its jobs taken off (`releaseBuilds`, with the locks). After /clear the job keeps the old session id for its
  turn in the line; `build_done` / `build_cancel` go by job id alone, so they still work.
- Enforcement is by rule 10 only (a hook cannot tell a builder from another worker). The card shows running jobs with "Free".
- Not checked: the Builders card has not been looked at in the running app (typecheck and tests only).
- Per-session cap (his ask, 2026-12-08: "6 builders but limit each session to a max of 4"): `session_limit: n|null` (null = off, the
  default). A queued job whose session already runs `session_limit` builds is skipped by `pickNext` (priority ones too) and the slot goes
  to the next job that may start. `lineOrder` shows such jobs last (its simulation never frees a slot, so it lets them through only
  when nobody else can go); the card marks them "session at its cap". Set by the card's "Per session" stepper, the `builders` tool's
  `per_session`, or `fleet builders --per-session n|off`.


## Sprint tab (2026-12-07)

- Reads `fleetDir/sprint.md` through the watcher's `opts.fleetDir`, which is always `~/.claude/fleet`: `AGENT_IDE_FLEET_DIR` (used by
  `store.fleetDir()`) does not move it. To look at a sample in the dev app, copy one to `~/.claude/fleet/sprint.md` briefly and remove it.
- Polled with `fs.watchFile` (1.5 s) like TODO.md, so the file may be created after the app starts.
- Item order inside a goal copies the Dauit page: done and skipped first, then doing, waits, to do; file order within each.
- The phone-page push (docs/SPRINT-FORMAT.md, "Phone page"): `claude -p` lists the claude.ai connectors but not the
  mcp__claude-artifacts__ tools (checked 2026-12-07), so tools/sprint-push.ts drives an interactive Haiku in a pty. A new folder shows
  the trust question with the cursor on "No, exit": the script presses Down, then Enter. publish_files only attaches files inside the
  session's working folder, so the snapshot is written into that folder (the postman's). A publish of identical content returns
  `unchanged: true` and the old version. One push took 15-17 s.

- **macOS: `flashFrame(true)` bounces the dock icon.** Electron maps it to `requestUserAttention`. He wanted Slack's
  behaviour instead (2026-12-08), so on darwin `setAttention` in `src/main/main.ts` sets a `•` dock badge and clears it on focus.

- **macOS: a dead host's socket file blocks every new host.** A Windows named pipe goes away with its process; a Unix socket
  file does not. The idle host exited on 2026-12-08 and left `$TMPDIR/agent-ide-host-<user>.sock`; each new host then got
  `EADDRINUSE`, logged "another host is running" and quit, and the app hung on a blank window ("the session host did not
  start"). Now the host unlinks its socket when it quits, and on `EADDRINUSE` it probes the file: no answer means stale, so it
  unlinks it and listens again.

- **macOS: maximize after a drag to another display filled the first display.** With the native title bar, macOS moves the
  window itself and Electron 45 (45.3.2 and 45.6 both) never sees the new frame: `getBounds()` stayed on the laptop screen
  while the cursor was at x=2380 on the second display, so the zoom (double-click or drag to the top) filled the laptop
  screen. Slack, Firefox and IntelliJ were fine. With `titleBarStyle: 'hidden'` Electron does the drag itself and the frame
  follows (checked with test windows, 2026-12-09). So on darwin the window hides its title bar and `main.ts` injects CSS
  making `.top` the drag strip (buttons no-drag, 86 px left for the traffic lights).
- Dev runs (`--dev-control`) used a Windows pipe name on every platform; on macOS it became a relative file name that the
  host and the app resolved in different folders, so "the session host did not start". Now `$TMPDIR/agent-ide-host-dev.sock`.
- **macOS: every old session counted as running.** Both pid sources were PowerShell-only: the hook records no `claude_pid`
  and `PidChecker` listed no claude processes, so sessions without a SessionEnd stayed `liveness: 'unknown'` (= running)
  and "Show ended sessions" had nothing to hide ("13 running" with 2 claude processes). `PidChecker` now uses
  `ps -axww -o pid=,lstart=,args=` (LC_ALL=C) off Windows. The hook still records no pid on macOS (global file; not changed).
- **macOS paths (2026-12-09).** Terminal links missed `/Users/...` (no POSIX pattern in `src/core/links.ts`, and
  `path:resolve` rejected root-relative paths on every platform; now only on Windows). The Markdown viewer's `joinPath`
  dropped the leading `/` and joined with `\`, and `file:///` links lost the `/`; both now keep a POSIX root. The fonts
  fall back to Menlo (none of JetBrains Mono / Cascadia / Consolas is on the Mac). Agent-facing text no longer says `C:/`.
  Not changed: the Mark stutter button's `E:/cpu-log` (a debug tool he plans to remove).

## Session API (BETA, 2026-12-09)

His ask, after comparing the app with herdr (whose agents drive it through a socket API): let a session start, prompt, read and wait
on other sessions as app tabs, as an alternative to subagents. His terms: "its beta and agents can propose using it but shouldn't use
it as the default until we've done a couple trial runs" (agent rule 12).
- Tools (fleet MCP, `src/fleet/mcp.ts` callSessionTool): `session_spawn(name, cwd, prompt, model?)`, `session_prompt(session, text)`,
  `session_read(session, messages?)`, `session_end(session)`. Waiting is a background command like `lock`'s:
  `fleet await-session <id8> --since <ms> --session <waiter>` (exit 0 done, 4 waits on the user, 5 stalled, 6 ended, 2 never showed,
  3 timeout); it sets a wait_for line meanwhile so the Resources tab shows who waits on whom.
- Only the app holds the session host, so spawn / prompt / end go as request files: `~/.claude/fleet/requests/<id>.json`, answered
  in `<id>.result.json` by the main process's 1 s loop (`src/main/sessionApi.ts`). The tool waits 30 s for the answer, then deletes
  its request so it is never carried out late; the app drops requests older than 60 s. Read and wait need no app action (transcript
  and roster).
- The first prompt is claude's prompt argument (tested 2026-12-09 through node-pty on Windows: newlines, quotes, `&`, `%` and a
  leading-dash line arrive exactly). Every typed prompt starts with `[Session API: from session "<name>" (<id8>), not from the user]`
  (that header also keeps a brief from starting with a dash).
- Safety in the beta: prompt and end work only on the caller's own children (`~/.claude/fleet/spawned.json`); prompt is refused while
  the child is working or waits on the user (a permission prompt is never answered by another session); at most 3 live children per
  session and 6 across the fleet; spawned sessions are tagged "spawned" and named.
- The renderer needs no change: it attaches every new host tab it is told about (onHostTabs).

## Playtest relay: /fb notes to the session tagged mc_listener (2026-12-09)

His words: "Is there a way to hook fb up so it messages an agent directly and I can somehow register which agent I want that to be?",
then "Build it lets make it a special tag. mc_listener". `src/main/fbRelay.ts`, ticked every 5 s from main.ts (not in --dev-control
runs: they share his fleet folder and would send his notes twice).
- Polls nothing unless a running session with an address carries the tag (case ignored). Then GET /status (world name) and
  GET /notes?since=<last>&unseen=1 on the dauit-playtest mod (127.0.0.1:25599; ECONNREFUSED = game closed, nothing happens).
- Mark per world in `<fleet>/fb_relay.json` `{worlds: {<world>: {last}}}`. First sight of a world: last = its newest id (old notes
  are not flooded in). Notes another session already marked seen are skipped.
- A note waits for `shot_exists` up to 15 s, in order (a later note never overtakes one still waiting).
- Sends all ready notes in one postman message (SendMessage, so busy sessions queue it), then POST /notes/<id>/seen for each.
  Failure (not reachable): nothing marked, retry after 60 s. `PostResult.sent` (new): the postman made the SendMessage even if
  the text came out changed; the relay counts that as delivered so it never sends a second copy.
- Several tagged sessions: the most recently active (snapshot lastActivity) gets it; the message names the count.
- Paths stay forward-slashed (the mod writes them that way; Haiku drops backslashes).
- Tests: `test/fbRelay.test.ts` (fake mod, fake postman, and modApi against a local http server).


## Fleet `tag` tool: sessions tag themselves (2026-12-11)

Asked by the manager session so an agent can take `mc_listener` without hand-writing `<fleet>/tags/<id>.json`. `src/fleet/mcp.ts` tool
`tag {add?: string[], remove?: string[]}` acts on the calling session only (id from `--session`, as `rename`); other tags are kept,
removal and duplicates ignore case, `cleanTags` limits apply (32 chars, 12 tags); no params returns the current tags. It uses
`listTags`/`setTags` in store.ts. No watcher change needed: fleetWatcher already watches `tags/*.json` recursively, so the app
picks the change up on its own. Live only for sessions whose MCP server starts after the app's `out/` is rebuilt (`npm run build`);
running sessions keep the old tool list until restarted. Test: `test/fleet.test.ts` "tag tool".

## Only the app's own sessions (2026-12-17)

His ruling: manage only the agents started in the app, but keep reconnecting to them when the app restarts.
- **What counts as ours:** a session with an MCP config file in `<userData>/mcp/<id>.json` (written before every claude the app starts or
  resumes), or in a live tab, or started by a /clear in one of those. The watcher (`isAppSession`, `isOurs`) does not even read other
  transcripts, so sessions in IntelliJ cost nothing. The postman's transcripts are still read (Messages tab).
- **What is listed:** sessions in a live tab (`hosted`). One of ours that he resumed in another terminal is left out. Ended ones of ours
  stay in the snapshot as `ended` (never shown in Status): their locks are released and messages sent to them are flagged.
- Gone: read-only rows and view, "Resume here", "Show ended sessions", "Open it here", `src/core/liveness.ts`, `isRunning`.
- A tab whose claude exited stays in the strip, marked Exited, until he closes it.
- **Reconnect:** a restart attaches to the running session host as before. /clear links of earlier runs are now loaded from
  `successors.json` at start, so a tab cleared long ago is matched to its session at once.
- **Resume offer after a host loss** (crash, reboot): the tabs stay in `open-tabs.json` until he presses Resume or No thanks; before, quitting
  without answering lost them, and "Show ended sessions" was the way back.
- Test runs no longer write his roster (`who`): they list only their own sessions. Gotcha: with `AGENT_IDE_FLEET_DIR` set, the hook
  writes its events there but the watcher reads `~/.claude/fleet`, so a resumed test session shows "Ended".
- Checked in a dev copy: app restart (session back with its state), host killed (offer shown), quit unanswered and started again
  (offer still there), Resume (same id back in a tab).
