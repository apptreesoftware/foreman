# Linked references, PRs beside issues, Pipeline Unblock, a stronger active phase

Date: 2026-12-07. Follows `2026-12-07-now-card-phase-summary-design.md` and ships on the same
branch (`feat/now-card-phase-summary`, PR #27).

## Intent

The owner drives the pipeline from the status page and jumps to GitHub from it constantly. Three
frictions remain:

1. Some issue and PR numbers are plain text, so the owner copies them into GitHub by hand.
2. An issue's PR is missing in most places the issue appears, and always missing once the task is
   done, so the owner cannot get from a task to its change in one click.
3. A blocked task in the Pipeline says `blocked` but offers no way to act; the Unblock button
   lives only on the Needs you tab.

And the active phase on the Board, now first in the list, should stand out a little more.

## Goals

- **G1. Every reference links.** Every issue number, PR number and branch name the page composes
  is a link to GitHub.
- **G2. Every issue shows its PR.** Wherever the page shows an issue that has a PR (open, draft or
  merged), the PR appears beside it, linked.
- **G3. Unblock from the Pipeline.** A blocked Pipeline card has an Unblock button.
- **G4. Active phase, option A.** The active phase's Board card gets the "outlined card" treatment
  the owner picked from the mockups.

## Non-goals

- No linking inside the session feed's free text (Claude's own words and tool summaries): `#123`
  there may be a colour, a heading or anything else. Links are added only to text the foreman
  composes.
- No Unblock on other surfaces than the Pipeline and Needs you (Board rows, phase drawer).
- No PR state beyond open / draft / merged-or-closed. A PR remembered from a lookup or from
  `merges.log` is shown as plain `PR #N` without a state badge.

## Anti-goals

- **No new GitHub read on a quiet tick.** The steady state costs nothing; a lookup happens only
  when a shown issue's PR is unknown, and its answer (including "none") is remembered.
- **Nothing that changes scheduling.** Draft PRs become visible on the page only; `Snapshot.prs`
  stays open non-draft PRs aimed at the target branch, as today.

## Design

### G1 — links

- New page helper `linkRefs(escapedText)`: turns each `#<digits>` in already-escaped text into
  `link("issues", n)`. GitHub redirects `/issues/N` to `/pull/N` when N is a PR, so one link
  kind serves both. `PR #N` keeps its `pull` link.
- Applied to foreman-composed text only:
  - Board row hints ("waits on #665, #666")
  - the phase drawer's `waits on` chip
  - Waiting tab: the detail text after the subject, and the dependency state line
  - the orphan and unfinished-bookkeeping banners
  - the Needs you blocked reason and the Waiting `#N blocked: …` detail. The reason is quoted
    from the `blocked by` comment, so it can be a session's wording or hook output; it is linked
    anyway (builder's call: these reasons are short, written for the owner, and usually name the
    issue or decision in the way). Only `#` followed by digits at a word start is linked.
  - the feed header (`validator #668`)
  - the Compute next output (`#N` and `PR #N`), which moves from `textContent` to escaped
    `innerHTML`.
- The Now card's branch name links to `https://github.com/<repo>/tree/<branch>` (helper
  `branchLink`).

### G2 — PRs beside issues

**Data.** A new per-tick map `Board.issuePrs: Record<string, { pr: number; draft: boolean;
open: boolean }>` (zod record, string keys, default `{}` so older `state.json` files parse). It is
built in `describeBoard` from three sources, first match wins:

1. **Open PRs in the snapshot**, draft or not, aimed at any branch: the issue each closes
   (`parseClosesIssue`). Draft PRs reach the snapshot through a new optional
   `Snapshot.draftPRs?: PullRequest[]` (absent = none), filled in `buildSnapshot` from the PR list
   it already fetches. Display only; nothing else reads it.
2. **`merges.log`**, already read every tick: every PR this Mac merged, with its issue.
3. **Remembered lookups** in `state.json`: new `prLookup: Record<string, number | null>`
   (default `{}`), carried across restarts like `activePhase`. `null` means "looked up, none".

**Lookup.** After the board is described, the loop collects the issues the page can show whose
PR is still unknown, that `prLookup` has no entry for, and that are **not open** (absent from the
snapshot's open issues): closed tasks in `board.phases` and `board.groups[].doneTasks`, and the
issues in `sessions.log`. Open issues are left to the snapshot, so a remembered `null` is only
ever written for a closed issue and never goes stale when a task's PR appears later. If that set is non-empty, it makes
**one** call, `GitHub.listMergedPRs()`:
`gh pr list --repo <repo> --state merged --limit 1000 --json number,body,headRefName`, maps each PR
to the issue it closes (`parseClosesIssue`, else the `feat/<issue>-` branch prefix), writes a
number or `null` into `prLookup` for every issue in the set, and adds the found ones to
`board.issuePrs` before the board patch. A failed call logs a warning and records nothing, so the
next tick tries again. An issue never seen before (a new done task) triggers one more lookup the
next time; nothing repeats for an issue already in `prLookup`. The first tick after the upgrade
covers the whole `sessions.log` history in that one call (`gh` pages it internally); a repository
with more than 1000 merged PRs gets `null` for the oldest issues (builder's call: every repository
this serves today is well under that).

**Page.** Helper `prFor(issue)` reads `r.board.issuePrs`, then the row's own `pr`, and renders
`PR #N` linked to `/pull/N`, with a small `draft` tag when `draft`. Shown on:

- Board rows (PR column; draft gets the tag) and the "N done" list (`#665 · PR #691`)
- phase drawer, Remaining and Done rows
- Needs you rows (all kinds that name an issue)
- Waiting rows whose subject is an issue
- Session tab "Cost by task" rows
- Pipeline and Now card (already shown; fall back to `prFor` when the row's `pr` is null)

**Status.** `describeStatus` (`src/status.ts`) rebuilds `board` field by field, so `issuePrs` is
added there too; without it the page never sees the map.

### G3 — Pipeline Unblock

When `p.blocked`, the Pipeline card shows an `Unblock` button after the `blocked` tag, wired to
the existing `unblock(issue)` (same confirm text, same `/api/unblock`). The server's allowlist is
`needsYouItems`, which lists every open non-epic issue labelled `blocked`, so no server change.

### G4 — Active phase, option A

- The active group's card gets class `active`: a 2px accent border, a 4px `--accent-soft` outer
  ring, and an `--accent-soft` header band (rounded top corners).
- The small `Active` tag becomes a solid pill: primary background, on-primary text, a pulsing
  dot, `ACTIVE`; when `r.current` is running and `r.activePhase.issue === r.current.issue`, it
  reads `ACTIVE · #<issue> RUNNING` with the number linked.
- Tags inside the tinted header (`Building`, `Paused`) get a `--surface` background so they stay
  visible on the tint (the mockup showed `Building` disappearing).

## Constraints

- `gh` is the only GitHub client; `listMergedPRs` lives in `src/github.ts` with an argv-asserting
  test, and honours nothing else (it is a read).
- Every new state field defaults so older `state.json` files parse; every new snapshot field is
  optional.
- TDD for behaviour changes; vanilla page code tested through `web.test.ts` as before.
- Biome 100 columns, double quotes, `noUncheckedIndexedAccess`.

## Approaches

For the done-task PR, the owner picked **remember as seen** over **read merged PRs every tick**.
Building on that, `merges.log` already remembers every PR this Mac merged, so the new remembered
map only covers what `merges.log` misses (merged by hand or by another Mac, or before the log
existed). For the active phase, the owner picked mockup **A (outlined card)** over B (side
stripe) and C (labelled sections).

## Left to the builder

- Exact CSS values beyond those named; match the mockup at `http://mini:8768/?v=a#board`.
- Where `linkRefs` sits relative to `esc` in each call site, as long as text is escaped first.
