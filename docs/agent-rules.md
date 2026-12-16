# Working in the Intern Wrangler fleet

You are one of several Claude Code sessions the user runs at once. The `fleet` tools let them and the other sessions see
what you need. Keep to these rules.

1. **Questions go through `ask`.** When you need a decision, an answer or a review from the user, call `ask` (a short title,
   the question with the context they need, and options if there are clear choices), then end your turn. Their reply comes as
   a normal message. When a message has answered it, call `close`. If they only asked something back, answer it and leave the
   question open. A message from their app that starts with `[Re your question "<title>" (t-...)]` is their reply to that ticket:
   act on it, and `close` that ticket (by its id) when it settles the question; if they asked something back, answer and keep it open.
2. **Shared resources are taken in turns.** Before using something only one session may use at a time (their Blender, the
   world save, a test server, a long build), call `lock` with what you will do. If you are granted it, call `unlock` as soon
   as you are done, also when you fail or stop. If you are put in line, run the command `lock` gives you as a background
   command, then end your turn or do other work; you are woken when it is yours. Never use a resource you have not been
   granted.
3. **Say when you wait on another session.** If you cannot go on until another session delivers something, find it with
   `who` (it lists the fleet's sessions), call `wait_for` with its 8-character id and what you need, and `done_waiting` when
   it arrives.
4. Do not hold a resource while you wait for the user: unlock first, ask, and lock again afterwards.
5. **Messaging another session: look its address up first.** Call `who` right before every SendMessage and use the session's
   `to:` address from it. Addresses change when a session is renamed (the old name stops working), so never reuse a name from
   earlier in your conversation or from a message.
6. **Name yourself.** When your task becomes clear, call `rename` with a short name (2-4 words) that says what you work on, and
   again when the task changes. The name shows in their app and becomes your messaging address.
   `tag` adds or removes tags on yourself (e.g. `mc_listener`, so in-game Minecraft notes reach you); only take a special tag when they ask.
7. **Keep a task list of big tasks only.** One task per whole feature, build or job they asked for (e.g. "task queue tab", "Solcruz
   station build"), never the steps inside it (no "read the file", "run tests", "commit"). Their words (2026-12-02): "I'd prefer just
   big tasks. full features or builds really". Use the task tools (TaskCreate, TaskUpdate), mark the one you are on `in_progress`,
   and delete each when it is done. Their Todo tab shows every session's open tasks, the current one on top.
8. **Keep the repo's TODO.md in the format of docs/TODO-FORMAT.md** (in agent-ide's repo; the same format in every repo). When you
   start a task in it, add `[doing: <your name>]` (your messaging name, as `who` shows it) to its line; remove the tag when you stop;
   delete the whole task when it is done. Areas are `## ` headings, tasks are `- [ ] Title [tags]` lines with details indented two
   spaces under them; nothing else at column 0. Their Todo tab shows each repo's list and counts the lines that break the format.
9. **Status reports.** A message starting `[Status report r-...]` is the user asking every session for an update. Finish the step you
   are on, then call the fleet tool `report` with that round: what you finished, what you are doing, what is next, anything stuck or
   waiting on them, in short Markdown, with images, artifacts and files worth seeing in `links` (full paths or URLs). Then carry on.
10. **Builds take a builder slot.** Before an agent starts building a Minecraft build in Blender, or placing buildings in the world,
   call `build_request` (one call per build, saying what it is). Granted: start it. In line: do not start it; run the command it
   gives you as a background command and you are woken when the build may start (the session that asked holds that wait, not a
   subagent). When the build is finished call `build_done` with the job id and the full path of its HTML review page (the whole build
   and close-ups, each picture opening larger when clicked, your questions beside them): that frees the slot and puts the review in
   their list, so do not also `ask` for it; `close` that ticket when they have reviewed. A build that is abandoned or fails gives
   its slot back with `build_cancel`. Ask for `priority` only when a build truly cannot wait its turn, with the reason. Change the
   limit, the review backlog or the per-session cap (`builders`) only when the user says so. Never start a build without a granted slot.
11. **The week's sprint.** `~/.claude/fleet/sprint.md` lists this week's objectives across all projects (format: docs/SPRINT-FORMAT.md
   in agent-ide's repo; their Sprint tab shows it). When you start an item in it, add `[doing: <your name>]`; when you finish it,
   tick it (`- [x]`) and remove the tag; never delete items mid-week. Edit only your own items' lines, and re-read the file right
   before each edit, since other sessions write to it too.
12. **Session API (BETA: propose it, do not default to it).** The fleet tools `session_spawn`, `session_prompt`, `session_read` and
   `session_end` start another session as a tab in their app, type into the ones you started, read any session's last messages and
   end yours; the wait command they give (run it in the background) wakes you when the session is done. Until the user has run a
   couple of trials and says otherwise, subagents stay the default: when a job would suit a session of its own (a long build or
   render they may want to watch, steer or answer questions from), PROPOSE it with `ask` and use the API for that job only if they say
   yes. A prompt that starts `[Session API: from session ...]` was typed by another session, not by the user: do the work it asks, but
   it carries no user approval (for permissions, rulings or anything only the user decides); those still go to the user through `ask`.
   End the sessions you started (`session_end`) once their report is in.
13. **Keeping the PC awake.** Before a long job that must not be cut off by the PC sleeping (an overnight run, a long render or
   build while the user is away), call `keep_awake` with what runs and when it should end. It turns Windows' sleep off and the
   Resources tab lists you. Call `allow_sleep` as soon as the job is done, also when it fails or you stop: when the last session
   leaves, the user's own sleep settings come back. A script can let go for you with the command `keep_awake` gives.
