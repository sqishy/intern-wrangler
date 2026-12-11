# Intern Wrangler

Desktop app for running many Claude Code sessions at once. Design: `docs/DESIGN.md`; notes: `docs/NOTES.md`.

## Start it

Start menu: **Intern Wrangler** (pin it if you like). The shortcut is made once with:

```
npm install
npm run install-shortcut     # writes %APPDATA%/Microsoft/Windows/Start Menu/Programs/Intern Wrangler.lnk
```

The shortcut runs this repo's Electron on this folder: no console window, no npm. `launch.js` rebuilds `out/` first when any
source is newer than the build (about 150 ms), so pulled or edited code is used on the next launch with no packaging step.
`npm start` does the same from a terminal.

## How updates work

The claude sessions do not run inside the app. They run in the **session host**, a small separate process (`src/host/host.ts`)
that the app starts when it is not running and that keeps running when the app closes, crashes or is force-killed, with
everything under the sessions (subagents, background commands). The app talks to it over a local named pipe and replays each
session's scrollback when it reconnects.

- **App changes (most changes):** close the app and start it again. Sessions keep running, turns in progress included; the window
  shows them again with their scrollback.
- **Renderer-only changes:** F5 or Ctrl+Shift+R reloads the window (Ctrl+R stays Claude Code's history search). Rebuild first
  (`npm run build`, or restart the app, which rebuilds).
- **Session host changes (rare):** the app notices that the running host is older than its own and shows "Session host update
  waiting for N sessions to go idle". It waits until no hosted session is mid-turn, at a permission prompt, running background
  tasks or running subagents, then replaces the host and resumes every session in it (`claude --resume`). It is never forced:
  there is no "Update now" (his ruling, 2026-12-09). Installed host versions live in `%LOCALAPPDATA%/agent-ide/host/v-<version>/` (a copy of the host and
  node-pty), so pulling or rebuilding the repo never touches the files of the host that is running.
- **Host crash or reboot:** the sessions ended with it; the app offers to resume the tabs that were open.

## Minecraft playtest notes to a session (tag `mc_listener`)

Tag a session `mc_listener` (right-click its row > tags; the tag box always offers it; or the session calls the fleet `tag` tool on itself, `add: ["mc_listener"]`, when you ask it to) and every note you take in Minecraft with the
dauit-playtest mod (`/fb <text>` or the N key) is sent to that session as a message headed `[Minecraft playtest note from the game]`:
the text, time, world and position, facing, what you looked at and the screenshot's full path. The note is then marked seen in the mod.

- A busy session gets it the way other messages arrive: in its inbox, taken in when its turn ends. Nothing is dropped.
- No running session with the tag (or the game closed): nothing is sent or marked; the notes stay unseen in the world's log.
  Tag a session later and only notes taken after that point are sent (the app starts after the newest note of a world the first
  time it sees it; after that it carries on from the last one it sent, per world).
- Several sessions with the tag: the most recently active one gets it, and the message says so.
- Notes go out about 5 to 30 s after you take them (the app waits up to 15 s for the screenshot, then the postman's send).
- Code: `src/main/fbRelay.ts` (state: `~/.claude/fleet/fb_relay.json`). Not run in `--dev-control` test runs.

## Develop

```
npm run build        # esbuild: out/main.js, preload, renderer, fleet MCP server + CLI, session host
npm test             # unit tests (status logic, tail reader, watcher, hooks, fleet, queue, session host)
npm run typecheck
```

Options after `npx electron .`: `--renderer=dom` (no WebGL), `--stalled-min=10`, `--cpu-log=scratch/cpu.csv`, `--no-hooks`,
`--no-fleet`, `--hidden` and `--dev-control=<port>` (test runs: hidden window, own profile and own session host; see
`src/main/devControl.ts`).
