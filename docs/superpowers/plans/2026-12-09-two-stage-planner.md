# Two-Stage Planner Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A planner commits its research before drafting, so a planner stopped after research loses nothing and the next planner session starts at the draft (issue #20; design `docs/superpowers/specs/2026-12-08-builder-blockers-design.md` §4, PR #30).

**Architecture:** A new outcome `researched`. The first planner session for an epic is told it is in the research stage: it writes `<plans.dir>/<date>-phase-NN-research.md`, commits and pushes it on the epic's branch, and returns `researched`. Foreman records the session as usual and leaves the epic In Progress; the next tick plans the epic again, and because the ledger's latest planner result is `researched`, the new session is told it is in the draft stage and to start from the research file. Nothing new is stored: the stage is read from the epic's own ledger.

**Tech Stack:** TypeScript (ESM), Zod, Vitest, Biome.

**Facts this rests on (read 2026-12-09):** the planner runs through `execute` case `"plan"` in `src/loop.ts` → `runRole` with `notes`; `buildPrompt` writes `notes` as "Notes from the previous step"; the epic's worktree is `join(cfg.workDir, String(epic))` on branch `branchFor(epic, title)` and is reused between sessions (removed only at merge, and re-created from `origin/<branch>` when the branch was pushed), so a pushed research file is there for the next session; every session posts `fmt.session(id, host, role, attempt)` and `fmt.finished(id, host, outcome, …)` on the issue (`src/ledger.ts`); `nextUnplannedEpic` (`src/phase.ts`) keeps choosing an `agent-ready` epic that is not `needs-owner` and not In Review.

**Before starting:** work in `/Users/coreys/apptree/upgrade/wt-foreman-planner` (branch `feat/two-stage-planner`, from `origin/main`). `pnpm install --frozen-lockfile` once. One test file: `pnpm exec vitest run <file>`. Every commit leaves `pnpm lint && pnpm typecheck && pnpm test` green (16 pre-existing lint warnings; add none). `pnpm exec biome check --write` on changed files before each commit. Never amend or rebase. Commit trailer, after a blank line: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`

---

### Task 1: The `researched` outcome

**Files:** `src/dispatch.ts` (`OUTCOME_KINDS`), and every place an exhaustive switch or map over outcomes requires a case (find them: `grep -rn "plan_drafted" src`; `src/notify.ts`, `src/session-history.ts`, `src/web.html` are candidates).

- [ ] Test first in `src/dispatch.test.ts`: `OutcomeSchema.parse({ outcome: "researched", pr: null, notes: "x" })` succeeds and `OUTCOME_JSON_SCHEMA.properties.outcome.enum` contains `"researched"`. Add `"researched"` after `"plan_drafted"`. Where a switch over outcomes is exhaustive, `researched` sends no notification and is shown like `plan_drafted` but labelled "researched". Commit `feat(dispatch): a researched outcome for the planner's first stage (#20)`.

### Task 2: Which stage an epic is in

**Files:** `src/ledger.ts`, `src/ledger.test.ts`.

- [ ] Tests for `plannerStage(comments): { stage: "research" } | { stage: "draft"; sessionId: string }`:
  - no planner session → research;
  - a planner session (line `fmt.session(id, host, "planner", 1)`) finished with `outcome=researched` → draft, with that id;
  - researched, then a later planner session finished `outcome=blocked` → still draft (a draft stage cut short keeps the research);
  - researched, then a later planner session finished `outcome=plan_drafted` → research (a re-plan after a drafted plan starts over, as today);
  - a builder or phase-closer session that finished `researched` does not count (roles come from the matching `session <id> on … role=` line);
  - comments in any order are sorted by `createdAt` first.
- [ ] Implement by pairing each `finished` line with the role from its session line. Use the comment grammar `fmt` already defines; add a parser for the finished line next to the existing ones if there is none. Commit `feat(ledger): plannerStage reads whether an epic's research is done (#20)`.

### Task 3: The daemon tells the planner its stage and holds the draft to it

**Files:** `src/loop.ts` (`execute` case `"plan"`, the outcome switch, `RunRole` if a field is needed), `src/loop.test.ts`.

- [ ] In case `"plan"`, for the planner only (not `phase_close`), compute `plannerStage(issue.comments)` and pass `notes`:
  - research: `Stage: research. Write the research file and return researched. Do not write the plan or open a PR in this session.`
  - draft: `Stage: draft. The research stage finished in session <id>. Read the newest <plans.dir>/*-phase-NN-research.md on this branch and build the plan from it; do not re-derive what it already records.` (`<plans.dir>` from `ctx.repo.plans.dir`; `NN` from the existing `planPhaseNumber` helper.)
- [ ] Carry the stage to the outcome handling (a `stage?: "research" | "draft"` field on `RunRole`, set only for the planner). In the outcome switch add:
  - `researched` in the research stage: nothing beyond the generic `finished` ledger line; the epic stays assigned and In Progress. No notification.
  - `researched` in the draft stage, or from any role other than the planner: handled exactly as `blocked` with the note `returned researched outside the research stage`.
- [ ] `runOnce`/`execute` tests (copy the plumbing of the existing `"plan"` tests in `src/loop.test.ts`): a fresh epic gets the research note in the spawned prompt; after a ledger with a researched planner session, the next plan action gets the draft note naming the session id; a `researched` result in the research stage adds no `blocked` label and no `needs-owner`; in the draft stage it blocks. Commit `feat(loop): the planner runs in two stages, research then draft (#20)`.

### Task 4: The planner prompt

**Files:** `roles/planner.md`, `src/roles.test.ts`.

- [ ] Rewrite the role in two stages, keeping every existing rule, file name and schema exactly:
  - Opening: `The foreman tells you your stage in "Notes from the previous step". With no stage named, you are in the research stage.`
  - **Research stage:** today's step 1 (epic, spec, `AGENTS.md`, previous plan, a closed unmerged plan PR) plus: write `{{plansDir}}/<today>-phase-NN-research.md` with sections `## Facts about the code`, `## Facts about the tools`, `## What the spec leaves open`, `## Prerequisites (draft)`; commit it on the given branch, `git push -u origin <branch>`, and return `researched` with the file's path in `notes`. Do not write the plan, the `.issues.json` or a PR.
  - **Draft stage:** read the newest research file named in the notes; today's steps 2 to 6 unchanged (assumptions, writing-plans, `.issues.json` with `prerequisites`, PR, `plan_drafted`). The research file stays in the PR.
  - Keep the final "Never label … never merge …" paragraph.
- [ ] `src/roles.test.ts`: the planner prompt contains `Research stage`, `Draft stage`, `researched`, `-phase-NN-research.md` and still contains `plan_drafted` and `"prerequisites"`. Commit `docs(roles): the planner prompt in two stages (#20)`.

### Task 5: Document

- [ ] README: where planning is described (find `plan_drafted` or `docs(plan): phase NN plan`), add a short paragraph: the planner runs in two sessions; the first commits a research file and returns `researched`; the second drafts from it; a planner stopped after research restarts at the draft; the research file is part of the plan PR. Run `pnpm lint && pnpm typecheck && pnpm test`. Commit `docs(planner): two stages, and what a stopped planner keeps (#20)`. Do not push; the controller opens the PR.
