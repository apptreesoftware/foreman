# Active phase: Current Task summary and Board order

## Intent

While a session runs, the owner wants to see how the rest of its phase stands without leaving
the Dashboard: what is done, what remains, and a percentage. Mockups were reviewed on
2026-12-07; the owner picked option A (phase strip with a drawer) and asked for done tasks to
show their titles. The owner then added: the Board tab should always show the active phase on
top, and the daemon should remember the last active phase until a new phase replaces it or that
phase is removed.

## Goals

- A one-line phase strip at the foot of the Current Task card: phase number, epic link and
  title, a segmented progress bar, `58% · 7 of 12 done · 5 left`, and a `Show tasks ▾` toggle.
- The toggle opens a drawer with two columns: **Remaining** (open tasks) and **Done** (closed
  tasks, titles struck through).
- Done tasks show their real titles, not just `#<n>`.
- The Board tab lists the active phase's group first, tagged `Active`, even between sessions.

## Non-goals

- No change to the session part of the card or the Pipeline. On the Board tab only the group
  order and the `Active` tag change.
- No new controls (no model/effort pickers, no actions) in the drawer.
- No strip on the idle card. The remembered active phase could feed one later; not now.

## Anti-goals

- No extra GitHub reads per tick. The titles come from a response foreman already fetches.
- The phase numbers must agree with the Board tab's phase card (same `PhaseProgress` data).

## Approaches considered

- **A. Strip + drawer (picked).** Least change to the card; the phase line is always visible and
  the list costs nothing until opened.
- B. One block per task. Shows the phase's shape at a glance, but crowds above ~30 tasks.
- C. Session | Phase tabs. Most room for detail, but hides session progress while viewing the
  phase.

## Design

**Which phase.** The phase whose `PhaseProgress.tasks` contains the running issue
(`r.current.issue`). If none does (an issue with no approved, open epic), the card shows no strip.

**Bar.** Width is `tasksTotal`. Segments, left to right: done (`--ok`, closed tasks), in review
(`--violet-st`, open tasks with status `In Review`), in progress (`--warn`, the running task plus
any other `In Progress` task); the rest is the empty track. Percentage is
`round(tasksDone / tasksTotal * 100)`, the same counts the Board tab shows.

**Drawer.** Remaining lists open tasks by issue number. The running task is highlighted with a
`running now` tag regardless of its board status (the board can lag the claim). Other rows show
their status dot and name (as on the Board tab), the PR when one exists (from `board.issues`),
and `waits on #N` in red when `openDependsOn` is non-empty. Done lists closed tasks by issue number
with a check mark and struck-through title. Two columns; one column, Remaining first, when the
shell is narrow (same container query family as the pipeline).

**Open state.** Remembered per browser in `localStorage`; closed by default. The poll re-renders
the card every few seconds, so the state must live outside the DOM.

**Titles for closed tasks.** `GitHub.subIssues` already receives full issue objects from
`repos/<repo>/issues/<epic>/sub_issues`. Keep each sub-issue's title alongside its number on the
`Epic` (an optional `taskTitles` map, so existing fixtures stay valid), and have `phaseProgress`
use it for closed tasks: `title` becomes the real title, falling back to `#<n>` only when no
title is known (a task linked by `Parent epic:` only, then closed). `PhaseTask` keeps its shape;
only the comment saying closed tasks carry `#<n>` changes. The Board tab's done list can stay as
numbers; it is out of scope.

**Active phase (remembered).** A new `activePhase` field in `state.json`
(`{ epic, issue, at } | null`, default null so older files still parse), carried over a daemon
restart like `model` and `theme`. A pure function decides it:

- A session is running and its issue belongs to an open epic group: that epic becomes the
  active phase (replacing any earlier one), with the issue and the time it started.
- No session, or the running issue has no epic: keep the remembered one.
- The remembered epic no longer appears as an open epic in the board's groups (signed off,
  closed, or its `epic` label removed): clear it.

It is re-evaluated when a session starts and whenever the tick writes a new board, and served to
the page in `/api/status`. The Current Task strip still keys off the running issue directly; it
does not need the remembered value.

**Board order.** The page moves the group `epic:<activePhase.epic>` to the top and adds an
`Active` tag to its header. All other groups keep today's order (phase, then epic number).
Search and filters apply as today; when they hide every row of the active group, it is hidden
like any other group. With no active phase, the order is unchanged.

**Scope: this Mac only (my call).** "Active task" means this daemon's running session, as on the
Current Task card. Claims held by other Macs do not move the active phase; each daemon remembers
its own.

## Left to the builder

- Exact markup and class names, reusing the mockup's CSS where it fits the page's tokens.
- How `subIssues` returns titles (new return shape vs. a second method on the same call), as
  long as it is one `gh api` call per epic and every existing caller keeps working.
- Tests: `phaseProgress` closed-task titles; the `subIssues` argv/parse test in
  `src/github.test.ts`; the active-phase function (set, replace, keep, clear); state.json
  carry-over on restart.

Mockup: `~/claude-out/foreman-phase-mockups/index.html` (served at `http://mini:8766/` during
review).
