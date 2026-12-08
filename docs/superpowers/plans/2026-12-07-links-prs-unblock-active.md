# Links, PRs beside issues, Pipeline Unblock, active phase A — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every issue/PR/branch reference on the status page links to GitHub, every issue shows its PR (open, draft or merged), blocked Pipeline cards can be unblocked, and the active phase's Board card gets the outlined treatment.

**Architecture:** A pure module `src/issue-prs.ts` builds `Board.issuePrs` each tick from the snapshot's open PRs (drafts included, via a new optional `Snapshot.draftPRs`), `merges.log`, and a remembered `state.json` map `prLookup`. The loop fills `prLookup` with one `gh pr list --state merged` call only when a shown closed issue has no known PR. The page gains `linkRefs`, `branchLink` and `prFor` helpers and uses them everywhere it names an issue.

**Tech Stack:** TypeScript ESM, zod, vitest, Biome; vanilla JS/CSS in `src/web.html`.

**Spec:** `docs/superpowers/specs/2026-12-07-links-prs-unblock-active-design.md`

## Global Constraints

- `gh` is the only GitHub client; new reads live in `src/github.ts` with a test asserting the exact argv.
- Every new `state.json` / board field has a zod default so older files parse; every new `Snapshot` field is optional.
- `Snapshot.prs` stays open non-draft PRs aimed at the target branch; draft PRs are display only.
- No new GitHub read on a tick where every shown closed issue's PR is already known or remembered.
- Links only on foreman-composed text (and blocked reasons); never inside the session feed's entries.
- Biome: 100 columns, double quotes, semicolons; `noUncheckedIndexedAccess`; `.ts` import extensions.
- `pnpm lint && pnpm typecheck && pnpm test` green at the end of every task.
- Never run `pnpm build` in `/Users/matthewsmith/Projects/foreman` (the global `foreman` links to it).

## Review Focus

- An issue closed by two merged PRs (a fix-up after a revert): the newest PR number wins.
- A PR body with no `Closes #N` but a `feat/<n>-slug` branch: still mapped to issue n.
- `listMergedPRs` failing (rate limit, network): warning logged, nothing written to `prLookup`, the tick still patches the board.
- `linkRefs` on text containing `&#39;` or other escaped entities: entities stay intact (only `#` followed by digits at a word start links).
- `r.board.issuePrs` absent (a daemon older than this change serving the page): every `prFor` call falls back to the row's own `pr` without throwing.

---

### Task 1: `Board.issuePrs` from open, draft and merged PRs

**Files:**
- Create: `src/issue-prs.ts`, `src/issue-prs.test.ts`
- Modify: `src/types.ts` (Snapshot), `src/loop.ts` (`buildSnapshot`), `src/state-file.ts` (`IssuePrSchema`, `BoardSchema`), `src/board.ts` (`BoardLogs`, `describeBoard`), `src/status.ts` (board rebuild)
- Test: `src/issue-prs.test.ts`, `src/board.test.ts`, `src/status.test.ts`, `src/loop.test.ts`

**Interfaces:**
- Produces:
  - `IssuePrSchema = z.object({ pr: z.number().int(), draft: z.boolean(), open: z.boolean() })`, `type IssuePr`
  - `BoardSchema.issuePrs: z.record(z.string(), IssuePrSchema).default({})`
  - `Snapshot.draftPRs?: PullRequest[]` — open draft PRs, any base branch.
  - `issuePrs(s: Snapshot, merges: MergeRecord[], lookup: Record<string, number | null>): Record<string, IssuePr>`
  - `BoardLogs.prLookup?: Record<string, number | null>` (absent = `{}`).

- [ ] **Step 1: Write the failing tests** in `src/issue-prs.test.ts`:
  - `"maps an open PR to the issue it closes"`: snapshot `prs: [pr(10, issue 1)]` → `{ "1": { pr: 10, draft: false, open: true } }`.
  - `"includes draft and off-target PRs"`: `draftPRs: [pr(11, issue 2)]`, `offTargetPRs: [pr(12, issue 3)]` → `"2": { pr: 11, draft: true, open: true }`, `"3": { pr: 12, draft: false, open: true }`.
  - `"falls back to merges.log, then to remembered lookups"`: merges `[{ issue: 4, pr: 20 }]`, lookup `{ "5": 21, "6": null }` → `"4": { pr: 20, draft: false, open: false }`, `"5": { pr: 21, draft: false, open: false }`, no key `"6"`.
  - `"prefers the open PR over a merged record"`: issue 1 in both → open PR wins.
  - `"takes the newest merge when an issue was merged twice"`: merges `[{issue:7,pr:30},{issue:7,pr:35}]` → `pr: 35`.
- [ ] **Step 2:** `pnpm test -- src/issue-prs.test.ts` — Expected: FAIL, cannot find module `./issue-prs.ts`.
- [ ] **Step 3:** Implement `issuePrs` in `src/issue-prs.ts`; add `IssuePrSchema` and `issuePrs` field to `BoardSchema` in `src/state-file.ts`; add `draftPRs?` to `Snapshot` in `src/types.ts`.
- [ ] **Step 4:** `pnpm test -- src/issue-prs.test.ts` — Expected: PASS.
- [ ] **Step 5: Failing wiring tests:**
  - `board.test.ts` `"describeBoard lists each issue's PR in issuePrs"`: snapshot with one open PR and logs `{ sessions: [], merges: [{issue: 4, pr: 20, ...}], prLookup: { "5": 21 } }` → `board.issuePrs` has keys `"1"`, `"4"`, `"5"`.
  - `status.test.ts` `"describeStatus passes issuePrs through to the page"`: stored board with `issuePrs: { "1": {pr: 10, draft: false, open: true} }` → `report.board.issuePrs` equals it.
  - `loop.test.ts` `"buildSnapshot keeps open draft PRs as draftPRs, out of prs"`: `listOpenPRs` returns one draft and one ready PR → `snapshot.prs` has only the ready one, `snapshot.draftPRs` only the draft.
- [ ] **Step 6:** Run the three files — Expected: FAIL on the three new tests.
- [ ] **Step 7:** `describeBoard` sets `issuePrs: issuePrs(s, logs.merges, logs.prLookup ?? {})`; `describeStatus` adds `issuePrs: stored?.issuePrs ?? {}`; `buildSnapshot` returns `draftPRs` from the PR list it already fetches. Add `issuePrs: {}` wherever a test builds a `Board` literal and typecheck asks for it.
- [ ] **Step 8:** `pnpm lint && pnpm typecheck && pnpm test` — Expected: all green.
- [ ] **Step 9: Commit** `feat(board): each issue's PR, open, draft or merged, in issuePrs`.

### Task 2: Look up the merged PRs the board cannot place

**Files:**
- Modify: `src/github.ts` (`listMergedPRs`), `src/issue-prs.ts` (`prLookupWanted`, `resolveLookup`), `src/state-file.ts` (`prLookup`, `initialState`), `src/cli/daemon.ts` (carry-over), `src/loop.ts` (board patch)
- Test: `src/github.test.ts`, `src/issue-prs.test.ts`, `src/state-file.test.ts`, `src/loop.test.ts`

**Interfaces:**
- Consumes: `issuePrs`, `Board.issuePrs` (Task 1).
- Produces:
  - `GitHub.listMergedPRs(): Promise<Array<{ number: number; body: string; headRefName: string }>>` — argv `["pr","list","--repo",repo,"--state","merged","--limit","1000","--json","number,body,headRefName"]`.
  - `prLookupWanted(board: Board, s: Snapshot, sessions: SessionLogEntry[], lookup: Record<string, number | null>): number[]` — sorted unique issue numbers that are shown (closed `phases[].tasks`, `groups[].doneTasks`, `sessions[].issue`), not open in `s.issues`, not in `board.issuePrs`, not in `lookup`.
  - `resolveLookup(wanted: number[], merged: Array<{ number: number; body: string; headRefName: string }>): Record<string, number | null>` — issue from `parseClosesIssue(body)`, else `/^feat\/(\d+)-/` on `headRefName`; newest PR number wins; `null` for wanted issues with no match.
  - `ForemanStateSchema.prLookup: z.record(z.string(), z.number().int().nullable()).default({})`; `initialState({ prLookup? })`.

- [ ] **Step 1: Failing tests:**
  - `github.test.ts` `"listMergedPRs reads up to 1000 merged PRs"`: exec double asserts the argv above; returns two PRs; result keeps `number`, `body`, `headRefName`.
  - `issue-prs.test.ts` `"prLookupWanted asks only about shown closed issues with no known PR"`: open issue 1 in sessions, closed task 2 in a phase, done task 3 already in `issuePrs`, done task 4 in `lookup`, session issue 5 closed → `[2, 5]`.
  - `issue-prs.test.ts` `"resolveLookup maps by Closes, then by branch, newest first, null otherwise"`: wanted `[2, 5, 8]`; PRs `{40, "Closes #2"}`, `{44, "Fixes #2"}`, `{41, "", "feat/5-x"}` → `{ "2": 44, "5": 41, "8": null }`.
  - `state-file.test.ts`: an old file without `prLookup` parses to `{}`; `initialState({ prLookup: { "2": 44 } })` keeps it.
- [ ] **Step 2:** Run those files — Expected: FAIL (missing method, exports, field).
- [ ] **Step 3:** Implement `listMergedPRs`, `prLookupWanted`, `resolveLookup`, the `prLookup` field and `initialState` param; `daemon.ts` carries `prLookup: previous?.prLookup ?? {}`.
- [ ] **Step 4:** Run those files — Expected: PASS.
- [ ] **Step 5: Failing loop tests** in `loop.test.ts`:
  - `"runOnce looks up a done task's merged PR once and remembers it"`: a phase with closed task 2 and no merge record; `listMergedPRs` returns `{44, "Closes #2"}` → after `runOnce`, `state.prLookup["2"] === 44` and `state.board.issuePrs["2"].pr === 44`; a second `runOnce` makes no second `listMergedPRs` call.
  - `"runOnce makes no merged-PR read when every shown issue's PR is known"`: no closed tasks → `listMergedPRs` never called.
  - `"runOnce keeps going when the merged-PR read fails"`: `listMergedPRs` rejects → board still patched, `prLookup` stays `{}`.
- [ ] **Step 6:** `pnpm test -- src/loop.test.ts` — Expected: FAIL on the three.
- [ ] **Step 7:** In the board patch (`src/loop.ts`, next to `nextActivePhase`): pass `prLookup: st.prLookup` in `describeBoard`'s logs; compute `prLookupWanted`; if non-empty, `try` `listMergedPRs` + `resolveLookup`, merge into `prLookup`, add found numbers to `board.issuePrs` as `{ pr, draft: false, open: false }`; `catch` logs `warn` `"merged PR lookup failed"` with the error message. Patch `prLookup` with the board.
- [ ] **Step 8:** `pnpm lint && pnpm typecheck && pnpm test` — Expected: green.
- [ ] **Step 9: Commit** `feat(board): remember merged PRs the board cannot place, one lookup each`.

### Task 3: Links and PRs everywhere on the page

**Files:**
- Modify: `src/web.html`
- Test: `src/web.test.ts`

**Interfaces:**
- Consumes: `r.board.issuePrs` (Task 1).
- Produces (page helpers, next to `link`):
  - `linkRefs(escaped)` — replaces `(^|[\s(,])#(\d+)\b` with the prefix plus `link("issues", n)`.
  - `branchLink(branch)` — `<a href="https://github.com/<repo>/tree/<encoded branch>">` with escaped text; plain escaped text when `repo` is null.
  - `prFor(issue, fallback = null)` — `r?.board?.issuePrs?.[issue]` else `fallback` as `{ pr: fallback, draft: false }`; returns `""` when neither, else `link("pull", pr, "PR #" + pr)` plus `<span class="tag">draft</span>` when draft.

- [ ] **Step 1: Failing tests** in `web.test.ts`:
  - `"linkRefs links #N at a word start and leaves entities alone"`: run the page's `linkRefs` via `new Function` (same harness as the phase drawer test) on `"waits on #665, #666 (#7) &#39;x&#39;"` → three `<a>` links, `&#39;` intact.
  - `"prFor prefers issuePrs, falls back to the row's pr, and tags drafts"`: `issuePrs: { "1": {pr: 9, draft: true, open: true} }` → contains `PR #9` and `draft`; issue 2 with fallback 7 → `PR #7`; issue 3, no fallback → `""`.
  - String test `"links every composed reference"`: `html` contains `linkRefs(` at the Board hints, the drawer chip, the Waiting detail and dependency line, both banners, the Needs you blocked reason, the feed header and the Compute next output; contains `branchLink(c.branch)`; `$("nextText").textContent` no longer appears.
  - String test `"shows each issue's PR on every surface"`: `prFor(` appears in `renderNeedsYou`, `renderWaiting`, `renderSessions`, `renderBoard` (row and done list), `phaseStrip` (both columns), `renderPipeline` and `renderNow`.
- [ ] **Step 2:** `pnpm test -- src/web.test.ts` — Expected: FAIL on the four.
- [ ] **Step 3:** Add the helpers; apply `linkRefs` at each listed site (escape first); render the Compute next output as escaped `innerHTML` with `PR #N` linked to `pull` and `#N` through `linkRefs`; `branchLink(c.branch)` on the Now card; add `prFor` beside every issue on each listed surface (Board done list renders `#665 · PR #691`).
- [ ] **Step 4:** `pnpm test -- src/web.test.ts` — Expected: PASS.
- [ ] **Step 5:** `pnpm lint && pnpm typecheck && pnpm test` — Expected: green. Check the page on the fixture server (`http://mini:8767/`) at 1280px and 600px widths with headless Chrome screenshots.
- [ ] **Step 6: Commit** `feat(web): link every issue, PR and branch, and show each issue's PR`.

### Task 4: Pipeline Unblock and the outlined active phase

**Files:**
- Modify: `src/web.html`
- Test: `src/web.test.ts`

**Interfaces:**
- Consumes: `unblock(issue)` (existing), `r.activePhase`, `r.current`.

- [ ] **Step 1: Failing tests** in `web.test.ts`:
  - `"offers Unblock on a blocked Pipeline card"`: run `renderPipeline` via `new Function` on one blocked and one unblocked row with a stub `$`; the blocked card's HTML contains `data-unblock="609"` and `>Unblock<`, the other none; and `html` wires `#pipeline button[data-unblock]` to `unblock(`.
  - Replace `"lists the remembered active phase first on the Board, tagged Active"` with `"outlines the active phase and names its running task"`: `html` contains `" active"` on the `card ep` class, `class="act-pill"`, `RUNNING`, and CSS `.ep.active` with `var(--accent)` border and `.ep.active .eph` with `var(--accent-soft)`; no longer contains `<span class="tag acc">Active</span>`.
- [ ] **Step 2:** `pnpm test -- src/web.test.ts` — Expected: FAIL on both.
- [ ] **Step 3:** Pipeline: after the `blocked` tag add `<button type="button" data-unblock="…">Unblock</button>`; after rendering, wire each to `unblock(Number(...))`. Board: class `active` on the active card; CSS per spec G4 (2px accent border, 4px `--accent-soft` ring, tinted header with 10px top radius, header `.tag` on `--surface`); pill `<span class="act-pill"><span class="d"></span>Active…</span>` with ` · ${link("issues", n)} running` when `r.current && r.current.issue === r.activePhase.issue`.
- [ ] **Step 4:** `pnpm test -- src/web.test.ts` — Expected: PASS.
- [ ] **Step 5:** `pnpm lint && pnpm typecheck && pnpm test` — Expected: green. Screenshot Board and Dashboard on the fixture server in a dark and a light theme; compare against the option A mockup (`http://mini:8768/?v=a#board`).
- [ ] **Step 6: Commit** `feat(web): Unblock on blocked Pipeline cards; outline the active phase`.
