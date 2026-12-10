# foreman

[![npm](https://img.shields.io/npm/v/@apptreesoftware/foreman)](https://www.npmjs.com/package/@apptreesoftware/foreman)

```bash
npm i -g @apptreesoftware/foreman
```

## 1. What it is

The foreman is a small TypeScript daemon that runs a GitHub issue pipeline unattended. It shells
out to the `claude` CLI (`claude -p`) to run planner, builder, reviewer, validator and
phase-closer sessions against issues on a GitHub Projects v2 board, and does the deterministic
bookkeeping — labels, board status, claims, PR merges — in between. All judgment happens inside
the `claude -p` sessions; the foreman itself never decides anything more interesting than "whose
turn is it" and "did CI pass".

One daemon runs one repository. Several daemons run on one Mac, one per repository, each with its
own state directory, its own daily budget and its own web page. Everything the daemon needs to
know about a repository — how to install it, what the checks are, what a validator boots, what a
reviewer must check — is committed in that repository under `.foreman/`, so the tool itself stays
generic and a change to the process ships as a pull request like anything else.

Run a foreman only on a repository whose merges you gate. Everything a session writes on its
branch is what the next session on that branch reads — the House rules, the per-role rules, the
extra permissions — so the branch is inside the trust boundary and a human merge is what closes
it.

The pipeline is fixed and always on: **epic → planner → tasks → builder → reviewer → validator →
merge → phase-closer**. The five roles are hardcoded, the label names and board statuses are
hardcoded, and the foreman only works tasks that its own planner created. Section 4 is the whole
process; section 5 is everything a repository gets to change about it.

## 2. Install

On a Mac, with [Homebrew](https://brew.sh):

```bash
brew install gh node@22
npm i -g @apptreesoftware/foreman
foreman help
```

Node 22 is required (`"engines": { "node": ">=22.18 <23" }`). `launchd` is macOS-only; `foreman
run` works anywhere Node does.

Authenticate `gh` with the scopes the board needs:

```bash
gh auth login
gh auth refresh -s project,read:project
gh auth status          # must list 'project' under "Token scopes"
```

Install the `claude` CLI and log it in **once, interactively**, so that sessions run against a
Claude subscription rather than API billing:

```bash
claude                  # accept the trust dialog, then quit
claude auth status      # must show "authMethod":"claude.ai"
```

The daemon refuses to start a session if `claude auth status` is anything else, or if
`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`,
`ANTHROPIC_FOUNDRY_API_KEY` or `ANTHROPIC_AWS_API_KEY` is set in its environment. Check with:

```bash
env | grep -i -E 'anthropic|claude_code_use'    # must print nothing
```

Verify the billing once per Mac before you leave a daemon running unattended: run one session,
then confirm <https://platform.claude.com/settings/usage> shows **no** new API usage and
<https://claude.ai/settings/usage> shows the session that just ran.

## 3. Set up a repository

Four commands take a repository from nothing to a daemon working its first phase.

```bash
git clone git@github.com:acme/widgets.git ~/Projects/widgets
foreman add widgets --repo acme/widgets --repo-dir ~/Projects/widgets
foreman -p widgets init
```

`add` writes `~/.foreman/widgets/foreman.json` and picks the first free web port from 8090. `host`
defaults to this Mac's short hostname, lowercased — it is how ledger comments tell Macs apart, so
override it with `--host` if two Macs would collide. `--web-port` pins the port; `add` refuses one
another instance already holds.

`init` is idempotent and does four things, in order:

1. Checks the `gh` token has the `project` scope, and stops with the `gh auth refresh` line if not.
2. Creates any missing label: `epic`, `agent-ready`, `blocked`, `needs-owner`, `decision`,
   `plan-approved`, `signed-off`, `foreman:pause`, `sandbox`, `reviewer:approved`,
   `reviewer:changes`, `validator:passed`, `validator:failed`, `validator:skipped`, `size:S`,
   `size:M`, `size:L`, `model:<m>` for each entry in `.foreman/config.json`'s `models`, and
   `effort:low`, `effort:medium`, `effort:xhigh`, `effort:max`. A repository that ran `init`
   before effort labels existed gets them by running `init` again; it only adds what is missing.
   `phase:N` and `area:*` labels are created later, by `epic new` and by the planner.
3. Creates a Projects v2 board, links it to the repository, sets the `Status` single-select
   options to exactly **Backlog, Ready, In Progress, In Review, Done**, and writes the project
   number back into `foreman.json`. If `project` is already set it verifies the field and reports
   drift instead of editing.
4. Scaffolds `.foreman/` in the clone, writing each file only if it is absent:
   - `config.json` with the defaults, and `settings.json` with empty `allow`/`deny`.
   - `rules.md` with four default house rules: background processes and flaky checks, and two
     to fill in (test accounts, credentials).
   - `hooks/after-session`, which stops every process whose working directory is inside the
     session's worktree (servers, test clients, browsers) once the session ends. Sessions may not
     kill processes themselves.

   It also adds `.worktrees/` to the repository's `.gitignore`, because worktrees live inside the
   clone by default and a role session's own `git add -A` would otherwise stage them. Each default
   came out of a blocked session on a served repository (the MC v2 blocker audit, 2026-12-07);
   edit or delete any of them.

**The repository needs CI.** The merge sweep merges only on `checks success`, so a repository with
no workflow at all never merges anything: its PRs sit approved and validated for ever, and the log
reads `idle(nothing eligible)`. Any `pull_request` workflow will do — it is the gate the whole
pipeline hangs on.

Nothing in step 4 is committed. Review it, fill in `rules.md`, and commit it — the daemon reads
`rules.md`, `roles/<role>.md` and `settings.json` **from the worktree at dispatch time**, so a PR
that changes them applies to the sessions that run on its own branch. `config.json` and `hooks/`
come from the clone at `repo-dir` instead; section 5 has the whole of it:

```bash
cd ~/Projects/widgets
$EDITOR .foreman/config.json .foreman/rules.md
git add .foreman && git commit -m "chore: foreman config" && git push
```

Open the phase epic — the one human-made issue per phase, and the only entry point:

```bash
foreman -p widgets epic new --title "Phase 1: accounts" --phase 1 --spec docs/specs/accounts.md --agent-ready
```

The spec path must exist on the target branch (the default branch, unless `targetBranch` names
another) and match `plans.specGlob`. The issue is created
with labels `epic`, `phase:1` and (with `--agent-ready`) `agent-ready`, body `## Spec\n<path>`, and
added to the board at **Backlog**. Without `--agent-ready` the planner will not touch it until you
add the label by hand — that is the go-ahead.

Dry-run one iteration, which reads GitHub and writes nothing:

```bash
foreman -p widgets run --once --dry-run
```

Expect a `preflight ok` line and a `plan` line. Then run it for real:

```bash
foreman -p widgets run --once      # one iteration in the foreground
foreman -p widgets start           # detach, log to ~/.foreman/widgets/logs/foreman.log
foreman -p widgets status --watch
foreman -p widgets page            # opens http://127.0.0.1:8090
```

Once you trust it, hand it to `launchd` so it starts at login and comes back after a crash:

```bash
foreman -p widgets launchd install
foreman -p widgets launchd status
foreman -p widgets launchd uninstall
```

`launchd install` writes `~/Library/LaunchAgents/com.apptreesoftware.foreman.widgets.plist` with
concrete paths and bootstraps it. The plist sets `KeepAlive`, `RunAtLoad` and `ThrottleInterval`
60 s. launchd starts the daemon from a clean environment — only the `HOME` and `PATH` the plist
names — so the API-billing variables never reach it; and if one is set anyway, the daemon refuses
to start and exits 2. The `PATH` includes the directory of the `node` that ran `launchd install`,
so role sessions on an `nvm`-only Mac still find `node` and `npx`.

One daemon serves an instance at a time, and the package enforces it. `foreman run` takes
`~/.foreman/<name>/daemon.lock`; a second one exits 2 naming the pid that holds it. A lock left by a
daemon that was killed outright is taken over once that pid is gone. `foreman start` and `restart`
leave an instance whose launchd agent is installed to launchd: `start` refuses and prints the
`launchctl kickstart -k` line, and `restart` stops the daemon and lets launchd bring it back. Last
line of defence: the foreman never starts or resumes a session while a `claude` process carrying one
of that issue's session ids is still alive; it leaves the claim open and looks again next tick.

### Building on a branch other than the default

By default the foreman builds into the repository's GitHub default branch. To build a long-lived
branch instead — a `v2` rewrite while `main` keeps shipping — set `targetBranch` in
`.foreman/config.json`. Worktrees then start from `origin/v2`, builder and planner PRs open with
`--base v2`, the rebase and fix rounds merge `origin/v2`, approved plans are read from `origin/v2`,
and `foreman epic new` looks for the spec on `v2`. A pull request aimed at any other branch is
ignored entirely: never paired with a task, reviewed, rebased, rerun or merged, even when its body
says `Closes #N` for a foreman task. Role sessions are denied pushing to, checking out, switching
to and deleting `v2`, as they are `main` and `master`.

Give the daemon a dedicated clone checked out on the target branch, and commit `.foreman/` only
there, so the default branch never sees it:

```bash
git clone git@github.com:acme/widgets.git ~/Projects/widgets-v2
git -C ~/Projects/widgets-v2 switch v2
foreman add widgets-v2 --repo acme/widgets --repo-dir ~/Projects/widgets-v2
foreman -p widgets-v2 init
# add "targetBranch": "v2" to .foreman/config.json, then commit .foreman/ on v2 and push
```

Never point this instance at the clone another instance serves; that rule holds here as anywhere.

Until `v2` exists on GitHub the daemon parks, and preflight says
`target branch v2 not found on origin`.

Three limits come with building on a branch other than the default:

- **CI must run on pull requests to the target branch.** A workflow filtered to
  `pull_request: branches: [main]` never reports on a PR to `v2`: task PRs sit at `checks none`
  and are never merged, and plan PRs, which merge on `checks none`, merge unchecked.
- **`Closes #N` does not close or link the issue.** GitHub honours it only for PRs into the default
  branch. The foreman closes the issue itself after every merge, as it always does, so the board
  is unaffected; the PR just does not show as linked on the issue.
- **Branch protection can refuse the merge.** A rule on `v2` that the foreman's `gh` login cannot
  satisfy makes `gh pr merge` fail, and that shows up as a failed tick.

## 4. The process

Every `pollSeconds` (default 300) the daemon wakes and runs one iteration:

1. **Preflight.** Refuses to run if an API-billing environment variable is set, if
   `~/.foreman/<name>/STOP` exists, if `claude auth status` is not a `claude.ai` login, if `gh auth
   status` fails or its token lacks the `project` scope, if GitHub reports fewer than
   `minGraphqlPoints` GraphQL points left, if a configured `targetBranch` is not on `origin` (or,
   with none configured, GitHub has not yet said what the default branch is), or if today's
   session count has reached `maxSessionsPerDay`. Then it runs the repository's
   `preflight` hook (§5).
2. **Resume check.** If an issue on the board is In Progress and claimed by this host, that
   session is resumed instead of anything new being picked.
3. **Merge sweep.** For every open, non-draft PR into the target branch whose issue is In Review: if CI is green, the PR
   carries `reviewer:approved`, and it carries `validator:passed` or `validator:skipped`, the
   foreman squash-merges, closes the issue, sets Status Done and comments `merged by
   foreman@<host>`.
4. **CI rerun.** For every in-review PR whose checks are `failure`, with no open claim, no
   `blocked` label and no paused epic, the foreman reruns the failed jobs of the newest workflow
   run for the PR's head commit and comments `ci rerun by foreman@<host> for <sha>` on the issue.
   Checks read `failure` only once every check has completed: a red job beside one still running
   reads `pending`, so nothing reruns, fixes or blocks a run that cannot be rerun yet. If a
   workflow run for the commit is still in progress when the rerun fires, the foreman writes no
   ledger line and tries again on a later tick.
   `limits.ciReruns` (1) per head sha, counted from that ledger comment, so a push starts the
   budget over and a daemon restart does not forget. This is the cheap half of red-CI recovery:
   most failures are flakes, and a rerun costs runner time and no model tokens. The expensive half
   is in the pick — a red PR whose rerun is spent gets a builder **fix** round, ahead of review and
   validation, bounded by `limits.fixRounds` like any other, and `blocked` after that.
5. **Approved plans.** For every open epic labelled `plan-approved` whose plan is not applied yet
   (no `plan applied by foreman@<host>` comment), the foreman looks for its open plan PR, titled
   `docs(plan): phase NN plan (#<epic>)`. Green checks, or none at all: it squash-merges the PR
   and applies the plan in the same tick. Checks still running: it waits for the next tick. Red
   checks or a conflict with the target branch: it comments
   `plan PR #<pr> cannot merge at <sha>: <reason>. Fix it or merge it by hand (foreman@<host>)` on
   the epic once per head commit, and the epic shows on **Needs you** until the PR is fixed or
   merged. With no plan PR open, it applies the plan straight away. None of this starts a session,
   so it runs ahead of the pick and an approval never waits behind a review.
6. **Pick.** Candidates are issues with Status Ready, label `agent-ready`, a `Parent epic: #N`
   line in the body, no open claim, every "Depends on" issue closed, and a phase epic that is not
   `foreman:pause`d. Open PRs needing review or validation are candidates too, and so is an
   approved PR whose branch GitHub reports as `CONFLICTING`: that gets a **rebase** round — a
   builder session that only merges the target branch, runs the checks and pushes — at the
   current fix-round number, so it never counts toward `limits.fixRounds`. Priority: lowest phase
   number, then rebase, review and validate jobs before fix rounds, then new builds; among builds,
   one whose **Touches** section overlaps an issue that already has an open PR sorts after one
   that does not, then `size:S` before `M` before `L`. A phase with `limits.blockedPerPhase` (2)
   or more open `blocked` tasks starts **no new builds** until one is unblocked, by the owner or
   a settled decision — review, fix, validate and rebase jobs still run there — because every
   blocked task is owner work and stacking more branches on the same files only breeds conflicts.
7. **Claim.** The foreman comments `claimed by <host> at <iso> role=<role> round=<n>`, assigns
   itself, and (for a first-round build) sets Status In Progress. If another host's claim comment
   landed in the same window, the alphabetically first host keeps it; the others comment `released
   by <host>: conflict` and unassign. The ledger — issue comments, not the GitHub assignee — is
   authoritative, so two Macs can share one GitHub login.
8. **Dispatch.** Creates or reuses a git worktree at `<workDir>/<issue>` — by default
   `<repoDir>/.worktrees/<issue>`, so worktrees stay inside the clone — on branch
   `feat/<issue>-<slug>`, runs the repository's `setup` command, composes the role prompt and the
   headless settings from the worktree's `.foreman/` (§5), runs the `session-env` and
   `before-session` hooks, and invokes `claude -p` with the role prompt, the issue/PR/worktree/
   branch context, `--max-turns <maxTurns>`, `--model <model>`, `--effort <level>` (the issue's
   `effort:<level>` label, else `high`) and a `wallClockMinutes` timeout.
   It posts `session <id> on <host> role=<role> attempt=<n>` before each attempt and runs
   `after-session` when the child ends, however it ends.
9. **Outcome.** Parses the session's structured JSON outcome —
   `{"outcome": ..., "pr": <number|null>, "notes": "..."}` — and applies the labels and Status in
   the table below. On a validator `passed`/`failed` it first copies
   `<worktree>/.validation-artifacts/<pr>/` to `~/.foreman/<name>/artifacts/<pr>/`, because a
   headless session cannot write outside its worktree and the worktree is removed at merge. A
   session that ends without a valid outcome is retried up to `limits.attempts` (3) times; if all
   fail, the issue is labelled `blocked` with a log excerpt and unassigned. Two API refusals are
   handled apart, because neither is the task's fault and resuming cannot get past either
   (`src/session-end.ts` holds every match on the API's wording):
   - **Usage limit** (`You've hit your … limit`, or a spent five-hour or seven-day window in the
     stream's rate-limit event). Not retried and not blocked. The claim stays open, as after
     `stop`, with one note on the issue. Dispatching pauses until the window's reset plus two
     minutes, or for 30 minutes when the reset is unknown. The pause is kept in `state.json` as
     `pausedUntil`, survives a restart, and shows in `status` and on the page as
     `paused: usage limit until 22:52Z`. The first tick after it resumes the session. The resumed
     session is a new dispatch, so it counts nothing against `limits.attempts`. `foreman go`
     clears the pause at once.
   - **Safeguard flag** (`… safeguards flagged this message`). The flagged session is never
     resumed. The next attempt starts one new session in the same worktree, told that the
     earlier work is already there. A second flag blocks the issue with
     `safeguard flag on 2 sessions (req_…)`.
10. **Phase check.** If every task under a phase epic is closed, the phase-closer is dispatched.
   Then the planner, which is gated three ways: the epic must carry **`agent-ready`** (the owner's
   go-ahead — without it the foreman never plans anything), no approved phase may still be
   building, and no other epic's drafted plan may be waiting on the owner. When it dispatches, the
   epic is assigned and set In Progress so the hour-long session is visible on the board;
   `plan_drafted` then sets the epic In Review, adds `needs-owner`, removes `agent-ready` and
   unassigns. The planner runs in two sessions: the first commits a research file
   (`<plans.dir>/<date>-phase-NN-research.md`) on the epic's branch and returns `researched`,
   which changes nothing on the board, so the next tick plans the epic again; that session is told
   it is in the draft stage and builds the plan from the research file. The stage is read from
   the epic's ledger, so a planner stopped or blocked after the research stage restarts at the
   draft and keeps its research, which is part of the plan PR. An epic in the draft stage returns to research only after a plan is drafted. A planner or phase-closer that ends `blocked` leaves the epic `blocked`; the foreman starts nothing more on it until the owner removes the label, and Waiting says so. Labelling the epic `plan-approved` merges the plan PR and applies the plan (step 5),
   clears `needs-owner` and puts the epic back In Progress. Re-adding `agent-ready` asks for a
   re-plan. Applying a plan reads `<plans.dir>/<date>-phase-NN-plan.issues.json` from the default
   branch on `origin`, so the clone never has to be pulled by hand. If the file is not there yet,
   the foreman logs and retries next tick rather than recording the plan as applied. A task body
   names another task in the plan as `{{task:K}}` (its 1-based position) and its own number as
   `{{issue}}`; the foreman creates every issue first, then fills both with the real numbers, so
   issues or PRs opened while the plan waited for approval cannot shift a `Depends on` line. A
   `{{task:K}}` past the end of the plan refuses the whole plan before anything is written.

These run in order and stop after the first action that would start a `claude -p` session, so at
most one session runs per iteration per Mac.

An iteration that did work does **not** then sleep `pollSeconds`. Work is anything that changed
the board: a session started, a PR merged, a plan applied, a claim released, an issue blocked. A
CI rerun is deliberately **not** work — its checks stay pending for minutes. The next tick runs
immediately and the log says `ticking again immediately` with the action that earned it. An
iteration that found nothing eligible sleeps the full interval; a failed one backs off, doubling
per consecutive failure up to 15 minutes.

Applying a plan is idempotent: a task without a `number` is created only if no open issue already
carries its title and a `Parent epic: #<epic>` line, so a tick that failed halfway finishes the
plan on retry instead of duplicating it.

### Owner prerequisites

A plan's `.issues.json` may carry a `prerequisites` array beside `tasks`:

```json
"prerequisites": [
  { "title": "Test account for the end-to-end checks",
    "body": "A sign-in the tests can use, with its password in the clone's gitignored .env." }
]
```

When the plan is applied, each entry becomes an issue labelled `needs-owner` and `prerequisite`, at Backlog, whose body ends `Prerequisite for: #<epic>`. While any of them is open, no task of that epic is built; the status page lists each under Waiting. Close the issue when the thing is in place. The foreman runs no command for a prerequisite.

### Outcome → labels / status

| Role outcome | Labels / Status set by the foreman |
|---|---|
| builder `pr_opened` | issue → In Review |
| builder `blocked` | issue `blocked`, unassigned |
| (foreman) `decision` issue with `Blocks: #N` closed as completed | #N unblocked → Ready, `decision #<d> settled: <answer> — unblocked by decision via foreman@<host>` |
| reviewer `approved` / `changes_requested` | PR `reviewer:approved` / `reviewer:changes` |
| validator `passed` / `failed` | PR `validator:passed` / `validator:failed` |
| (foreman) issue carries a `validator.skipLabels` label | PR `validator:skipped` |
| (foreman) green CI + approved + validated | squash merge, issue closed → Done, `merged by foreman@<host>` |
| third change request | issue `blocked` |
| (foreman) approved PR `CONFLICTING` on GitHub | builder rebase round (merges the target branch, no fix-round bump) |
| (foreman) red CI, rerun budget unspent | rerun the failed jobs, `ci rerun by foreman@<host> for <sha>` (no session) |
| (foreman) red CI, rerun spent | builder fix round; `blocked` once `limits.fixRounds` are gone |
| phase-closer `phase_closed` | epic → In Review, `needs-owner` |
| planner `researched` (first session) | nothing: epic stays assigned and In Progress; the next planner session is the draft stage. Returned in the draft stage or by another role it blocks |
| planner `plan_drafted` | epic → In Review, `needs-owner`, `agent-ready` removed, unassigned; nothing else until `plan-approved`, which merges the plan PR, applies the plan (tasks `agent-ready` + Ready), clears `needs-owner` and returns the epic to In Progress |

### Labels

Fixed names; `foreman init` creates them all.

| Label | Meaning |
|---|---|
| `epic` | A phase's parent issue. |
| `agent-ready` | On an epic: plan it. On a task: the foreman may claim it. Only the planner's own tasks are ever claimed. |
| `phase:N` | Which phase an epic or task belongs to. Created by `epic new` and by the planner. |
| `area:*`, `size:S` / `size:M` / `size:L` | Set by the planner; `size` orders the pick, `area` can skip validation. |
| `blocked` | Cannot proceed; the reason is a comment. Owner work. |
| `needs-owner` | Waiting on the owner. |
| `decision` | A question a role session could not answer. |
| `plan-approved` | The owner approved the drafted plan; the next tick merges the plan PR and applies it. |
| `signed-off` | The owner signed the phase off. |
| `foreman:pause` | On an epic: no new claims under that phase, on any Mac. |
| `reviewer:approved` / `reviewer:changes` | The reviewer's verdict, on the PR. |
| `validator:passed` / `validator:failed` / `validator:skipped` | The validator's verdict, on the PR. |
| `model:<name>` | Pins every session on that issue to one model, outranking the live override and `foreman.json`. |
| `effort:<level>` | Runs every session on that issue at `low`, `medium`, `xhigh` or `max` effort (Claude Code's levels). No label means `high`. |
| `sandbox` | A throwaway issue for exercising the pipeline. |

### Board statuses

Exactly five, in this order: **Backlog** (an epic before planning) → **Ready** (a task the picker
may claim) → **In Progress** (claimed, a session running) → **In Review** (a PR is open, or an
epic is waiting on the owner) → **Done** (merged and closed).

### Issue body sections

The planner writes every task issue in this shape, and the picker depends on it:

```markdown
## Goal
One paragraph.
## Acceptance criteria
- [ ] Each one is something a validator can observe.
## Touches
src/thing.ts, docs/specs/accounts.md
## Depends on
#12, #13   (or None)
## Spec
docs/specs/accounts.md § 3

Parent epic: #7
```

`Depends on` gates the pick until those issues are closed. `Touches` orders the pick away from
conflicts. **`Parent epic: #N` is required** — an `agent-ready` issue without it is never claimed,
and `foreman status` reports it as waiting on a human. A hand-made issue is not a way into the
pipeline; `foreman epic new` is.

### Ledger comment grammar

Issue comments are the source of truth for who is doing what, so two Macs sharing one GitHub login
never collide and a restarted daemon picks up where it left off.

```
claimed by <host> at <iso> role=<role> round=<n>
session <id> on <host> role=<role> attempt=<n>
session <id> finished on <host>: outcome=<o> turns=<n> cost=$<n> duration=<n>m
session <id> interrupted on <host>: stopped by operator after <n>m
released by <host>: <reason>
released by <host>: aborted by operator
reclaimed from <host> by <host> at <iso>
merged by foreman@<host>
ci rerun by foreman@<host> for <sha>
unblocked by owner via foreman@<host>
decision #<d> settled: <answer> — unblocked by decision via foreman@<host>
decision #<d> closed; read it before continuing (follow only: @<login>, …) — unblocked by decision via foreman@<host>
plan PR #<pr> cannot merge at <sha>: <reason>. Fix it or merge it by hand (foreman@<host>)
```

`session … finished`, `released by`, `reclaimed from` and `merged by` are terminal: they close an
open claim.

## 5. `.foreman/`

Committed in the repository the foreman works on. Two halves of it are read from two different
places, and the difference matters:

```
.foreman/
  config.json      process knobs                                    read from the clone, at daemon start
  rules.md         appended to every role prompt as "House rules"   read from the worktree, at every dispatch
  roles/<role>.md  optional, appended after rules.md for that role  read from the worktree, at every dispatch
  settings.json    { "allow": [...], "deny": [...] } merged in      read from the worktree, at every dispatch
  hooks/           preflight, session-env, before-session, after-session   run from the clone, at every run
```

`rules.md`, `roles/<role>.md` and `settings.json` are read from the **worktree**, freshly for each
dispatch, so a pull request can change the process for the sessions that run on its own branch.

`config.json` and `hooks/` are read from the **clone at `repo-dir`**: the config once, when the
daemon starts, and a hook every time it runs. A merged pull request that changes either therefore
takes effect only once that clone has been pulled and the daemon restarted. The daemon pulls
(`git pull --ff-only`, best-effort, never fatal) before its first tick, so in practice
`foreman -p widgets restart` is enough; a clone that cannot fast-forward logs a warning and the
daemon carries on with the working tree as it stands.

### `config.json`

Every key is optional; the file may be `{}`. These are the defaults:

```json
{
  "setup": "pnpm install",
  "checks": ["pnpm lint", "pnpm typecheck", "pnpm test"],
  "plans": { "dir": "docs/superpowers/plans", "specGlob": "docs/**/*.md" },
  "validator": { "skipLabels": [] },
  "limits": { "fixRounds": 2, "ciReruns": 1, "blockedPerPhase": 2, "staleHours": 2, "attempts": 3 },
  "models": ["opus", "sonnet", "haiku", "fable"],
  "doctor": { "commands": [], "replaySessions": 20 }
}
```

| Key | Default | What it does |
|---|---|---|
| `setup` | `"pnpm install"` | Run once when a worktree is created. `null` skips it. |
| `checks` | `pnpm lint/typecheck/test` | What a rebase round runs, and what every role prompt means by "the checks". |
| `plans.dir` | `docs/superpowers/plans` | Where the planner writes `<date>-phase-NN-plan.md` and `.issues.json`, and where `apply_plan` looks on the target branch. |
| `plans.specGlob` | `docs/**/*.md` | What a `## Spec` path must match. `**` spans path segments, `*` stays inside one. |
| `validator.skipLabels` | `[]` | A PR whose issue carries one of these gets `validator:skipped` instead of a validator session. Use it for work with nothing to drive — infrastructure, schema, docs. |
| `limits.fixRounds` | 2 | Change requests before the issue is `blocked`. |
| `limits.ciReruns` | 1 | Failed-job reruns per head sha before a fix round. |
| `limits.blockedPerPhase` | 2 | Open `blocked` tasks in a phase before new builds stop. |
| `limits.staleHours` | 2 | Silence on an In Progress claim before another Mac may reclaim it. |
| `limits.attempts` | 3 | Dispatch attempts for one session before the issue is `blocked`. |
| `models` | opus, sonnet, haiku, fable | The page's model buttons, the `model:<name>` labels `init` creates, and the names `foreman model` accepts. |
| `targetBranch` | absent: the GitHub default branch | The branch the foreman builds into. Worktrees start from it, PRs target it, and PRs aimed anywhere else are ignored. See [Building on a branch other than the default](#building-on-a-branch-other-than-the-default). |
| `doctor.commands` | `[]` | Commands the roles are expected to run, tested by `foreman doctor` against the composed permissions. `checks` are always tested. |
| `doctor.replaySessions` | 20 | How many recent sessions' transcripts the doctor mines for commands that were denied; 0 disables it. |
| `endpoint` | none | `{ "url", "port", "roles", "offline" }`: the public URL and local port this repository's sessions need. See [Endpoint](#endpoint). |

A strict schema: an unknown key is an error, not a warning. The daemon refuses to start on a bad
file and names it on stderr (`foreman: /path/.foreman/config.json: <what is wrong>`, exit 2, so it
lands in `logs/foreman.err.log`). `foreman status`, `stop`, `abort`, `go`, `next`, `model`,
`effort` and `cap` still work: they print that same line as a warning and carry on with the defaults, because
the controls are most needed when something is wrong.

A repository with no application to install or run, for instance a docs repository:

```json
{ "setup": null, "checks": ["true"], "validator": { "skipLabels": ["area:docs"] } }
```

### Endpoint

When sessions start an application that something outside this machine must reach, declare where:

```json
"endpoint": {
  "url": "https://app.example.dev",
  "port": 3101,
  "roles": ["builder", "validator"],
  "offline": { "header": "x-tunnel-error", "value": "OFFLINE" }
}
```

Before a session of a role in `roles` (default: builder and validator; `reviewer` may be listed too, the planner and phase-closer may not), the foreman makes one GET to `url` and looks at who listens on `port`. The session starts when the tunnel answers at all (a bad gateway is fine: the session starts the application itself) and the port is free or held by a process started from one of this instance's worktrees. Otherwise no session of those roles starts; the status page shows the reason under Waiting and the next tick checks again. Sessions of other roles start as usual. The session's prompt names the URL and port.

`offline` is how your tunnel provider answers for an address with no tunnel behind it: a response header and its value. Without it only a connection that never answers counts as offline, because an offline address and an application's own 404 otherwise look the same.

The foreman only looks. It never starts, stops or repoints a tunnel, and never stops a process: a leftover listener is the `after-session` hook's job.

Two instances on one machine may not declare the same host in `url` (whatever the path or scheme) or the same `port`. While they do, every instance that declares it starts no session of the roles that need it and shows the clash under Waiting, until one of the two configs is changed and the daemons are restarted.

### `rules.md`

Appended to every role prompt under a `## House rules` heading, after the base prompt and before
any per-role section. The base prompts carry the pipeline's own contract — never `cd` out of the
worktree, never touch the target branch, never merge, idempotent GitHub writes, the ledger and
Progress comment formats, the fix-round rules, the PR body template, the outcome JSON. `rules.md`
carries what is true of *this* repository and nothing else:

```markdown
Run `pnpm install` once per worktree. The checks are `pnpm lint`, `pnpm typecheck`, `pnpm test`.

Bring the app up with `pnpm --filter @acme/serve start`; it serves http://localhost:8182 and the
API on http://localhost:3105. Seeded logins are in `docs/seed.md`. Stop it with `serve stop`
before you return, even on a failure.

Never run `docker stop` or touch a container this repository did not start.
```

Sessions also read the repository's `CLAUDE.md` as any Claude Code session does, so `rules.md` is
for what the *roles* need beyond that.

### `roles/<role>.md`

Optional, one per role (`builder`, `reviewer`, `validator`, `planner`, `phase-closer`), appended
after `rules.md` under `## <role> rules`. A repository appends; it never replaces a base prompt.
Use it for a reviewer checklist that is specific to the stack, or the exact boot sequence a
validator follows.

### `settings.json`

Merged into the base Claude Code headless settings that ship with the package:

```json
{
  "allow": ["Bash(pnpm *)", "Bash(docker *)", "Bash(npx playwright *)", "mcp__playwright__*"],
  "deny": ["Bash(docker stop*)", "Bash(orb *)"]
}
```

Base and repository `allow` lists are concatenated and deduplicated, and so are the `deny` lists;
then anything on the combined deny list is removed from the allow list. **A repository rule can
add to either list but can never remove a base deny.** The base file denies `gh pr merge`, `gh pr
close`, `gh api`, pushes to the default branch, force pushes, `git worktree remove`, `sudo`, `rm
-rf` of home, and reads of `~/.ssh`, `~/.aws`, `~/.claude.json` and everything under `~/.claude`
except `~/.claude/plugins/cache`, `~/.claude/plugins/marketplaces`, `~/.claude/skills` and
`~/.claude/CLAUDE.md`. Those stay readable because a skill a session loads tells it to read the
skill's own reference files, and they are installed there. Credentials, settings, transcripts,
shell snapshots and plugin data stay denied. Anything stack-specific — `pnpm`, `docker`, a browser
MCP — is not in the base file; add it here.

The foreman also appends four denies of its own, per dispatch, for the session's own worktree:
`Edit`/`Write` of `<worktree>/.foreman/**` and `<worktree>/.claude/**`. A session cannot widen the
next session's permissions, rewrite the House rules the reviewer reads, or add a Claude Code hook
on its own branch. Those files are changed the way everything else is: by a human, in a PR. When
the target branch is neither `main` nor `master`, it also appends the base file's seven
`main`/`master` rules for the target branch: push, `HEAD:<target>`, checkout, switch and
`branch -D`.

### `foreman doctor`

A role session runs in `--permission-mode dontAsk`: a Bash command the composed allow list does
not cover is denied, and the builder ends the task `blocked` for permissions alone. `foreman -p
<name> doctor` finds those gaps first.

```
foreman -p mc doctor
doctor: 2 denied, 9 allowed, 0 untested, 1 rejected  (session 7f1c0000, 0.4 min)

denied
  acme list data --app widgets    declared
    add to .foreman/settings.json allow:  "Bash(acme list:*)"
  yarn compile    checks
    add to .foreman/settings.json allow:  "Bash(yarn compile:*)"

rejected
  acme list data --app $APP    declared
    shell expansion is refused in dontAsk mode; move it under tools/ and declare `sh tools/<script>`
```

What it tests: every entry of `doctor.commands` in `config.json`, plus `checks`, plus every
command a past session was denied (read from the last `doctor.replaySessions` sessions' Claude
Code transcripts; `--replay <n>` overrides `doctor.replaySessions` for one run, and `--replay 0`
turns replay off). `setup` is not tested: the foreman runs it itself,
never a session. It runs one short `claude -p`
session with exactly the settings a builder gets, in an empty directory beside the worktrees
(`<workDir>/doctor-<id>`, because Claude Code's write checks depend on where the cwd is and a
directory under `~/.foreman` is denied writes by the base settings), with a stub executable
first on `PATH` for every command word, so the verdicts are real and no stubbed program runs (the
stub directory goes on `PATH` through the session settings' `env`, so the `claude` launcher
itself never sees it); a
command that would run code through a shell or `node` directly, or change into a directory
outside the probe, is rejected instead of run. A command that contains `$VAR`, `$(…)` or backticks is rejected before the
session runs: `dontAsk` refuses shell expansion whatever the allow list says, so the fix is a
script under `tools/`. A command the session never ran is `untested`, never `allowed`. If the model stops early, the doctor resumes the same session up to two more times for the commands it skipped; anything still untested after that is reported as such. A command
that would run a program by absolute path, or a login shell (`bash -l`), is rejected too: the
doctor's stubs are found through `PATH`, and such a command would bypass them.

`--unique` prints, instead of one entry per command, each allow line the denials need once,
most-needed first, with how many denied commands it accounts for, then any deny rule that refused
one (no allow line helps there). `--json` always carries the same list as `unique`.
A denied command that every allow rule already covers is listed under its own heading with the
likely cause: a file redirect, a path outside the worktree, or `rm`; Claude Code refuses those
regardless of the allow list, so the fix is to change the command, not the settings.

```
foreman -p mc doctor --unique
add to .foreman/settings.json allow:
  "Bash(acme list:*)"       3 commands
  "Bash(yarn compile:*)"    1 command
```

Exit code 0 when nothing is denied, untested or rejected; 1 otherwise; 2 when the session
itself could not run. `--json` prints the structured report. The probe loads the served
repository's `.claude/settings.json` like a builder does, and no MCP servers.

The daemon runs the same probe in the background at start and whenever `.foreman/settings.json`,
`doctor` or `checks` change in the clone, and shows the result as one line in `status`
and `next` and a banner on the page. The banner links to the page's Doctor tab, which shows
the run in full: the allow lines to add first, then every command with its verdict, source and
advice. The full report is kept at `~/.foreman/<name>/doctor/report.json`; a manual `foreman doctor`
never writes it, so the tab and the banner always describe the same daemon run. It never gates a claim. The run is logged to `sessions.log`
as role `doctor` and counts against the daily cap. The result survives a restart; a run cut short
by a stop is retried. While a run is in flight and the inputs change again, the earlier result is
discarded. A dry-run daemon never starts one. `doctor`, `checks` and the rest of `config.json`
are read at daemon start, so an edit there takes effect on the next restart; `settings.json` is
re-read every tick.

### Hooks

Four optional executables in `.foreman/hooks/`, any language, no rebuild. A missing hook is a
no-op; one that exists but is not executable is a logged no-op (`chmod +x` it). Each gets a
10-minute timeout, and its stdout and stderr are appended to
`~/.foreman/<name>/logs/hooks.log` — except `session-env`'s stdout, which is the secrets it exists
to inject and is never logged.

| Variable | Set for |
|---|---|
| `FOREMAN_INSTANCE`, `FOREMAN_STATE_DIR`, `FOREMAN_REPO_DIR` | all hooks |
| `FOREMAN_ROLE`, `FOREMAN_ISSUE`, `FOREMAN_PR`, `FOREMAN_WORKTREE`, `FOREMAN_ROUND` | session hooks (`FOREMAN_PR` is empty when there is none) |

| Hook | Runs | Contract |
|---|---|---|
| `preflight` | every tick, from `repoDir`, after the built-in checks | Exit 0: ok. Non-zero: the daemon parks and the last non-empty stderr line is the reason. Stdout lines starting `warn:` become preflight warnings. |
| `session-env` | once per dispatch, around every attempt of that session, from the worktree | Stdout `KEY=VALUE` lines enter the child's environment. Stdout lines starting `prompt:` are appended, in order, to the session prompt. A non-zero exit blocks the issue with the hook's stderr; the operator fixes the hook and unblocks. |
| `before-session` | after `session-env`, once per dispatch, around every attempt of that session, from the worktree | A non-zero exit blocks the issue with the hook's stderr; the operator fixes the hook and unblocks. |
| `after-session` | once per dispatch, from the worktree: after the last attempt exits, is killed, or the daemon is interrupted; and again before the next dispatch on the same worktree | The exit code is logged and never fatal. |

Debug one by hand against the instance's `repoDir`:

```bash
foreman -p widgets hooks run preflight
```

#### A worked example of each

`.foreman/hooks/preflight` — park the daemon when the database it needs is down, and warn (but
carry on) when the browser the validator wants is missing:

```bash
#!/usr/bin/env bash
set -euo pipefail

if ! docker info >/dev/null 2>&1; then
  echo "Docker is not responding; start OrbStack" >&2
  exit 1
fi

if ! docker compose -f "$FOREMAN_REPO_DIR/docker-compose.yml" up -d db >/dev/null 2>&1; then
  echo "could not start the db container" >&2
  exit 1
fi

if [ ! -d "$HOME/Library/Caches/ms-playwright" ]; then
  echo "warn: no Playwright browser installed; validator sessions will fail"
fi
```

`.foreman/hooks/session-env` — give the three roles that run the app their own ports, and tell the
session where to find it. Everything on stdout that is not a `prompt:` line must be `KEY=VALUE`:

```bash
#!/usr/bin/env bash
set -euo pipefail

case "${FOREMAN_ROLE:-}" in
  builder|reviewer|validator) ;;
  *) exit 0 ;;
esac

echo "WEB_PORT=8182"
echo "API_PORT=3105"
echo "DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55621/postgres"
echo "prompt: This session runs against an isolated stack: web http://localhost:8182, api http://localhost:3105."
echo "prompt: Never start the developer stack on 8082/3005; the owner is using it."
```

`.foreman/hooks/before-session` — rewrite a config file the session must not commit, and hide it
from `git add -A`:

```bash
#!/usr/bin/env bash
set -euo pipefail
[ "${FOREMAN_ROLE:-}" = "validator" ] || exit 0

"$FOREMAN_WORKTREE/scripts/isolate-ports.sh" "$FOREMAN_WORKTREE/config/app.toml"
git -C "$FOREMAN_WORKTREE" update-index --skip-worktree config/app.toml
```

`.foreman/hooks/after-session` — undo it, whatever happened to the child. This one must be
idempotent and must not fail the tick, hence the `|| true`:

```bash
#!/usr/bin/env bash
set -uo pipefail
[ -n "${FOREMAN_WORKTREE:-}" ] || exit 0

git -C "$FOREMAN_WORKTREE" update-index --no-skip-worktree config/app.toml 2>/dev/null || true
git -C "$FOREMAN_WORKTREE" checkout -- config/app.toml 2>/dev/null || true
```

## 6. Instances

An instance is a name. Its machine config and all of its state live under `~/.foreman/<name>/`:

```
~/.foreman/widgets/
  foreman.json        machine config (below)
  state.json          daemon state: the pid, the current session, the next tick
  sessions.log        one JSON line per finished session
  merges.log          one JSON line per merge
  notify.json         notification bookkeeping
  STOP                kill switch, present or absent
  logs/               foreman.log, hooks.log
  activity/           <sessionId>.jsonl live feeds
  artifacts/<pr>/     validator screenshots copied out of the worktree
  settings.json       generated per dispatch: base headless settings + .foreman/settings.json
  roles/<role>.md     generated per dispatch: base prompt + rules.md + roles/<role>.md
```

`foreman.json`, written by `add` and completed by `init`:

| Key | Required | Default |
|---|---|---|
| `repo` | yes | — (`owner/name`) |
| `project` | written by `init` | — |
| `host` | yes | this Mac's short hostname |
| `repoDir` | yes | — |
| `workDir` | no | `<repoDir>/.worktrees` |
| `model` | no | `opus` |
| `pollSeconds` | no | 300 |
| `maxSessionsPerDay` | no | 20 |
| `maxTurns` | no | 200 |
| `wallClockMinutes` | no | 90 |
| `stallMinutes` | no | 5 |
| `webPort` | no | first free port from 8090, chosen by `add` |
| `minGraphqlPoints` | no | 500 |
| `notify` | no | none (§7) |
| `webAuth` | no | none: the page is localhost-only |
| `webHosts` | no | none: the page is localhost-only |

`workDir` absent means worktrees live at `<repoDir>/.worktrees/<issue>`, so a checkout is
self-contained; add `.worktrees/` to the repository's `.gitignore`. `model` is always passed as
`--model`, so a session never inherits whatever the interactive `claude` default happens to be.
Effort is pinned the same way, as `--effort high`, and has no `foreman.json` key: any other level
is chosen for one task, with its `effort:<level>` label.

### Reaching the page from outside this Mac

The page listens on `127.0.0.1` and, by default, refuses any request whose `Host` is not
localhost. To reach it through a tunnel, set HTTP Basic credentials:

```json
"webAuth": { "user": "me", "password": "at least eight characters" }
```

With `webAuth` set, every route (the page itself included) demands those credentials, the `Host`
check is dropped, and `foreman stop`/`go`/`model`/`cap` send them too. Then
`ngrok http 8090` (or any tunnel that terminates TLS) exposes the page; the browser prompts once.
The password is a credential like the Slack webhook: it is never logged or served. Restart the
daemon after changing it.

To reach the page over a private network without credentials, list the names this Mac answers to
on that network:

```json
"webHosts": ["mini", "100.84.252.56"]
```

Each entry is a hostname or an IP literal. The page accepts every entry as a `Host` at
`webPort`, so `http://mini:8090` and `http://100.84.252.56:8090` both load it; an IPv6 literal is
written bare in the list and sent in brackets by the browser (`http://[fd7a::1]:8090`). IP literals
are also listened on, next to `127.0.0.1`, which is always bound. Hostnames are only matched against
`Host`; the daemon never resolves or binds them, so list the IP the name resolves to as well. An
address this Mac does not hold when the daemon starts (the network interface is down, say) logs a
warning and the page stays up on the others; restart the daemon once the interface is back. Each
bound address logs a `web page listening` line with its URL.

Anyone who can reach a listed address gets unauthenticated control of the page: stop, go, model,
cap, unblock and the owner actions. List only addresses on a private network you trust. With
`webAuth` also set, credentials replace the `Host` check as above, and `webHosts` only adds the
listen addresses. Restart the daemon after changing it.

### Which instance a command means

Every command that needs an instance resolves it in this order and stops at the first hit:

1. `-p <name>` / `--instance <name>`.
2. `$FOREMAN_INSTANCE`.
3. The current directory is inside a configured `repoDir` (or one of its worktrees) — so inside
   `~/Projects/widgets` you can just type `foreman status`.
4. Exactly one instance exists under `~/.foreman/`.
5. Otherwise it errors and lists the instances it found.

`$FOREMAN_CONFIG` is an escape hatch that points straight at a `foreman.json` outside the layout.

```bash
foreman list
# widgets          acme/widgets                     running  :8090
# sprockets        acme/sprockets                   stopped  :8091
```

### Several daemons on one Mac

Nothing is shared between instances: not `STOP`, not the daily cap, not `state.json`, not the
board cache. Two daemons against two repositories run side by side as long as their `webPort`s
differ — `add` picks the next free port from 8090 and refuses a port another instance already
holds. Give each one its own `launchd` agent (`foreman -p <name> launchd install`); the labels are
`com.apptreesoftware.foreman.<name>`, so they do not collide either.

They do share the Claude subscription and the GitHub GraphQL budget, so halve `maxSessionsPerDay`
and raise `pollSeconds` if you run several.

## 7. Kill switches and control

All of these work from any terminal on the Mac. Inside a configured `repoDir` you can drop `-p`.

- **See what it is doing:** `foreman -p widgets status` (add `--watch` for a live view, `--json`
  for the raw report). It reads `state.json`, which the daemon writes every tick, whenever a
  `claude -p` child starts or ends, and (throttled to every 2 s) as the child's stream-json output
  arrives: the `doing` line shows the last tool call and how long ago, turn and token counts, and
  the last thing the session said. `STALLED` appears after `stallMinutes` (default 5) without
  output — a long tool call counts as silence, so it can appear briefly on a healthy session. With
  no session running, the `now` line distinguishes four things: `parked · <reason>` (preflight
  fails every tick, so nothing happens until the condition clears), `between ticks · next <time>`,
  `ticking`, and `idle` — reserved for a tick that found nothing eligible. The `waiting` line
  lists what blocks a new claim — CI on a PR, a human label, a `Depends on` issue, another Mac's
  claim, the `STOP` file, the daily cap — ranked so a live blocker comes first. The `phase` line
  gives one line per open approved epic: tasks done of total, the spend and session count, and the
  median claim→merge time of the ones that merged.
- **Ask what the next tick would do:** `foreman -p widgets next`. The only subcommand that calls
  GitHub; it explains why each open PR is or is not mergeable, and it ignores the `STOP` file.
- **The page:** `foreman -p widgets page` opens `http://127.0.0.1:<webPort>`, served by the daemon
  while it runs and bound to localhost only. A sidebar names the instance and switches between
  five tabs, each reachable by its own URL fragment (`#dashboard`, `#needs-you`, `#waiting`,
  `#board`, `#session`):
  - **Dashboard** — the controls, a banner for every reason the foreman is not taking work (STOP,
    failed preflight, daily cap, paused phase, stalled session, orphaned child, unfinished
    bookkeeping), the running session, the in-flight pipeline (build → review → validate → CI →
    merge per issue) and the live event feed.
  - **Needs you** — every decision only the owner can make, grouped by the action: approve a
    plan, fix a plan PR that cannot merge, sign off a phase, ready to plan, unblock, answer or
    close. The sidebar badge counts them,
    Ready to plan excepted.
  - **Waiting on** — what the foreman is waiting for by itself: CI, review rounds, dependencies,
    another Mac's claim, the phase gate, and setup problems to fix on GitHub.
  - **Board** — every open issue, on the project board or not, grouped under its phase epic, with
    each epic's progress and Pause/Resume, and a model and an effort picker per issue.
  - **Session** — spend and sessions from `sessions.log` for today, 7 days, 30 days, the whole log
    or a custom range: a daily chart, spend by role, cost per task with each session's feed, and
    the daemon's model, daily cap, GitHub budget and tick.

  Each instance gets its own color theme so that several open tabs are easy to tell apart. The
  first start picks the theme the other instances on this Mac use least; the swatches in the
  sidebar footer change it (`POST /api/theme`, saved in `state.json`). Feeds live in
  `~/.foreman/<name>/activity/<sessionId>.jsonl` and hold tool names and one-line summaries only,
  never tool inputs or thinking. The Session tab reads `GET /api/sessions?from=&to=` (local dates,
  both optional).
- **Show the board as it is now:** the page's **Refresh project** button. It drops the cached
  board and wakes the loop, so a Status you set in the GitHub UI shows up within a tick rather
  than at the end of the poll interval. `foreman go` does the waking half only.
- **Stop now, resume later:** `foreman -p widgets stop`. Touches `STOP`, then `SIGTERM`s the
  daemon, which kills the `claude -p` child, posts `session <id> interrupted on <host>: stopped by
  operator` and exits. The claim stays open, so the next start resumes that session with
  `--resume`. `launchctl bootout` and Ctrl-C do the same.
- **Stop now and discard the session:** `foreman -p widgets abort`. The daemon posts `released by
  <host>: aborted by operator`, unassigns itself and moves a round-1 builder issue back to Ready.
  The worktree is left for reuse. If the daemon is already dead and `state.json` shows an
  unfinished claim, `abort` posts the release itself.
- **Start again:** `foreman -p widgets go` removes `STOP`, clears a usage-limit pause, and wakes the daemon, or `launchctl
  kickstart`s it, or prints the start command. `foreman -p widgets restart` stops and starts,
  clearing the `STOP` that `stop` left.
- **This Mac, next poll only:** `touch ~/.foreman/widgets/STOP`. Preflight fails on the next
  iteration and the daemon parks until the file is gone.
- **This phase, every Mac:** `gh issue edit <epic> --add-label foreman:pause`. No new claims are
  picked under that phase anywhere; in-flight sessions finish normally.
- **The planning backstop, every Mac:** the planner never runs on an epic without `agent-ready`,
  and never on a second epic while a drafted plan is waiting on the owner. Starting a phase is
  therefore always an explicit `gh issue edit <epic> --add-label agent-ready`.
- **Raise the daily cap:** `foreman -p widgets cap` prints the cap the next tick will enforce and
  where it came from; `foreman -p widgets cap 50` raises it; `cap default` hands control back to
  `foreman.json`. The cap is read per tick, so raising it un-parks a capped daemon immediately.
  The override survives a restart. The page's **Session** tab offers the same, confirm-first.
- **Change the model:** `foreman -p widgets model` prints what the next session will run as;
  `foreman -p widgets model sonnet` changes it. With the daemon running the change goes through
  the page, which owns `state.json`, and applies at the next dispatch — the session running now
  keeps its model, and no restart is needed. `model default` clears the override. Any model name
  is accepted, including a dated id; `models` in `config.json` is just the buttons.
- **Pin one task to a model:** a `model:<name>` label on the issue runs every session on it —
  builder, reviewer, validator, fix rounds — as that model, outranking both the live override and
  `foreman.json`. The label is the source of truth, so it works from `gh issue edit` too.
- **Change one task's effort:** every session runs at `high` effort. To run a task at a different
  level, give it a label: `foreman -p widgets effort xhigh --issue 12`, or use the issue's effort
  picker on the page's **Board** tab. This covers builder, reviewer, validator and fix
  rounds. The levels are Claude Code's own: `low`, `medium`, `high`, `xhigh`, `max`. Choosing
  `high` or `default` removes the label. There is no global effort setting.
  `foreman -p widgets effort` prints the default and every task with an effort label;
  `effort --issue 12` prints that task's effort. With the daemon running, a change goes through
  the page, which only accepts issues its Board tab lists. With no daemon, it edits the label on
  GitHub directly. A session already running keeps its effort; the issue's next session uses the
  new one. `gh issue edit 12 --add-label effort:max` works the same way.
- **Check whether the permissions would block a role:** `foreman -p widgets doctor` runs a short
  probe session against the composed settings and reports which declared and previously denied
  commands are allowed, denied or rejected, with the allow line to add (§5).
- **Owner gates, from the page:** the **Needs you** tab offers **Approve plan**, **Sign off** and
  **Start planning** on the epics waiting for them, and the **Board** tab's epic headers offer
  **Pause**/**Resume**. A phase review issue is shown on its epic's Sign off row. Each button
  confirms the exact label change and wakes the daemon. The same gates are just
  labels, so `gh issue edit <epic> --add-label <label>` is identical.
- **Issues waiting on you:** the **Needs you** tab lists every open non-epic issue labelled
  `needs-owner`, `decision` or `blocked`, oldest first, with how long each has waited. `foreman status` prints the same list.
  A `blocked` row has an **Unblock** button: it removes `blocked`, removes `reviewer:changes` and
  `validator:failed` from the issue's PR, sets Status **Ready** and comments
  `unblocked by owner via foreman@<host>` — fix whatever caused the block first, because nothing
  else about the issue changes.
- **Settled decisions unblock their task:** a builder's decision issue ends in
  `Blocks: #<issue>`. Close it as **completed** and, on its next tick, the foreman does what
  Unblock does to that issue and comments
  `decision #<d> settled: <answer> — unblocked by decision via foreman@<host>`, quoting the first
  comment that starts `Settled: ` from someone with write access to the repository (anyone
  else's is ignored). When there is none it comments
  `decision #<d> closed; read it before continuing (follow only: @<login>, …)`, naming the
  writers among the decision's author and commenters (`nobody — ask the owner` when there are
  none); the builder follows only what they wrote, and when that does not settle it opens a
  new decision linking this one and returns `blocked`. The builder trusts a `decision #<d> …`
  line only from the login that posted its own `session …` line, and acts only on the ones
  posted since the task's latest `blocked by …` line, so an Unblock is never undone by an old
  one. Write access is looked up once per person per tick, only on a tick that resumes
  something; if GitHub cannot answer (rate limit, outage) that task waits for the next tick,
  while a refusal that is not a rate limit counts as no write access and is logged as a token
  or configuration problem. Closing a decision as completed without a `Settled:` comment from
  someone with write access means: go with its recommendation. Close it as not planned to keep
  the task blocked; that wins over a completed
  one, so if any decision opened since the task was last unblocked was closed as not planned, the
  task stays blocked even when another decision for it was completed, however long ago the
  not-planned one was closed. It waits while another open decision still names the same task, or
  while a role session still holds a claim on the task; it ignores completed decisions closed
  more than about a week ago (the cutoff is a calendar date, so the window is 7–8 days) and any
  decision opened before the task was last unblocked. It writes those ledger lines
  first, then clears the PR's failing verdicts and sets Status Ready, and lifts the block last, so
  any failure leaves the task blocked with the answer recorded, ready for Unblock. Decisions
  written before this layout have no `Blocks:` line and still need Unblock.

  **Known gaps:** removing `blocked` by hand on GitHub, rather than through Unblock, writes no
  ledger line. In that case a settled decision from before can release a later, unrelated block.
  Two foremen on one repository can both unblock the same task, which writes duplicate ledger
  lines and is harmless. There is also a narrow window where another Mac unblocks a task between
  this Mac's builder session finishing and this Mac recording the builder's block; the task is
  then blocked again and needs Unblock.
- **Stop the launchd agent entirely:** `launchctl bootout gui/$(id -u)/com.apptreesoftware.foreman.widgets`,
  or `foreman -p widgets launchd uninstall`.

`foreman start` refuses when the daemon recorded in `state.json` is still alive (or launchd manages the
instance), and `status` warns
when the web port is held by a different process — the symptom of a stale daemon serving a frozen
page while a newer one does the work. A killed daemon (`kill -9`) does no bookkeeping: `status`
then shows `CRASHED` and, if the child is still alive, `ORPHAN child <pid>`; `stop` or `abort`
kills it.

### Notifications

Optional and off by default. Add a `notify` block to `~/.foreman/<name>/foreman.json`; both
channels are independent, so set either, both or neither.

```json
{
  "notify": {
    "slackWebhookUrl": "https://hooks.slack.com/services/T000/B000/xxxxxxxx",
    "macos": true
  }
}
```

- `slackWebhookUrl` — a Slack **incoming webhook**. Create one at <https://api.slack.com/apps> →
  your app (or **Create New App** → *From scratch*) → **Incoming Webhooks** → toggle on → **Add
  New Webhook to Workspace** → choose the channel or your own DM. That URL is a credential:
  `foreman.json` lives outside the repository, and the foreman never logs it, never puts it in a
  role prompt and never serves it on the page. Rotate it from the same Slack page if it leaks.
- `macos` — `true` shows a Notification Center banner via `osascript`, on whichever Mac the daemon
  runs on. The first banner may need permission for whatever runs the daemon (Terminal, or
  **System Settings → Notifications → Script Editor** for `launchd`).

Seven events, one line each, with the GitHub link:

| Event | Line |
|---|---|
| PR merged | `merged #<pr> → closes #<issue>: <title>` |
| Issue blocked | `blocked #<issue> <title> — <first line of the reason>` |
| Decision issue opened | `decision needed #<issue>: <title>` |
| Phase closed | `phase <epic> closed: <title> — review #<n>` |
| Plan drafted | `plan drafted for #<epic>: <title>` |
| Daemon parked | `foreman parked on <host>: <reason>` |
| Daemon resumed | `foreman resumed on <host> (was: <reason>)` |

A notification carries issue and PR numbers, titles and the foreman's own reason strings — never
tool inputs, session transcripts or the stderr excerpt that goes into a `blocked by foreman@…`
comment. Parked fires once per parked spell, not once per tick; decision issues are announced once
each, and enabling notifications on a repository that already has open ones seeds them silently
rather than replaying the backlog. That bookkeeping is `~/.foreman/<name>/notify.json` — delete it
to re-announce everything. A send that fails logs a `warn` line and is dropped; it never fails a
tick and is never retried. `--dry-run` notifies nothing.

## 8. Budget

Knobs in `~/.foreman/<name>/foreman.json`:

- `maxSessionsPerDay` — preflight refuses a new session once today's count, read from
  `sessions.log`, reaches this. "Today" is the **local** date, so the count clears at local
  midnight, and interrupted or aborted sessions still count. When the cap is what is holding the
  Mac, `status` and the page say `parked · daily session cap reached (N/N)` and the cap is
  changeable from there (§7).
- `maxTurns` — passed to `claude -p --max-turns`; a session that hits it without returning an
  outcome counts as a failed attempt and is retried, up to `limits.attempts`.
- `wallClockMinutes` — the dispatcher kills the child (`SIGTERM`, then `SIGKILL` after 30 s) if it
  runs longer than this.
- `stallMinutes` — minutes without a stream-json event before the page and `status` flag the
  session as stalled. Visibility only; nothing is killed.
- `minGraphqlPoints` — preflight refuses to start a tick when GitHub reports fewer GraphQL points
  left than this (default 500).

There is a second budget besides money: GitHub gives 5000 GraphQL points an hour, and `gh issue
list`, `gh pr list` and `gh project item-list` all spend it. The foreman stays inside it by reading
one issue at a time (`gh issue view`) instead of re-listing the repository, caching the board for
the length of a tick, reusing the tick's snapshot, and polling every `pollSeconds`. If it still
runs out, preflight parks the daemon with `GitHub GraphQL budget low: <n> points left, resets
<time>` until the window rolls over. Each tick samples the budget three times — the `rateLimit`
query is free — and breaks the spend down three ways: **reads** is the loop's own snapshot,
**session** is what the `claude -p` session it dispatched spent, and **elsewhere** is what was gone
before the tick started (another Mac, a second daemon, or a human at a terminal). Attribute before
optimising.

Per-session cost is posted in the `session … finished` issue comment and appended as one JSON line
per session to `~/.foreman/<name>/sessions.log`, which is also what the daily cap reads. Each line
carries `t`, `host`, `role`, `issue`, `sessionId`, `attempt`, `costUsd`, `outcome`, `model`,
`turns`, `durationMinutes`, `denials` and `subtype`, so models can be compared on cost, turns and
wall-clock rather than on cost alone:

```bash
jq -r '[.t, .role, .issue, .model, .costUsd, .durationMinutes] | @tsv' ~/.foreman/widgets/sessions.log
jq -s 'map(.costUsd) | add' ~/.foreman/widgets/sessions.log
```

A merge appends one line to `merges.log` (`issue`, `pr`, `host`, `claimedAt`, `mergedAt`). The
merged issue drops out of every later snapshot, so this is what keeps the phase cycle time on the
Board tab computable. Each `sessions.log` line also records the issue's `title`, so the Session
tab can name a task after it has closed. Both logs are local caches; losing them only empties those numbers.

## 9. Resume and multi-Mac

All durable state lives in GitHub. Local disk — the worktree, the transcript, `sessions.log` — is a
cache the foreman can lose without losing work, because every role checkpoints by pushing its
branch.

- **Same Mac, same session:** the foreman finds its own open claim and, if the local Claude Code
  transcript for that session id still exists, resumes with `--resume <id>` and a note to continue
  from the last Progress comment.
- **Same Mac, transcript gone:** a fresh session id is used instead, with a note to read the
  issue's Progress comments and `git log origin/<default>..HEAD` before continuing.
- **Different Mac, or after a crash:** an In Progress issue with no comment and no branch commit
  for `limits.staleHours` (2) may be reclaimed by any other foreman. It comments `reclaimed from
  <host> by <host> at <iso>` and starts a fresh session with the same instruction.
- **Two Macs claim the same issue in the same window:** both post a `claimed by …` comment before
  either sees the other's. Once both are visible the alphabetically first host keeps it and the
  others comment `released by <host>: conflict` and unassign — so pick `host` values with that in
  mind if it matters which Mac wins. Work is never lost, only not duplicated.
- **Change requests:** a reviewer or validator failure cycles a builder back for a fix round; after
  `limits.fixRounds` (2) failed rounds — a third change request — the issue is `blocked` instead of
  retried. Two things keep that cap from being hit for the wrong reasons: a fix round is scoped
  (round 2 and later may block only on prior findings still open, regressions in the delta, or a
  real safety issue; anything else becomes a follow-up issue), and a merge conflict is never a
  change request — an approved PR that conflicts gets a rebase round that does not count.
- **To unblock a task by hand:** fix or rebase the branch, push, remove `reviewer:changes` and
  `validator:failed` from the PR and `blocked` from the issue (or use the page's **Unblock** button). The fix-round counter
  stays where it was, so the next reviewer verdict must be an approval or the task is blocked
  again.

## 10. Troubleshooting

- **`preflight failed: gh token lacks the project scope`.** The daemon parks every tick until the
  token can read and write the board. Fix it with `gh auth refresh -s project,read:project`, then
  `foreman -p <name> go`. `foreman init` prints the same line rather than half-creating a board.
- **A hook is not doing what you expect.** Run it by hand against the instance's `repoDir`:
  `foreman -p <name> hooks run preflight`. Its stdout, its stderr and the hook's exit code are
  printed straight to your terminal, and the command exits with the hook's own code. When the
  daemon runs it instead, the same lines land in `~/.foreman/<name>/logs/hooks.log`. Check the
  hook is executable — one that exists without `chmod +x` is a logged no-op, not an error.
- **`"Ignoring N permissions.allow entries"` in a session log.** The worktree was not marked
  trusted in `~/.claude.json`. The foreman does that itself after creating a worktree, so this
  usually means the worktree was created or moved outside the normal flow — check `~/.claude.json`
  has a `projects` entry for the worktree path with `"hasTrustDialogAccepted": true`.
- **`error_max_turns` as the session subtype.** The role hit `--max-turns` before returning an
  outcome. Raise `maxTurns` if the role's work is legitimately long, or check for a loop in the
  session's feed on the page.
- **The daemon is idle and nothing is claimed.** `foreman -p <name> next` says why. The common
  causes are an epic with no `agent-ready`, a drafted plan with no `plan-approved`, a task whose
  body has no `Parent epic: #N` line (a hand-made issue is never claimed — use `foreman epic new`),
  a `Depends on` issue still open, or a phase held by `limits.blockedPerPhase`.
- **An approved, validated PR is never merged and `next` says `checks none`.** The repository has
  no workflow that runs on `pull_request`, so there is no green check to merge on and nothing will
  ever produce one. Add any CI workflow. `checks none` is not `checks failure`: it earns no rerun
  and no fix round either, so the PR simply sits there.
- **`approved plan file not on origin/<target>; retrying next tick`, for ever.** The plan PR really is
  not merged yet — its title is not `docs(plan): phase NN plan (#<epic>)`, so the foreman did not
  find it to merge — or the plan file's `NN` does not match the epic's `phase:N` label. The foreman
  looks for `<plans.dir>/<date>-phase-NN-plan.issues.json` where `NN` is that label, zero-padded;
  the planner is told the same rule, so a mismatch means the plan was hand-edited.
- **`loop iteration failed` with `…plan.issues.json: task K ("…") names {{task:J}}; the plan has
  N tasks`.** The approved plan names a task position it does not have, so the foreman refuses
  the whole plan before writing anything and every tick fails the same way. Fix the placeholder in
  the `.issues.json` on the target branch; the next tick applies the plan.
- **`~/.foreman/<name>/artifacts/<pr>/` is empty after a validation run.** The foreman only copies
  what the validator left in `<worktree>/.validation-artifacts/<pr>/`, and only on a
  `passed`/`failed` outcome — a session that died without an outcome archives nothing. Look for the
  `archived validation artifacts` line in `logs/foreman.log`. Role sessions cannot write to the
  artifacts directory themselves: in `--permission-mode dontAsk` a Bash command that creates a file
  outside the worktree is denied even though `mkdir` and `mv` are allowlisted.
- **A session's `gh` write was denied.** `gh api` is denied to role sessions by the base settings,
  as is a multi-line `--body`; the prompts tell every role to write the text to `.gh-body.md` and
  pass `--body-file`. If a role reports a denial in its notes, that is usually why.
- **A builder ends `blocked` with "permission denied" in its notes.** Run `foreman -p <name>
  doctor`: it lists every declared and previously denied command the current settings refuse,
  with the allow line to add. If the command contains `$VAR` or `$(…)`, no allow line helps —
  `dontAsk` refuses shell expansion; move it into a script under `tools/`. Denials for `> file`,
  globs beside a write command (quoted or not), `rm` and reads under `~/.claude/` are Claude Code's own checks and are covered by
  the ground rules; the fix is in the command, not the settings.
- **Two daemons fighting over a port.** `foreman list` shows each instance's port and whether its
  daemon is running; `foreman status` warns when the port is held by a different process. Pick a
  free port with `foreman add --web-port`, or stop the stale daemon.
- **Branch protection.** A private repository on GitHub's free plan cannot have branch protection
  rules, so the guards against an accidental direct push are the base deny rules (`gh pr merge*`,
  `git push origin <default>*`) applied to every headless session, plus the rule that only the
  foreman itself calls `gh pr merge`.

## 11. Release check

The manual test that a release works end to end, run against a throwaway repository. It exercises
`add`, `init`, `epic new`, the planner, approval, and one task from claim to merge.

```bash
gh repo create acme/foreman-sandbox --private --clone --add-readme
cd foreman-sandbox
mkdir -p docs && $EDITOR docs/sandbox.md      # two paragraphs describing something tiny
git add -A && git commit -m "docs: sandbox spec" && git push

foreman add sandbox --repo acme/foreman-sandbox --repo-dir "$PWD"
foreman -p sandbox init
```

A repository with no application needs a `.foreman/config.json` that says so, and `rules.md` that
tells the roles there is nothing to run, so the planner labels tasks `area:docs` and the validator
is skipped by label:

```bash
cat > .foreman/config.json <<'JSON'
{ "setup": null, "checks": ["true"], "validator": { "skipLabels": ["area:docs"] } }
JSON
cat > .foreman/rules.md <<'MD'
This is a sandbox repository with no application. There is nothing to run or serve; a validator
should confirm the acceptance criteria by reading the merged files. Label every task `area:docs`.
MD
```

It also needs a check to merge on, because nothing merges on `checks none`:

```bash
mkdir -p .github/workflows
cat > .github/workflows/ci.yml <<'YML'
name: ci
on:
  push:
    branches: [main]
  pull_request:
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: test -f docs/sandbox.md
YML
git add -A && git commit -m "chore: foreman config and a check to merge on" && git push
```

Then run the pipeline:

```bash
foreman -p sandbox epic new --title "Phase 1: sandbox" --phase 1 --spec docs/sandbox.md --agent-ready
foreman -p sandbox status
foreman -p sandbox run --once        # the planner claims the epic and drafts a plan PR
```

Expect `claimed by <host> … role=planner`, then a plan PR against the sandbox and the epic at
**In Review** with `needs-owner`. Approve the plan and let the loop merge the plan PR and apply it:

```bash
gh issue edit 1 --repo acme/foreman-sandbox --add-label plan-approved
foreman -p sandbox run --once        # merges the plan PR, then task issues at Ready, agent-ready
foreman -p sandbox run --once        # claims the first task for a builder
foreman -p sandbox start
foreman -p sandbox status --watch    # or: foreman -p sandbox logs -f
```

Watch one task go build → review (→ validate, unless skipped by label) → merge, then stop:

```bash
foreman -p sandbox stop
jq -r '[.role, .issue, .outcome, .costUsd] | @tsv' ~/.foreman/sandbox/sessions.log
```

A pass is: the task's PR merged, its issue closed at **Done**, a `merged by foreman@<host>` comment
on the issue, and a line in `sessions.log` per session. Letting it run on to the end of the phase
adds the phase-closer and its review issue, which is the last stage the pipeline has.

For scale: the check for `0.1.0` ran a three-task phase from `agent-ready` to a phase review issue
in 26 minutes of wall-clock over 8 sessions and $6.69 — planner $1.35, then a builder and a
reviewer per task, then the phase-closer, with the validator skipped by `area:docs`. Median
claim→merge was 12 minutes. The daily cap (20) is plenty.

## 12. Developing

```bash
git clone git@github.com:apptreesoftware/foreman.git
cd foreman
pnpm install
pnpm link --global          # `foreman` now runs this checkout's build
pnpm build && foreman help
```

`pnpm dev help` runs the CLI from source with `tsx`, without a build. The checks are the same ones
CI runs:

```bash
pnpm lint            # biome check .
pnpm typecheck       # tsc -p tsconfig.json
pnpm test            # vitest run
pnpm build           # tsc -p tsconfig.build.json → dist/
```

Every test is a unit test against sanitised fixtures (`acme/widgets`) and a fixture repository at
`test/fixtures/repo/.foreman/`; nothing in the suite touches the network, GitHub or a real
`claude`. `pnpm test -- src/hooks.test.ts` runs one file.

The package ships `dist/`, `roles/` and `settings/`; `roles/` and `settings/` are read at runtime
from one level above the running file, so they resolve the same from `src/` and from `dist/`.

### Releasing

A `v*` tag publishes. `.github/workflows/release.yml` installs, runs the four checks, asserts the
tag matches `package.json`'s `version`, and runs `npm publish`:

```bash
# bump "version" in package.json, commit, push, then:
git tag v0.1.1 && git push --tags
gh release create v0.1.1 --title "0.1.1" --notes "…"
```

There is no `NPM_TOKEN` secret. The workflow authenticates through **npm trusted publishing**:
`npm publish` exchanges the job's GitHub OIDC token for a short-lived publish credential, which is
why the job needs `id-token: write`. That needs npm 11.5 or newer, and `setup-node` installs
whatever npm Node 22 bundles (10.x), so the workflow runs `npm i -g npm@11` first.

Provenance attestations are off because npm only generates them for a public or internal
repository and this one is private; set `"provenance": true` in `publishConfig` if the repository
is ever made public.

Trusted publishing is configured per package on npmjs.com, and the package has to exist there
first, so the very first version is published by hand from a logged-in Mac:

```bash
pnpm lint && pnpm typecheck && pnpm test && pnpm build
npm publish --access public --otp=<code from your authenticator>
```

`--otp` because npm requires a second factor for a publish from a laptop.

**Owner action, once, after that first publish:** on
<https://www.npmjs.com/package/@apptreesoftware/foreman/access> → **Trusted publishing** → add a
GitHub Actions publisher with organization `apptreesoftware`, repository `foreman`, workflow
`release.yml`, environment blank. Until that is done the release job fails at `npm publish`, and
every version has to go out by hand.

## License

MIT.
