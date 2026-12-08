# MC v2 rebuild — why foreman sessions blocked or were slowed (audit, 2026-12-07)

Scope: foreman instance `mc-v2`, repo `apptreesoftware/maintenanceconnection-r7` (branch `v2`), sessions 2026-11-20 to 2026-12-07 (dates below are UTC, as logged). Read-only audit; nothing was changed.

## 0. Headlines

- **53 blocked sessions, 29 issues, $238.51 of $622.15** — reconciles exactly with the quick count.
- **The 1,710 "denials" figure is inflated.** 985 of them come from 28 `doctor` probe sessions, which replay old denied commands on purpose. Real role sessions recorded **725 denials across 183 sessions** (builder 423, validator 204, reviewer 79, planner 15, phase-closer 4). *Verified from `sessions.log`.*
- **Only 8 of 53 blocks (15%, $19) were primarily a permission denial**, all but one before 2026-11-25. Denials are mostly a *slow-down* cost, not a *block* cost.
- **Ranked by money:** CLI gaps/bugs $63.81 (10 sessions), baseline-rule owner rulings $47.83 (7), foreman cut-offs + duplicates $31.63 (9), tunnel/port $24.10 (4), permissions $19.14 (8), owner prerequisites $17.99 (9).
- **By where it could have been stopped:** 21 sessions ($61) by setup done before the daemon started; 7 ($48) by one standing house rule; 9 ($32) by foreman code changes already ticketed (foreman #19, #20, #22); 11 ($69) only by CLI/SDK fixes outside the team; 2 ($14) not preventable. The remaining 3 ($14) are test-data/suite stability.
- **Since 2026-12-01 the mix has changed:** 23 blocks ($147.86); 9 are CLI gaps/bugs, 5 foreman defects, 2 baseline rulings, 2 suite failures, 2 real decisions, and only one each of permission, prerequisite and tunnel.

## 1. Every blocked session

Category codes: PERM permission; PREREQ owner prerequisite; TUNNEL tunnel/port; CLI CLI gap or harness bug; RATCHET owner ruling forced by the "never raise a baseline count" rule; CUTOFF session forced to return; DUP duplicate session; TESTDATA test data / flaky suite; DECISION real product decision; UPSTREAM SDK/platform gap; PLAN plan/task defect. A code in brackets is a contributing cause, **my inference** from the same note. The primary code and reason are **verified**: each is taken from the session's own return note (the `StructuredOutput` call in its Claude Code transcript), which foreman also posted as the linked ledger comment.

| # | Date (UTC) | Role | Issue | Cost | Category | Reason in plain words | Evidence |
|---|---|---|---|---|---|---|---|
| 1 | 2026-11-20 | validator | #612 | $0.64 | PERM | Validator was not allowed to run the drift-check test script (`sh tools/drift/check.test.sh`). | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/612#issuecomment-7051330806) · `ad8d67c2` |
| 2 | 2026-11-20 | builder | #606 | $1.08 | PERM (+PREREQ) | Log-check script, a gcloud probe and the Sentry lookup were all denied; gcloud is also not installed for the session, so the owner had to run the 90-day log check. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/606#issuecomment-7051386168) · `3e143f1b` |
| 3 | 2026-11-20 | builder | #604 | $3.82 | PERM | Writing the project `.npmrc` was denied; the owner had to commit a one-line file. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/604#issuecomment-7052650864) · `4cb12d81` |
| 4 | 2026-11-23 | builder | #608 | $1.54 | PREREQ | No database URL (.env) in the worktree, so the live r7-db check could not run. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/608#issuecomment-7089071669) · `d9a80195` |
| 5 | 2026-11-23 | validator | #613 | $0.86 | PERM | Every `apptree` command was denied to the validator, so the live parity self-test could not run. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/613#issuecomment-7089438887) · `3329c363` |
| 6 | 2026-11-23 | builder | #611 | $2.29 | PERM | `apptree contract emit / validate / --version / docs cli` were not on the allow list; the Tier-1 gate files could not be produced. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/611#issuecomment-7110597055) · `61c392d4` |
| 7 | 2026-11-23 | builder | #613 | $0.88 | PREREQ | No test-user password file (agent-tests/credentials.yaml) in the worktree; persona login impossible. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/613#issuecomment-7111203888) · `0d2e2332` |
| 8 | 2026-11-23 | validator | #609 | $1.00 | PREREQ (+PERM) | No .env with the test app's API secret in the worktree; the read-only apptree lookups that could have confirmed it were denied. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/609#issuecomment-7113887848) · `14ce76c3` |
| 9 | 2026-11-23 | validator | #609 | $1.68 | PREREQ | The test app had no MC stage super-user credentials in its app env, so no live read could return rows. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/609#issuecomment-7116007200) · `15479fec` |
| 10 | 2026-11-24 | builder | #614 | $8.07 | PREREQ | Test-user credentials file did not exist anywhere on the machine (decision #637). | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/614#issuecomment-7118276180) · `6df923aa` |
| 11 | 2026-11-24 | builder | #614 | $3.44 | TUNNEL | Shared tunnel did not reach the MC connector (no tunnel process; domain serving FAMIS). | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/614#issuecomment-7118695229) · `32e96358` |
| 12 | 2026-11-24 | builder | #614 | $1.07 | TUNNEL | Same tunnel problem again, 4 minutes after the owner pressed Unblock without the tunnel being fixed. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/614#issuecomment-7118759154) · `e2a7ec8b` |
| 13 | 2026-11-24 | builder | #615 | $1.82 | PERM (+PLAN) | Builder could not read the skill reference, check the app secret, or publish (all denied); the task also assumed a YAML secret-reference syntax that does not exist (decision #640). | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/615#issuecomment-7119309701) · `b2a28027` |
| 14 | 2026-11-24 | builder | #615 | $1.85 | PREREQ | Six env/secret keys were unset on the test app, so publish preflight refused (decision #641). | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/615#issuecomment-7120026739) · `e0a73036` |
| 15 | 2026-11-24 | builder | #615 | $1.16 | RATCHET (+CLI) | CLI publish gate refuses any project with errors; three inherited v1 YAML errors blocked the first publish (decision #642). | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/615#issuecomment-7120647380) · `5e5c633f` |
| 16 | 2026-11-24 | builder | #615 | $0.84 | RATCHET | Two house rules collided (never raise a baseline count vs no tenant-overlay change before P7) over one inherited overlay key (decision #644). | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/615#issuecomment-7121766555) · `f8825af6` |
| 17 | 2026-11-24 | builder | #617 | $1.64 | PREREQ | Cloud prerequisites missing: Secret Manager API not enabled, two secrets and a repo secret not created. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/617#issuecomment-7122355004) · `a867f43b` |
| 18 | 2026-11-24 | validator | #617 | $0.97 | PREREQ (+PERM) | No test-user credentials for the cloud copy, gcloud not installed, and apptree/curl denied to the validator; one criterion not provable. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/617#issuecomment-7140461916) · `362ea054` |
| 19 | 2026-11-24 | planner | #590 | $4.05 | CUTOFF | Planner was forced to return after research and before writing the P1 plan; nothing was drafted. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/590#issuecomment-7141353872) · `29f8b702` |
| 20 | 2026-11-24 | builder | #648 | $6.17 | RATCHET | Adding the first lists made the validator report 299 errors for lists not built yet; raising the baseline needs an owner ruling (decision #659). | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/648#issuecomment-7142096444) · `f675390e` |
| 21 | 2026-11-24 | builder | #648 | $5.30 | UPSTREAM (+PERM) | The connector SDK cannot register an integer list column (apptree_7#729); v1 has 27 of them. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/648#issuecomment-7144138502) · `9e1496dd` |
| 22 | 2026-11-24 | builder | #656 | $6.19 | PERM | `apptree drive list-search` existed but was not on the allow list; live search proof could not run. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/656#issuecomment-7146100437) · `697c5f9c` |
| 23 | 2026-11-24 | builder | #655 | $2.58 | TESTDATA | Test copies have no list-config row for save_searches, so read parity cannot be proven (decision #666). | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/655#issuecomment-7146223148) · `18804d4b` |
| 24 | 2026-11-25 | builder | #653 | $8.96 | RATCHET | YAML reads fields v1 never served; leaving them out trips the Tier-1 ratchet, adding them breaks parity (decision #669). | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/653#issuecomment-7148964967) · `8003ddfd` |
| 25 | 2026-11-25 | builder | #652 | $6.63 | RATCHET | Same question for the vendors picker sort column (decision #671). | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/652#issuecomment-7150206598) · `2bde92b7` |
| 26 | 2026-11-25 | builder | #657 | $0.39 | CLI (+PLAN) | CLI could export at most 200 list rows (apptree_7#689); the task was dispatched while that known blocker was still open. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/657#issuecomment-7152519672) · `1a9c2f7c` |
| 27 | 2026-11-25 | builder | #657 | $2.03 | CUTOFF | Session was forced to return while the long live parity run was still going. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/657#issuecomment-7175243638) · `ee5f4936` |
| 28 | 2026-11-30 | builder | #657 | $2.12 | TUNNEL | Tunnel returned ngrok 404; the platform could not reach the MC connector. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/657#issuecomment-7286986851) · `730d5055` |
| 29 | 2026-11-30 | builder | #657 | $1.03 | CUTOFF (+PERM) | Forced to return again mid-run; the tunnel check (curl) had also been denied. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/657#issuecomment-7287950421) · `b737c2b7` |
| 30 | 2026-11-30 | planner | #591 | $10.53 | CUTOFF | Planner was forced to return before drafting the P2 plan; research salvaged into a comment. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/591#issuecomment-7293918364) · `bf2ffa50` |
| 31 | 2026-12-01 | builder | #684 | $17.48 | TUNNEL | Port 3102 and the tunnel were held by another MC connector left running by an earlier session. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/684#issuecomment-7296039515) · `cc0bc882` |
| 32 | 2026-12-01 | validator | #684 | $2.44 | PERM | Validator was not allowed to run `apptree test suite`; the scenario-suite criterion was unproven. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/684#issuecomment-7321198032) · `ceea3f5a` |
| 33 | 2026-12-01 | builder | #686 | $12.86 | RATCHET | New collections let the validator see 31 (+48 in a dead file) inherited v1 binding findings; baseline change needs a ruling (decision #702). | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/686#issuecomment-7326413548) · `d65db073` |
| 34 | 2026-12-01 | builder | #687 | $3.36 | DUP | Two builders were running in the same worktree for #687; this one stood down. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/687#issuecomment-7326594208) · `15646be3` |
| 35 | 2026-12-01 | builder | #687 | $11.20 | RATCHET (+CLI) | Validator falsely reports 56 findings on the search forms (CLI bug apptree_7#734); raising the baseline needs a ruling (decision #703). | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/687#issuecomment-7327069861) · `15646be3` |
| 36 | 2026-12-01 | builder | #687 | $0.52 | DUP | Second time that day two builders were started on #687; this one stood down. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/687#issuecomment-7329400240) · `2d397a04` |
| 37 | 2026-12-01 | builder | #689 | $13.12 | CLI (+CUTOFF) | CLI cannot fire a section load on forms with no data source (DRIVE.NO_DATASOURCE); port/tunnel also held by #687's connector. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/689#issuecomment-7329817230) · `aeea1df5` |
| 38 | 2026-12-02 | validator | #687 | $1.65 | DUP | Two validators drove the same live searches in one worktree; this one stood down. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/687#issuecomment-7331309427) · `3628348b` |
| 39 | 2026-12-02 | builder | #688 | $6.52 | CLI (+PERM) | CLI and web harness cannot open or drive a dashboard tile; no way to prove the dashboard criterion (decision #708). | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/688#issuecomment-7333485020) · `50c331c6` |
| 40 | 2026-12-02 | builder | #691 | $20.45 | CLI (+TUNNEL) | Suite step cannot submit forms that declare no data source (apptree_7#657); the tunnel also dropped mid-session. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/691#issuecomment-7337289620) · `ee222674` |
| 41 | 2026-12-02 | validator | #688 | $2.38 | CLI | Same dashboard gap, decision #708 still unanswered; the web test client also failed to start. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/688#issuecomment-7354765210) · `f4e9ec2f` |
| 42 | 2026-12-02 | builder | #691 | $1.82 | CLI (+PERM) | Web test client never boots for the test app (timeout), so suite gate cases could not run; reading its boot log was denied. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/691#issuecomment-7354939635) · `22f44387` |
| 43 | 2026-12-02 | validator | #688 | $1.68 | CLI | Same dashboard gap a third time; decision #708 still open when the validator was re-run. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/688#issuecomment-7357267652) · `84b870f8` |
| 44 | 2026-12-02 | builder | #697 | $7.75 | DECISION | v1's work-order delete has never worked; copy the broken behaviour or fix it? (decision #712). | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/697#issuecomment-7358522941) · `ca2f1473` |
| 45 | 2026-12-03 | builder | #697 | $6.82 | CUTOFF | Session cut off while waiting on a gap-triage helper; PR not opened though work was done. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/697#issuecomment-7363681259) · `5ef65585` |
| 46 | 2026-12-03 | builder | #694 | $13.60 | CLI (+PREREQ) | No CLI or harness verb can attach a real file to a dry-run submission; task-photo proof is specs only. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/694#issuecomment-7364944898) · `6f6ea395` |
| 47 | 2026-12-03 | builder | #698 | $0.36 | PREREQ (+PLAN) | v1 dry-run marker (GAP-7) not yet deployed/verified by the owner; task was dispatched while that known prerequisite was open. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/698#issuecomment-7389315301) · `5405c9b3` |
| 48 | 2026-12-03 | builder | #699 | $8.39 | TESTDATA (+CUTOFF) | Whole-suite run ended 48 pass / 5 fail / 3 not provable; session returned mid-wait with no PR. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/699#issuecomment-7390025798) · `9a39c028` |
| 49 | 2026-12-05 | validator | #699 | $2.17 | CLI (+PREREQ) | `drive onlogin` cannot take a credentials-file path and the worktree lacks the file; owner asked to accept a substitute proof. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/699#issuecomment-7430542506) · `0286a839` |
| 50 | 2026-12-07 | builder | #699 | $3.30 | TESTDATA (+CUTOFF) | Whole-suite re-run 50 pass / 3 fail: a flaky menu gate, a leftover timer and a v2 exception that was spun out as #735. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/699#issuecomment-7492497473) · `4c5a6ba3` |
| 51 | 2026-12-07 | validator | #699 | $1.63 | CUTOFF (+CLI) | Validator forced to return before the whole-suite run produced any result (suite stuck at client restart). | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/699#issuecomment-7493563638) · `1b6c1c76` |
| 52 | 2026-12-07 | builder | #735 | $6.69 | DECISION (+TESTDATA) | Bug #735 did not reproduce in 11 attempts; close unfixed or keep blocking P2? (decision #736). | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/735#issuecomment-7494401335) · `15305f2f` |
| 53 | 2026-12-07 | validator | #699 | $1.69 | CLI (+PERM) | Whole-suite run hung for ~20 minutes at "restarting client"; no verdict possible. | [ledger](https://github.com/apptreesoftware/maintenanceconnection-r7/issues/699#issuecomment-7494982327) · `d12c3151` |

Reason not found: none. All 53 return notes were recovered. Sessions 34 and 35 share one session id (`15646be3`): the first is a helper's result that foreman mistook for the session's end (foreman #22).

## 2. Category totals

| Category | Blocked sessions | Distinct issues | Cost | Also contributing in | Since 2026-12-01 |
|---|---|---|---|---|---|
| CLI gap or CLI / test-harness bug | 10 | 6 (#657 #688 #689 #691 #694 #699) | $63.81 | 3 | 9 |
| Owner ruling forced by a house rule (inherited v1 YAML defects vs the Tier-1 / publish gate) | 7 | 6 (#615 #648 #652 #653 #686 #687) | $47.83 | 0 | 2 |
| Foreman defect: session cut off with work in flight | 6 | 5 (#590 #591 #657 #697 #699) | $26.09 | 3 | 2 |
| Tunnel or port unavailable / shared | 4 | 3 (#614 #657 #684) | $24.10 | 1 | 1 |
| Permission denied / missing allow rule | 8 | 8 (#604 #606 #611 #612 #613 #615 #656 #684) | $19.14 | 7 | 1 |
| Missing owner prerequisite | 9 | 7 (#608 #609 #613 #614 #615 #617 #698) | $17.99 | 3 | 1 |
| Genuine product/owner decision | 2 | 2 (#697 #735) | $14.43 | 0 | 2 |
| Test-data or flaky test-suite problem | 3 | 2 (#655 #699) | $14.28 | 1 | 2 |
| Foreman defect: duplicate session in one worktree | 3 | 1 (#687) | $5.54 | 0 | 3 |
| Upstream platform/SDK gap | 1 | 1 (#648) | $5.30 | 0 | 0 |
| Plan/task defect as the primary cause | 0 | 0 | $0.00 | 3 | 0 |
| Other / reason not found | 0 | 0 | $0.00 | 0 | 0 |
| **Total** | **53** | **29 distinct** (issues repeat across rows) | **$238.51** | | **23 ($147.86)** |

Notes on the categories:
- "Owner ruling forced by a house rule" is a split of the suggested "genuine decision" bucket. All seven were the same question — *a gate newly reports defects that already exist in v1's YAML; may the baseline go up?* — and the owner answered every one the same way (record it in the baseline by decision: #642, #644, #659, #669, #671, #702, #703). That makes it a missing standing rule rather than seven decisions. Two of them (#642, #703) are also CLI shortcomings (publish has no baseline mode; validate false positives, apptree_7#734).
- "Plan/task defect" was never the stated reason, but it contributed three times: #615 assumed a YAML secret-reference syntax that does not exist; #657 and #698 were dispatched while their own titles said "blocked on …".
- Foreman also blocked #608 once itself ("reviewer/validator requested changes after 2 fix rounds", `logs/foreman.out.log` 2026-11-23T18:39Z). That is a fix-round limit, not a session ending `blocked`, so it is outside the 53.

## 3. Permission denials

### How this was recovered, and how complete it is
- `sessions.log` gives a per-session count only. The activity feed (`activity/<id>.jsonl`) records that a tool errored but not the command. The doctor report (`doctor/report.json`, 2026-12-03) lists 25 denied commands but they are replays.
- The actual commands came from Claude Code transcripts under `~/.claude/projects/-Users-coreys-apptree-upgrade-maintenanceconnection-r7-v2--worktrees-*/<sessionId>.jsonl`: every tool result starting "Permission to use … has been denied" was joined to its tool call.
- **Coverage: 670 of the 725 role-session denials (92%)** — builder 386/423, validator 201/204, reviewer 59/79, planner 20/15 (resumed sessions repeat entries), phase-closer 4/4. Helper-agent (subagent) denials are the likely gap; not verified. 11 doctor transcripts are missing, which does not matter here.
- A denial message does not say *which part* of a chained command failed. So the tables below count every command word in a denied line (a line with three commands counts three times) and, separately, the shell "shapes" that `dontAsk` mode refuses. **The attribution is a heuristic; the counts of denied lines are exact.**

### Rates (verified, `sessions.log`, doctor excluded)
| Period | Sessions | Denials | Per session | Sessions with at least one |
|---|---|---|---|---|
| 11-20 → 11-23 18:34Z (no apptree verbs allowed) | 32 | 83 | 2.6 | 27 |
| 11-23 → 12-01 21:17Z (narrow apptree allows added one at a time) | 109 | 475 | 4.4 | 103 |
| 12-01 21:17Z → 12-02 19:27Z (broad allows: `apptree:*`, `yarn:*`, `curl`, `jq`, `find`, `tee`…) | 32 | 69 | 2.2 | 21 |
| 12-02 19:27Z onward (plus `sed`, `cut`, `rm`, `python3`, `node`…) | 47 | 98 | 2.1 | 32 |

By day since 12-01: 12-01 88 (18 sessions), 12-02 73 (32), 12-03 48 (26), 12-04 14 (3), 12-05 11 (3), 12-07 7 (5). **Denials are still occurring this week — 241 across 87 sessions, 61 of which had at least one — at about half the earlier rate.**

### Top 20 before the main fix (through 2026-12-01 21:17Z; 504 recovered lines of 558 recorded)
| Rank | Command or pattern | Denied lines containing it | Note |
|---|---|---|---|
| 1 | `curl` (local health / tunnel checks) | 72 | 51 were a plain single `curl` — unambiguous missing rule |
| 2 | `yarn lint` | 51 | only in chained/piped lines; plain form was allowed (inferred) |
| 3 | `yarn compile` | 47 | same |
| 4 | `yarn test` | 44 | same |
| 5 | reads of protected paths (`grep`/`ls`/`git`/`find` on `~/.claude/...`, mostly the connector skill's reference files) | 34 | explicit deny rule |
| 6 | `rm` | 30 | 8 plain |
| 7 | `apptree use` | 27 | explicit deny rule (25) + 2 before any rule |
| 8 | `python3` (inline scripts) | 19 | |
| 9 | `yarn jest` | 17 | |
| 10 | `sh tools/drift/*.sh` | 15 | 6 plain |
| 11 | `yarn start` | 14 | |
| 12 | `gh pr …` in a chained line | 13 | cause unclear; `gh pr` itself was allowed |
| 13 | `yarn install` | 13 | |
| 14 | `apptree trace` | 12 | |
| 15 | `sed` (in-place edits) | 11 | |
| 16 | `apptree session status` | 11 | 10 plain |
| 17 | other `sh tools/<script>` | 10 | |
| 18 | `cut` | 8 | |
| 19 | `apptree list …` / `cd` / `gh issue` (chained) | 7 each | |
| 20 | `apptree validate` / `apptree docs` / `yarn ts-node` / `tr` / `sh tools/logs/*` | 6 each | |

Shapes in the same period: writing output to a file with `>` 130; `$VAR` / `$(…)` expansion 104; a path outside the worktree 68; inline script (heredoc, `-c`, `-e`) 34; loops 25; `VAR=x command` prefix 10. Explicit deny-rule hits: 69. Plain single commands with none of those shapes (clear missing allow rule): 113.

### Top 20 after the main fix (2026-12-01 21:17Z onward; 166 recovered of 167 recorded)
| Rank | Command or pattern | Denied lines | Note |
|---|---|---|---|
| 1 | Shell expansion `$VAR`, `$(…)`, backticks | 64 | shape, refused by `dontAsk` whatever the command |
| 2 | Polling / iteration loops (`for`, `until … do sleep`) | 50 | shape; typical: wait for port 3102, wait for a submission, loop over personas |
| 3 | Path outside the worktree (clone's `.apptree/credentials.yaml`, `/private/tmp/.../tasks/*.output`, `~/.claude/...`) | 24 | |
| 4 | Inline scripts (`python3 - <<EOF`, `node -e`, `cat >> file <<EOF`) | 19 | |
| 5 | `sed` (mostly `sed -i` edits, or with `$(…)`) | 17 | |
| 6 | `curl` (inside loops / with `$(…)`) | 15 | |
| 7 | `tee` into `.validation-artifacts/…` | 11 | |
| 8 | `VAR=x command` prefix (`PORT=3102 yarn start`, `NODE_OPTIONS=… npx jest`) | 11 | |
| 9 | `yarn lint` (chained with `echo $?` / `${PIPESTATUS}`) | 11 | |
| 10 | `apptree use` | 10 | explicit deny rule; last seen 12-02 |
| 11 | `python3` | 10 | |
| 12 | `yarn compile` / `apptree client q` / `yarn ts-node` | 8 each | |
| 13 | `yarn test` | 7 | |
| 14 | `jq` (with `$P` variables) | 6 | |
| 15 | `Monitor` tool (waiting on a background run) | 5 | not a Bash command |
| 16 | `cut` / `yarn jest` / `printenv` / `sh .validation-artifacts/733/onload.sh` | 5 each | the last is a script outside `tools/` |
| 17 | `cd` / `sh tools/*` / `apptree test suite` (in loops) | 4 each | |
| 18 | `apptree app env get` | 3 | explicit deny rule; last seen 12-04 |
| 19 | `apptree drive submit --help` | 3 | explicit deny rule (deny covers `--help`) |
| 20 | `cp` of files into `.validation-artifacts/<new pr>` or from `/private/tmp` | 3+ | cause not determined; `cp` is on the allow list |

Only 8 denied lines after the fix were a plain command with a clear missing rule. **What remains is no longer an allow-list problem; it is how sessions write shell** (variables, loops, heredocs, files outside the worktree). The house rule "write values literally" exists since 12-01/12-02 but sessions still break it about twice per session.

### One loose end found
The local clone's `v2` is **2 commits ahead of and 10 behind `origin/v2`**. One of the two unpushed commits is the 12-02 rule change "`apptree use` and `app env get` are reads" (`4f89e8b`). Worktrees are cut from `origin/v2`, so sessions never received it: worktree 699 on 12-07 still denies `apptree use *` and `apptree app env*`, and `app env get` was denied on 12-03 and 12-04. *Verified by comparing the three settings files.* Harmless today, but it means "we fixed that" is not true for that rule.

## 4. Still recurring vs already fixed

| Category | After 2026-12-01? | Evidence |
|---|---|---|
| Permission denied (as a block) | **Effectively fixed.** Last one 12-01 (#684 validator, `apptree test suite`), allowed the same day. None since. | allow-list commits 11-23 ×4, 11-24, 12-01 ×2, 12-02 ×2 |
| Permission denials (as a slow-down) | **Still recurring**, about 2.1 per session; contributing cause in the #691 and #699 blocks (boot log unreadable, script outside `tools/`, gap-triage helper's `gh` denied so apptree_7 issues were drafted but not filed: #687, #688, #694, #699) | section 3 |
| Missing owner prerequisite | **Mostly fixed** (`.env` copied into worktrees from 11-23; credentials in the clone). One since: #698 on 12-03 (v1 dry-run marker, GAP-7). Credentials file still not *inside* worktrees: contributing in #694 (12-03) and #699 (12-05). | commit `dad3329`; notes 46, 49 |
| Tunnel / port | **Not fixed, quiet.** Last primary 12-01 (#684, port held by a leftover connector). Tunnel dropped mid-session on #691 (12-02); #689 found port held by #687's connector (12-01). Every 12-07 session reports the tunnel reached it. | foreman #21 open |
| CLI gap / harness bug | **Recurring and now the largest cause**: 9 of the 23 blocks since 12-01. Dashboard cannot be driven (#688 ×3), forms without a data source (#689, #691), web client will not boot (#691), no file attach on dry-run (#694), `drive onlogin` has no credentials-file flag (#699), whole suite hangs at client restart (#699, 12-07). | notes 37–43, 46, 49, 53 |
| Baseline-rule owner rulings | **Recurring**: #686 and #687 on 12-01, both answered "A, record in baseline" again. Will recur in every phase that adds collections. | decisions #702, #703 |
| Foreman: session cut off | **Recurring**: #697 (12-03), #699 (12-07); contributing in #689 and both #699 builder returns. | foreman #19, #20 open; no fix commit |
| Foreman: duplicate session | **Not fixed, not seen since 12-02** (3 times on #687 in 27 hours). | foreman #22 open; no fix commit |
| Test data / flaky suite | **Recurring**: whole-suite runs on #699 gave a different one-off failure each of three runs (12-03, 12-05, 12-07). | notes 48–50 |
| Genuine decision | Recurring by nature: #712 (12-02), #736 (12-07). | |
| Upstream SDK gap | Not since 11-24 (#648, apptree_7#729). | |

## 5. Earliest point each category could have been prevented

(a) setup before the daemon starts · (b) plan time · (c) foreman code change · (d) CLI/platform fix outside the team · (e) not preventable

| Category | Earliest point | What would have done it |
|---|---|---|
| Permission denied / missing allow | **(a)** | Start with the allow list MC ended with (broad `apptree:*`, `yarn:*`, `curl`, `jq`, `sed`, `rm`, `python3`, `tee`, `find`, `sh tools/*`) and the same deny list; run the doctor before the first builder. For the remaining shape denials: **(c)** a prompt/ground rule plus ready-made `tools/` scripts for "wait for port", "wait for submission", "run checks and save output". Let the gap-triage helper file issues (or give it `gh issue create` on apptree_7). |
| Missing owner prerequisite | **(a)**, discoverable at **(b)** | A pre-flight checklist: `.env` and test-user credentials present in every worktree, every env/secret key in the env contract set on the test apps, source-system (stage) credentials on the test app, cloud project APIs/secrets/repo secrets, gcloud/log access, v1 dry-run marker deployed. Foreman #17 proposes the planner lists these and the epic is held until they close. |
| Tunnel / port | **(a)** for a dedicated tunnel per connector; otherwise **(c)** | Give FAMIS and MC separate tunnel domains/ports before starting, or build the tunnel lease (foreman #21). Also a stop step that always kills the connector a session started. |
| CLI gap / harness bug | **(d)**, softened at **(b)** | Out of the team's control. At plan time: do not write an acceptance criterion that needs a verb the CLI lacks; run a one-off "can the CLI drive each feature type we have" probe (dashboard, forms with no data source, attachments, whole-suite run) before planning, and pre-agree a substitute proof so the task does not block. |
| Baseline-rule owner rulings | **(b)** (a standing rule) | One house rule written before P0: "findings a gate newly reports in untouched v1 YAML are recorded in the baseline with a reason and a follow-up phase; no decision needed". Seven sessions, $47.83, identical answer each time. **This is an owner call.** |
| Foreman: cut off | **(c)** | `continue` outcome and a two-stage planner (foreman #19, #20); stop treating a turn that ends to wait on background work as the end. |
| Foreman: duplicate session | **(c)** | Foreman #22 (helper's result event mistaken for the session's end). |
| Test data / flaky suite | **(a)** for seeding (#655); **(d)** for suite stability | Seed list-config rows on the test copies up front; treat whole-suite flakiness as a harness defect. |
| Plan/task defect (contributing) | **(b)** | Express "blocked on X" as a dependency, not in the title, so the task is not dispatched (#657, #698); verify platform assumptions (#615 secret syntax). |
| Upstream SDK gap | **(d)** | apptree_7#729. A v1 inventory of column types against the SDK at plan time would have surfaced it earlier. |
| Genuine decision | **(e)** | #712 and #736 needed the owner. |

Sessions by earliest point: (a) 21 sessions / $61.23 (PERM 8, PREREQ 9, TUNNEL 4); (b) 7 / $47.83; (c) 9 / $31.63; (d) 11 / $69.11 (CLI 10, upstream 1); test data and suite 3 / $14.28 (split a/d); (e) 2 / $14.43.

## 6. What I could not determine

- **Which part of a chained command was refused.** The denial message does not say. The command-word and "shape" counts in section 3 are a heuristic over exact denied lines.
- **The 55 unrecovered role-session denials (8%)** and why some sessions record more than their transcript shows (largest: `50c331c6` 13 recorded vs 3 found). Likely helper-agent denials; not verified.
- **Why plain `cp` into `.validation-artifacts/<n>` was denied** on 12-03 when `cp *` is allowed.
- **Whether the two 3-turn builder returns on #699 ($8.39 and $3.30) are the duplicate-session defect (foreman #22) or the cut-off defect.** The turn counts and the "structured-output-enforce" prompts in the transcripts fit either.
- **What exactly forces the early return.** Transcripts show a `[structured-output-enforce] You MUST call the StructuredOutput tool` message in 12 of the 53 blocked sessions (and 14 sessions overall); foreman #19 attributes cut-offs to its wall-clock deadline. I did not establish which mechanism fired in each case.
- **Owner waiting time per block.** Not measured here (foreman #17 quotes about 240 wait-hours for P0/P1).
- **Cost of denials as slow-down** (extra turns per denial). Not measurable from these logs.
- **Secondary causes** are my reading of each return note, not something the session labelled.

## Sources

- `/Users/coreys/.foreman/mc-v2/sessions.log`, `/Users/coreys/.foreman/mc-v2/logs/foreman.out.log`, `/Users/coreys/.foreman/mc-v2/doctor/report.json`, `/Users/coreys/.foreman/mc-v2/settings.json`
- Transcripts: `/Users/coreys/.claude/projects/-Users-coreys-apptree-upgrade-maintenanceconnection-r7-v2--worktrees-<issue>/<sessionId>.jsonl`
- Rules history: `git log -- .foreman` in `/Users/coreys/apptree/upgrade/maintenanceconnection-r7-v2`; foreman source and issues #17–#22 in `apptreesoftware/foreman`
- GitHub issue comments for the 29 issues and the `decision` issues #637–#736
- Working files (extracted denials, notes, scripts): `/private/tmp/claude-501/-Users-coreys-apptree-upgrade/e059614e-0a52-480c-8140-a22bc426d50f/scratchpad/extract.json`, `/private/tmp/claude-501/-Users-coreys-apptree-upgrade/e059614e-0a52-480c-8140-a22bc426d50f/scratchpad/den_rows.json`, `/private/tmp/claude-501/-Users-coreys-apptree-upgrade/e059614e-0a52-480c-8140-a22bc426d50f/scratchpad/blocked_notes.json`
