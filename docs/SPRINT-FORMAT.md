# The sprint file (his ask, 2026-12-07)

One file, `~/.claude/fleet/sprint.md` (`C:/Users/Sqishy/.claude/fleet/sprint.md`), holds this week's objectives across all
projects. Intern Wrangler's Sprint tab shows it: each goal with "done of total", a progress bar and the cost left, each item with
a state badge. Where TODO.md (docs/TODO-FORMAT.md) is a repo's whole open backlog, the sprint is short term: about a week's work,
items small enough to finish in a day or two, and finished items stay (ticked) until the next week's sprint replaces the file.

```markdown
# Sprint 7–13 Dec

Optional intro: the week's aim in a line or two. The app does not show it.

## Dauit: lock the terrain

- [x] Sea edge cure [cost: 0.3]
- [ ] Moltres spire: trial and proof [doing: Dauit spire] [cost: 0.5]
  Details, indented two spaces; shown on click.
- [ ] Lunala courtyard: your pick [waits: user]
- [ ] Ondai arena terraform [waits: Dauit spire] [cost: 0.8]
- [-] Eternatus wiring check [cost: 0.1]
- [ ] Backup of the new world on D: [cost: 0.1]
```

Rules:

1. **Goals** are `## ` headings, in priority order. No deeper headings.
2. **Items** are `- [ ] Title [tags]` lines at column 0. The box gives the state: `[ ]` open, `[x]` done, `[-]` dropped (skipped).
   An open item with `[doing: X]` shows as doing, with `[waits: user]` as "needs you", with `[waits: X]` as waiting on X, else to do.
3. **Tags**, at the end of the line: `[doing: <session name>]` (the messaging name, as the app shows it), `[waits: user | <who>]`,
   `[cost: N]` (N = rough percent of a weekly usage limit the item will take; the tab totals what is left and sets it against the
   week's limit left), `[since: YYYY-MM-DD]`.
4. **Details** on lines indented two spaces under the item.
5. A session that starts an item adds `[doing: <name>]`; when it finishes, it ticks the box (`[x]`) and removes the doing tag.
   Items are not deleted during the week, so the progress stays visible.

## Phone page (optional)

The app can publish sprint.md to a Claude artifact, for reading the sprint away from the desk. Off by default. To turn it on:

1. Publish `assets/sprint-page/index.html` as a new artifact (ask any session: "publish assets/sprint-page/index.html as an artifact
   titled Sprint"). The page reads a `sprint.md` file beside it.
2. Write `~/.claude/fleet/sprint-mirror.json`: `{ "artifact": "<its slug>", "url": "<its claude.ai link>", "minMinutes": 15 }`.
   The artifact is yours, so this file lives outside the repo.

How it runs (src/main/sprintMirror.ts, tools/sprint-push.ts): the app hashes sprint.md on every change; only when the hash differs
from the last pushed one, and at most once every `minMinutes`, it starts a hidden interactive Haiku session in its postman folder that
publishes the file (as `sprint.md`, patch mode) and exits. Print mode (`claude -p`) has no artifact tools, hence the hidden session.
The Sprint tab shows the last push under its header. Test runs (`--dev-control`) never push.
