# Builder blockers — design (revised)

Date: 2026-12-08
Status: revised against `main` at `064d89c`; awaiting the owner's review. The package author sees it after that review (owner, 2026-12-08).
Issues: #17, #21, #22, #20, #19
Replaces: `2026-12-07-builder-blockers-design.md` on branch `spec/builder-blockers`, which was written against `3fc6176` and is stale.
Evidence: `docs/superpowers/specs/2026-12-07-mc-blocker-audit.md` (the audit of every blocked MC v2 session, 2026-11-20 to 2026-12-07).

## Why it was revised

Between 2026-12-07 and 2026-12-08 six changes merged that overlap the first design:

| Merged | What it does | Effect here |
|---|---|---|
| #24 `fix(roles)`: an ended turn ends the session | Under `claude -p --json-schema` a session that ends its turn to wait on background work returns its outcome at once. The ground rules now forbid it. Reproduced by the author on a toy run | This is the cause the first design called unknown for #19, and the trigger behind #22's mid-stream result. An unreviewed design of 2026-11-30 (`feat/continue-outcome`) had already found it |
| #26 `fix(roles)`: wait with a Monitor | A wait recipe that `dontAsk` allows; "the last outcome you return is the one the foreman reads" | Sessions may now legitimately emit more than one `result` line. Foreman must act on the last one, at process exit, and on nothing earlier (§3) |
| #28 `feat(init)`: after-session sweep | A scaffolded `after-session` hook stops every process whose working directory is inside the session's worktree, except itself and `claude` | Replaces the first design's "stop the leftover listener" step (§2). It does not stop an orphaned `claude`, so §3's guard is still needed |
| #23, #16 | `tee` allowed; plugin and skill files readable | Remove two audit causes outright |
| #27, #29 | Status page work | No overlap |

What the audit still shows as unaddressed: owner prerequisites found mid-task (9 blocked sessions), tunnel and port (4), duplicate sessions (3), planner runs lost before drafting (2 of the 6 cut-offs). Cut-offs proper (the other 4) may now be fixed; that is measured, not assumed (§5).

## Outcome

A second served repository (FAMIS) starts beside MC on one Mac and no session starts where foreman could have seen it cannot succeed: an owner prerequisite still open, a tunnel that is down, a port another instance declares, a live session already in the worktree. A planner that is stopped after its research loses nothing.

## Decisions

| Question | Decision |
|---|---|
| Scope and order | §1 prerequisites hold (#17), §2 endpoint check (#21), §3 live-session guard (#22), §4 two-stage planner (#20). §5 the `continue` outcome (#19) is held behind a measurement. One PR per section |
| Why this order | §1 and §2 overlap nothing merged and FAMIS's setup needs both. §3 is a safety net whose trigger is probably already fixed. §4 is independent |
| #21 | No lease. One URL and one port per served repository; foreman checks, never locks, never starts or repoints a tunnel. Owner, 2026-12-07 |
| #17 `check` command | Deferred after review; see §1 |
| #19 | Not built now. If the measurement in §5 says it is needed, it is built from the 2026-11-30 design, not from a new one |
| Verification | Automated tests only. No deliberate restart of a serving daemon (owner, 2026-12-08) |
| Review | Owner first; the package author after the owner's review |
| Fixed process | §1 adds a label and an issue-body line (and no comment format, now that checks are deferred); §4 adds an outcome (`researched`); §5, if built, adds an outcome (`continue`) and a ledger line. Each PR description names its change to what `CLAUDE.md` calls fixed |
| Naming | The config block is `endpoint`: nothing in `src/`, `roles/` or `settings/` names a product. Every addition to `.foreman/config.json` and to the plan file is optional and defaults to today's behaviour |

## 1. Owner prerequisites hold the phase (#17)

**Plan file.** `<plan>.issues.json` gains an optional top-level array beside `epic` and `tasks`:

```json
"prerequisites": [
  { "title": "Test-user credentials file in the clone",
    "body": "agent-tests/credentials.yaml with the four test logins." }
]
```

The planner prompt asks for the list by kind: credential files, env and secret keys on the test apps, accounts and test users, external services, CLI minimum version, tunnel and port, owner-only infrastructure, test data that must exist.

**`apply_plan`.** Prerequisites are filed before any task is given `agent-ready`, so a half-failed apply can never leave a task ready with its prerequisites unfiled. Each entry becomes an issue: title as given, labels `needs-owner` and a new label `prerequisite`, body ending with the line `Prerequisite for: #<epic>`, on the board at Backlog. Idempotent: an entry whose title already exists under that epic is not filed again.

**The hold.** While any open issue carries `Prerequisite for: #<epic>`, no task of that epic is a candidate (`buildCandidates`). Waiting lists each by issue number; the owner closes the issue on GitHub. There is no one-click close on the status page in this change. An epic with none, or with all closed, behaves as today.

**Checks: deferred (owner, 2026-12-09).** An earlier version of this section let an entry carry a `check` command that foreman ran each tick, closing the issue on exit 0. It was built, reviewed and removed. The command was read from the plan file as it stands on the target branch, and a task PR that edits that file is reviewed and merged with no owner step, so foreman could run a command the owner never approved, outside the headless allow and deny lists. The review also found that a timed-out check leaves child processes behind, that slow checks delay every other action of the tick, and that a failure's output would be posted to the issue. Checks are to be designed separately, with the command pinned to what the owner approved. Until then the owner closes each prerequisite issue, and foreman runs no command for one.

**Acceptance.**
- A plan with N prerequisites files N `needs-owner` + `prerequisite` issues and dispatches no builder for that epic until all are closed.
- `foreman status` and the web Waiting section list open prerequisites.
- A plan with none behaves as today.

## 2. A live endpoint per repository (#21)

Roles start and stop the application themselves inside a session, so the port is normally empty when foreman checks. The check asks whether an application started now would be reachable.

**Config.** `.foreman/config.json` gains an optional block:

```json
"endpoint": { "url": "https://app.example.dev", "port": 3101, "roles": ["builder", "validator"],
              "offline": { "header": "x-tunnel-error", "value": "OFFLINE" } }
```

`url` and `port` are required when the block is present; `roles` defaults to builder and validator and may also name reviewer (the planner and phase-closer do not start through a claim, so a hold on them could not be honoured). `offline` is how the tunnel provider answers for an address with no tunnel behind it: real responses showed that such an address and an application's own 404 differ only by a provider header, and the source names no product, so the header and value are configured. Without it only a connection that never answers counts as offline. The URL and port are given to the session in one prompt line beside the worktree line.

**Checks before dispatching a role in `endpoint.roles`.**
1. *Tunnel is up.* One GET to `url`. Any answer from the tunnel, including a bad-gateway answer because nothing listens yet, passes. The provider's endpoint-offline answer, a DNS failure or a timeout fails. How the provider's offline answer differs from a bad-gateway answer is captured from real responses in the plan's first task and kept as a fixture; it is not inferred.
2. *Port is free or ours.* Nothing listens on `port`, or the listener's working directory is inside one of this instance's worktrees (any of them: the check runs before an issue is chosen). A listener owned by another user is not visible without privileges and reads as free.

A failed check is a wait, not a session: Waiting shows `tunnel offline: <url>` or `port <n> held by pid <p> (<cwd>)`. Stopping a leftover listener is the `after-session` hook's job (#28), not foreman's.

**Two instances.** At daemon start, foreman reads the `endpoint` block of every other instance on the machine. While two declare the same host or the same port, each keeps running and holds the roles that need the endpoint, with the clash shown under Waiting. It does not exit: that would loop under the service manager, and a clash one repository introduces would stop a healthy neighbour at its next restart. `foreman doctor`'s report is unchanged.

**While roles wait** the daemon keeps polling at its normal interval instead of backing off, so a restored tunnel is noticed at the next tick.

**Acceptance.**
- Two instances with distinct endpoints run builder sessions at the same time.
- With the tunnel down a builder task waits and no session starts; it dispatches at the first tick after the tunnel returns.
- Two instances declaring one host or one port each hold the roles that need the endpoint, with both instance names in the Waiting reason.
- A repository with no `endpoint` block behaves as today.

## 3. No second session in a live worktree (#22)

**What the record shows** (instance `mc-v2`, MC#687, 2026-12-01 UTC): `resume` at 23:27:55; `session finished … turns=13` logged at 23:28:58; 84 further tool events on the same session's feed until 00:12; `claim#689` at 23:29:15; the `claude -p … --session-id` child still alive at 00:18, fifty minutes old. So foreman treated a session as finished and freed its slot while the child process was alive.

**What is now known.** A `result` line mid-stream is expected behaviour (#24, #26): a session that ends a turn returns an outcome, can be woken, and returns again. `lastResultLine` already reads from the end, and `realSpawn` resolves only on the child's `close` or `error` event, so by the code as written an early `result` line cannot end a session. How the spawn resolved with its child alive is **not known**. Candidates, none tested: the child's `error` event (which resolves without stopping the child); a launcher process that exits while a descendant holds the pipe; two daemon processes on one instance.

**Diagnosis (first task).** `realSpawn` logs which event resolved it, the exit code, the signal, the pid and whether stdout had ended. Fake `claude` scripts on `PATH` under vitest: one that emits a `result` line and keeps running; one that forks a child holding stdout and exits; one that makes the spawn emit `error` after start. Search the instance's logs for a daemon restart or a second daemon around the three occurrences. Exit: a failing test that reproduces the record, or a written statement of what was tried.

**The guard (holds whatever the cause).**
- Before `runRole` for any role that runs in a worktree, list processes whose command line carries `--session-id <id>` for any session id the ledger or `state.json` names for that issue. One `ps` call per dispatch, parsed in a pure function with recorded fixtures.
- A live process turns the action into a wait: no session starts, the claim is kept, the issue stays In Progress, Waiting shows `live session in worktree (pid N, started HH:MM)`. Foreman does not kill it. When the pid is gone the next tick proceeds as today.
- `realSpawn` stops the child (SIGTERM, then SIGKILL after `KILL_GRACE_MS`) before it resolves on `error`.
- `state.json` `current` is cleared only when its pid is gone; `foreman status` shows a recorded result with a live pid as `finishing (pid N)`.
- The outcome applied is the last `result` line at process exit. Nothing is applied while the process is alive.

**Root-cause fix.** Written after the diagnosis names the cause, as its own PR with the reproducing test.

**Acceptance.**
- With a fixture process alive for an issue's session, `resume` and `dispatch` for that issue produce a wait and no spawn; when the process exits the next tick dispatches.
- A spawn that resolves through `error` leaves no child process.
- A session that emits two `result` lines has the second applied and the first ignored.
- `foreman status` never shows a slot as free while a session process for it is alive.

## 4. Two-stage planner (#20)

- **Research stage.** The planner writes `<plans.dir>/<date>-phase-NN-research.md` (facts about the code, facts about the tools, open questions, and the prerequisites list of §1 in draft), commits it to the plan branch and returns a new outcome `researched`.
- **Draft stage.** A second session starts from that file; its prompt says the research is there and is not to be re-derived. It produces the plan, the `.issues.json` and the PR as today.
- Each stage has its own wall clock. A draft stopped early resumes from the research file.
- The research file stays with the plan; the reviewer and phase-closer may cite it.

Acceptance: a planner stopped after research leaves a committed research file and the rerun starts at the draft stage. The draft-stage cost is measured on the first epic planned this way and recorded on #20; no target is set before that.

## 5. The `continue` outcome (#19): measure first

#24 and #26 address the cause the 2026-11-30 design identified. Whether sessions still stop early with work in flight is measured before anything is built.

- **Measure.** For every role session of the served instances from 2026-12-08 for seven days: outcome `blocked` whose notes say the session returned before its work finished, or whose transcript carries the structured-output prompt followed by a `blocked` return. The audit's method (section 3 of the audit file) is reused.
- **Decide.** Zero or one such session: #19 is closed as fixed by #24 and #26. Two or more: `continue` is built from `docs/superpowers/specs/2026-11-30-continue-outcome-design.md` (branch `feat/continue-outcome`), reviewed by the owner first.
- §4's research stage does not depend on `continue`.

## Testing

Vitest, no network, as the package's other tests. New pure functions with recorded fixtures: the prerequisite grammar and the hold in `buildCandidates` (§1); the tunnel-answer classifier, the port-listener parser and the cross-instance clash check (§2); the `ps` parser and the two-result case (§3). The fake `claude` scripts of §3 stay as fixtures. The fixture repository gains an `endpoint` block and a plan with prerequisites. No test restarts or interrupts a serving daemon.

## Rollout

The global `foreman` on this Mac is linked to this clone, so `pnpm build` changes what every instance runs at its next start. Each PR is built, and each daemon restarted by the owner at a moment it is idle.

## Out of scope

A tunnel lease; starting or managing tunnels; stopping leftover processes (the `after-session` hook, #28); wait recipes and turn-ending rules (#24, #26); CLI and SDK gaps; anything in a served repository's `.foreman/` (allow lists, house rules, helper scripts); #18's settings preset, #5 and #2.
