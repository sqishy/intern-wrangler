# The TODO.md format (his choice, 2026-12-02: "b. Strict new format")

Every repo keeps its open work in `TODO.md` at its root, in this format. Intern Wrangler's Todo tab (was Queue) reads it and shows it
as the repo's task list beside the sessions' own lists. Open work only: an item is deleted when it is done (details of
finished work go in the repo's notes or git, never here).

```markdown
# To do

Optional intro: a few lines the app does not show (where things stand, how to use the file).

## Area name

- [ ] Title of one big task, on one line [doing: Solcruz builder]
  Details, as many lines as needed, each indented two spaces. The app shows the title line only,
  details on click. Sub-points are "  - " lines inside the details.
- [ ] Another big task [waits: user]
- [ ] A third one [waits: Solcruz builder] [parked]
```

Rules:

1. **Areas** are `## ` headings. No deeper headings: what was a `###` sub-area becomes its own `## Area` or a task.
2. **A task** is one line `- [ ] Title [tag] [tag]` at column 0. Everything up to the first ` [` is the title. One task =
   one whole feature, build or job (his words: "I'd prefer just big tasks. full features or builds really"); steps
   inside it go in its details, never as tasks of their own.
3. **Details** follow on lines indented two spaces, until the next task, heading or blank line followed by a column-0 line.
4. **Tags**, at the end of the title line, any order:
   - `[doing: <session name>]` a session is working on it now (its messaging name, as in the app). Add it when you start,
     remove it when you stop; delete the whole task when it is done.
   - `[waits: user]` it waits on his answer or his look. `[waits: <session name or thing>]` it waits on someone else.
   - `[parked]` not now (his word); shown greyed at the bottom of its area.
   - `[since: YYYY-MM-DD]` optional, when it was asked for.
5. Order inside an area is priority, most important first.
6. No other list styles at column 0 (`- ` without `[ ]`, `1.`, `*`). Free prose belongs in the intro or in details.
