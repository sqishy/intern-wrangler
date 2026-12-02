# Agent IDE

Desktop app for running many Claude Code sessions at once. Design: `docs/DESIGN.md`; notes: `docs/NOTES.md`.

```
npm install
npm start          # build and open the app
npm test           # unit tests (status logic, tail reader, watcher, hook script)
npm run typecheck
```

Options after `npm run build && npx electron .`: `--renderer=dom` (no WebGL), `--stalled-min=10`, `--cpu-log=scratch/cpu.csv`,
`--no-hooks`, `--dev-control=<port>` (localhost test port, see `src/main/devControl.ts`).
