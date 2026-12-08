# Active Phase: Current Task Summary and Board Order Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show the running task's phase (done, remaining, percentage) in a strip and drawer at the foot of the Current Task card, give done tasks their real titles, and keep the remembered active phase at the top of the Board tab.

**Architecture:** Titles ride on the sub-issues response the tick already fetches and land in `PhaseProgress.tasks`. A pure `nextActivePhase` decides the remembered phase; the daemon stores it in `state.json`, carries it over a restart, and `/api/status` serves it. The page (`src/web.html`) renders the strip/drawer and reorders Board groups from data it already has.

**Tech Stack:** TypeScript (ESM, `.ts` imports), zod, vitest, Biome; vanilla JS + CSS in `src/web.html`.

**Spec:** `docs/superpowers/specs/2026-12-07-now-card-phase-summary-design.md`. Mockup (option A): `~/claude-out/foreman-phase-mockups/index.html`.

## Global Constraints

- No extra GitHub reads per tick; titles come from the existing `repos/<repo>/issues/<epic>/sub_issues` call (one `gh api` call per epic).
- Phase counts and percentage use `PhaseProgress.tasksDone` / `tasksTotal`, the same numbers as the Board tab: `round(tasksDone / tasksTotal * 100)`.
- New `state.json` field defaults to `null` so older files parse; `PhaseTask` keeps its shape.
- Every optional parameter defaults to today's behaviour; existing tests keep passing.
- Every string from GitHub goes through `esc()` in the page.
- New page CSS classes are prefixed `ph-` so they do not collide with `.r`, `.x`, `.tl`-style names already in `web.html`.
- Drawer is closed by default; its open state lives in `localStorage` under key `foreman.phaseDrawer` (`"1"` = open).
- Strip copy exactly: `<pct>% · <done> of <total> done · <left> left`, toggle `Show tasks ▾` / `Hide tasks ▴`, columns `Remaining` and `Done`, running-row tag `running now`, blocked tag `waits on #<n>[, #<m>]`, Board group tag `Active`.
- `pnpm lint && pnpm typecheck && pnpm test` green before each commit. Commit messages `type(scope): summary`.

## Review Focus

1. Running issue whose board status lags (still `Ready`): it shows `running now`, counts once in the amber segment, never twice. (Task 4 test.)
2. The poll re-renders the card every few seconds: an open drawer stays open. (Task 4 test.)
3. `state.json` written before this change (no `activePhase`) parses, and a restart keeps a stored `activePhase`. (Task 2 tests.)
4. Board search or filter hides every row of the active group: the group is hidden like any other, no error, other groups keep order. (Task 3 test.)
5. Closed task linked only through `Parent epic:` (no sub-issue title): falls back to `#<n>`. (Task 1 test.)

---

### Task 1: Real titles for closed phase tasks

**Files:**
- Modify: `src/github.ts:469-474` (`subIssues`)
- Modify: `src/types.ts:66-75` (`Epic`)
- Modify: `src/loop.ts:266`, `src/loop.ts:928-932` (callers)
- Modify: `src/phase-progress.ts` (`taskRow`, `phaseProgress`)
- Modify: `src/state-file.ts:179-182` (comment on `PhaseTaskSchema` only)
- Test: `src/github.test.ts:61-62, 365-368`, `src/phase-progress.test.ts`, `src/loop.test.ts` (doubles at 60, 1981, 1996, 2009, 2025)

**Interfaces:**
- Produces: `GitHub.subIssues(epic: number): Promise<Array<{ number: number; title: string }>>`; `Epic.taskTitles?: Record<number, string>` (optional, so the 17 existing `Epic` literals stay valid); closed `PhaseTask.title` = sub-issue title, else `#<n>`.

- [ ] **Step 1: Write the failing tests**

`src/github.test.ts`: change the fake's `/sub_issues` stdout to `'[{"number":125,"title":"Add login"},{"number":126,"title":"Add logout"}]'` and the test to
```ts
expect(await gh.subIssues(124)).toEqual([
  { number: 125, title: "Add login" },
  { number: 126, title: "Add logout" },
]);
```
`src/phase-progress.test.ts`, new `it("gives closed tasks their sub-issue title, else #<n>")`: epic with `taskNumbers: [10, 11]`, `taskTitles: { 10: "Export schema" }`, neither 10 nor 11 in `s.issues`; assert
```ts
expect(p.tasks).toEqual([
  expect.objectContaining({ issue: 10, title: "Export schema", closed: true }),
  expect.objectContaining({ issue: 11, title: "#11", closed: true }),
]);
```

- [ ] **Step 2: Run them, confirm they fail**

Run: `pnpm test -- src/github.test.ts src/phase-progress.test.ts`
Expected: FAIL (subIssues returns numbers; title is `#10`).

- [ ] **Step 3: Implement**

`subIssues` parses `Array<{ number: number; title: string }>` and returns `{ number, title }` per item. `loop.ts:266` builds `taskNumbers` and `taskTitles` from one `subIssues` result. `loop.ts:931` maps to numbers. `taskRow(n, issues, titles?: Record<number, string>)` uses `titles?.[n] ?? \`#${n}\`` for a closed task; `phaseProgress` passes `e.taskTitles`. Update the `PhaseTaskSchema` comment: a closed task keeps its sub-issue title when known. Update `loop.test.ts` doubles returning numbers (`[190]` → `[{ number: 190, title: "t" }]`, etc.).

- [ ] **Step 4: Run all checks**

Run: `pnpm lint && pnpm typecheck && pnpm test`
Expected: all green.

- [ ] **Step 5: Commit**

```bash
git add src/github.ts src/github.test.ts src/types.ts src/loop.ts src/loop.test.ts src/phase-progress.ts src/phase-progress.test.ts src/state-file.ts
git commit -m "feat(board): keep sub-issue titles for closed phase tasks"
```

### Task 2: Remembered active phase in state.json

**Files:**
- Create: `src/active-phase.ts`, `src/active-phase.test.ts`
- Modify: `src/state-file.ts` (`ActivePhaseSchema`, `ForemanStateSchema`, `initialState`)
- Modify: `src/cli/daemon.ts:150-170` (carry-over)
- Modify: `src/loop.ts:1357` (board patch) and `src/loop.ts:~545-554` (session start, `setCurrent({})`)
- Modify: `src/status.ts` (`StatusReport.activePhase`, `describeStatus`)
- Test: `src/state-file.test.ts`, `src/status.test.ts`

**Interfaces:**
- Consumes: `Board` (`issues[].issue`, `issues[].group`, `groups[].key/kind/epic`).
- Produces:
  - `ActivePhaseSchema = z.object({ epic: z.number().int(), issue: z.number().int(), at: z.string() })`; `type ActivePhase`.
  - `ForemanState.activePhase: ActivePhase | null` (`.nullable().default(null)`); `initialState({ ..., activePhase?: ActivePhase | null })`.
  - `nextActivePhase(prev: ActivePhase | null, board: Board | null, current: { issue: number; startedAt: string } | null): ActivePhase | null` in `src/active-phase.ts`.
  - `StatusReport.activePhase: ActivePhase | null`, served as `r.activePhase` by `/api/status`.

- [ ] **Step 1: Write the failing tests** (`src/active-phase.test.ts`, minimal `Board` builder in the test file)

- `it("sets the running issue's epic")`: prev null, board has issue 152 in group `epic:140` (kind `epic`, epic 140), current `{ issue: 152, startedAt: "T1" }` → `{ epic: 140, issue: 152, at: "T1" }`.
- `it("replaces an earlier phase when a task of another phase runs")`: prev `{ epic: 120, issue: 121, at: "T0" }`, both groups open, current 152 → epic 140.
- `it("keeps the remembered phase with no session")`: prev epic 140, current null, group `epic:140` present → prev unchanged.
- `it("keeps the remembered phase when the running issue has no epic")`: current issue in group `none` → prev.
- `it("clears it when the epic is no longer an open epic group")`: prev epic 140, groups lack `epic:140` → null.
- `it("returns prev when there is no board")`: board null → prev.
- `it("sets the epic itself when a planner or phase-closer session runs on it")`: current `{ issue: 140, ... }` where 140 is the epic of group `epic:140` (epic sessions run on the epic number) → `{ epic: 140, issue: 140, at }`.

`src/state-file.test.ts`: a state object without `activePhase` parses with `activePhase === null`; `initialState({ ..., activePhase: { epic: 1, issue: 2, at: "x" } })` keeps it.
`src/status.test.ts`: `describeStatus` with stored `activePhase` returns it as `report.activePhase`; without, `null`.

- [ ] **Step 2: Run them, confirm they fail**

Run: `pnpm test -- src/active-phase.test.ts src/state-file.test.ts src/status.test.ts`
Expected: FAIL (module/field missing).

- [ ] **Step 3: Implement**

`nextActivePhase`: return `prev` when `board` is null. With `current`, first check whether `current.issue` is itself the epic of a `kind === "epic"` group (planner and phase-closer sessions run on the epic); otherwise find its `group` in `board.issues`; when that key is a group of kind `epic`, the candidate is `{ epic, issue: current.issue, at: current.startedAt }`, else `prev`. Then return null when the candidate's epic has no `kind === "epic"` group in `board.groups`.
Wire-up: `loop.ts:1357` patches `activePhase: nextActivePhase(ctx.state.get().activePhase, board, ctx.state.get().current)` alongside `board` (only when `ctx.state` is set). At session start, after `setCurrent({})`, patch `activePhase: nextActivePhase(state.activePhase, state.board, current)`. `daemon.ts` passes `activePhase: previous?.activePhase ?? null`. `describeStatus` returns `activePhase: s?.activePhase ?? null`.

- [ ] **Step 4: Run all checks**

Run: `pnpm lint && pnpm typecheck && pnpm test`
Expected: all green.

- [ ] **Step 5: Commit**

```bash
git add src/active-phase.ts src/active-phase.test.ts src/state-file.ts src/state-file.test.ts src/cli/daemon.ts src/loop.ts src/status.ts src/status.test.ts
git commit -m "feat(state): remember the active phase across sessions and restarts"
```

### Task 3: Active phase first on the Board tab

**Files:**
- Modify: `src/web.html` (`renderBoard`, ~line 720-757; `.eph` styles ~206-213)
- Test: `src/web.test.ts` (`describe("web.html")`)

**Interfaces:**
- Consumes: `r.activePhase` (Task 2), `r.board.groups`.

- [ ] **Step 1: Write the failing test**

`it("lists the remembered active phase first on the Board, tagged Active")`:
```ts
expect(html).toContain("r.activePhase");
expect(html).toContain('<span class="tag acc">Active</span>');
```

- [ ] **Step 2: Run it, confirm it fails**

Run: `pnpm test -- src/web.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

In `renderBoard`, build the iteration order as `groups` with the group whose `key === \`epic:${r.activePhase.epic}\`` moved to index 0 (stable for the rest; unchanged when `r.activePhase` is null or no group matches). Its header's `.right` gets `<span class="tag acc">Active</span>` before the state tag. Filtering/search runs exactly as today on the reordered list.

- [ ] **Step 4: Run all checks**

Run: `pnpm lint && pnpm typecheck && pnpm test`
Expected: all green.

- [ ] **Step 5: Commit**

```bash
git add src/web.html src/web.test.ts
git commit -m "feat(web): list the active phase first on the Board"
```

### Task 4: Phase strip and drawer on the Current Task card

**Files:**
- Modify: `src/web.html` (CSS after the `/* Now */` block ~line 103-123; `renderNow` ~line 466-497)
- Test: `src/web.test.ts`

**Interfaces:**
- Consumes: `r.current.issue`, `r.board.phases[]` (`epic`, `phase`, `title`, `tasksDone`, `tasksTotal`, `tasks[]` with `issue/title/status/closed`), `r.board.issues[]` (`pr`, `openDependsOn`) — titles from Task 1.

- [ ] **Step 1: Write the failing test**

`it("shows the running task's phase at the foot of the Now card, with a remembered drawer")`:
```ts
expect(html).toContain("foreman.phaseDrawer");
expect(html).toContain("tasks.some((t) => t.issue === c.issue)");
expect(html).toContain("Show tasks ▾");
expect(html).toContain("Hide tasks ▴");
expect(html).toContain("running now");
expect(html).toContain("waits on #");
expect(html).toContain(">Remaining<");
expect(html).toContain(">Done<");
```

- [ ] **Step 2: Run it, confirm it fails**

Run: `pnpm test -- src/web.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `phaseStrip(r, c)` in `src/web.html`, appended to the card HTML in `renderNow`**

- Phase: `(r.board?.phases ?? []).find((p) => p.epic === c.issue || p.tasks.some((t) => t.issue === c.issue))`; none → empty string (no strip). For an epic session (phase-closer) no row is `running now` and amber counts only open `In Progress` tasks.
- Strip (mockup option A): `Phase <n>` label, epic link + `esc(title)`, bar, copy per Global Constraints, toggle button.
- Bar widths as fractions of `tasksTotal`: green = `tasksDone`; violet = open tasks with status `In Review`, excluding the running issue; amber = the running issue plus open `In Progress` tasks other than it. Each task counts in at most one segment.
- Drawer when `localStorage.getItem("foreman.phaseDrawer") === "1"`: `Remaining` = open tasks by issue number; running issue row highlighted with `running now` regardless of status; others show the Board's status dot (`.st` + `STATUS_CLASS`), ` · PR #n` link when `board.issues` has a `pr`, and the red `waits on #…` chip when `openDependsOn` is non-empty. `Done` = closed tasks by issue number, check mark, struck-through title.
- Toggle click flips the key and calls `renderNow(r)` (the poll re-renders from the same key).
- Two columns; one column, Remaining first, inside the existing `@container shell (max-width: 1044px)` rule.

- [ ] **Step 4: Run all checks**

Run: `pnpm lint && pnpm typecheck && pnpm test`
Expected: all green.

- [ ] **Step 5: Check it visually**

Serve `src/web.html` from a scratch Node server (in the session scratchpad, not the repo) that answers `/api/status` with a fixture: `curl -s http://127.0.0.1:8090/api/status` saved to JSON, edited to add a `current` session on a task of an approved phase, `activePhase` for that epic, and at least one closed task, one `In Review` task, and one task with `openDependsOn`. Other `/api/*` return `{}`. Screenshot with headless Chrome at 1180px and 900px width, drawer closed and open (`localStorage` set via a `?drawer=1` shim in the scratch server's injected script). Expected: matches mockup A; Board tab shows the active group first with `Active`. Serve on `0.0.0.0:8766` for the owner to check at `http://mini:8766/`.

- [ ] **Step 6: Commit**

```bash
git add src/web.html src/web.test.ts
git commit -m "feat(web): phase strip and task drawer on the Current Task card"
```
