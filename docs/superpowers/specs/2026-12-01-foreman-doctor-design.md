# foreman doctor — design

Updated: 2026-12-01 after implementation review (see git log for the deltas).

Date: 2026-12-01
Status: approved by the owner 2026-12-01
Issue: #18 (part 1 of 3; the connector preset and the `$VAR` docs are separate work)

## Problem

Role sessions run `claude -p --permission-mode dontAsk` with the composed headless settings. A
command the repository's allow list does not cover is denied, and the builder ends the task
`blocked` for permissions alone. In MC v2 P0 four tasks (MC#606, #611, #612, #613) ended that way;
`.foreman/settings.json` and `rules.md` took 8 commits over 5 days to converge, each gap found by a
failed session. FAMIS v2 went through the same discovery independently.

A second gap found while researching this: MC v2's `checks` (`yarn lint`, `yarn compile`,
`yarn test`) are allowed by neither the base settings nor the repository's `settings.json`. They
run today only because the user settings on this Mac allow `yarn`, and sessions load
`--setting-sources user,project`. On another Mac every builder would block on its first check.

## Outcome

`foreman -p <name> doctor` reports, before any builder runs, every command the repository expects
its roles to run that the composed settings would deny, with the allow line to add. The daemon
runs it in the background when the settings or the declared list change and surfaces denials as
a warning. It never gates dispatch.

## Decisions

| Question | Decision |
|---|---|
| Source of commands | Declared: a `doctor.commands` array in `.foreman/config.json`, plus `checks` always (`setup` is run by the foreman itself, never by a session). Replay: every command a past session was denied, read from that session's Claude Code transcript. |
| Verdict mechanism | One real `claude -p` session with the exact composed settings a builder gets. A stub directory first on `PATH` holds a no-op executable per command name, so the permission verdict is real but nothing publishes, installs or pushes. |
| Suggested fix | Two-word prefix, colon form: `Bash(apptree list:*)`. Single-word commands fall back to `Bash(yarn:*)`. |
| Shell expansion | A declared command containing `$NAME`, `${…}`, `$(…)` or backticks is rejected before the session runs, with the advice to move it under `tools/` and call `sh tools/<script>`. An absolute-path command (`/usr/bin/x`) is rejected too: it would bypass the stub directory. |
| Untested | A command the session never attempted is reported `untested`, never `allowed`. |
| When | On demand; from `init` as a closing hint; by the daemon at start and whenever the hash of the clone's `settings.json` + the base `settings/headless.json` + the `doctor` block + `checks` differs from the one recorded in `state.json`. |
| Gating | None. A denial is a warning on the status page and in `next`. A doctor session that fails for any other reason is reported `doctor could not run`, never `all clear`. |
| Where it lives | `doctor.commands` in `config.json`, because `config.json` is the one place a repository declares what the foreman should know, and `loadRepoConfigSafe` already protects the CLI from a bad file. |

## Shape

### Config

```json
"doctor": {
  "commands": [
    "apptree list data --app coreys.mc.v2 --list workorders",
    "apptree validate config/",
    "sh tools/validate.sh"
  ],
  "replaySessions": 20
}
```

`commands` defaults to `[]`; `replaySessions` (how many of the most recent sessions to read
transcripts from) defaults to `20`. With both defaulted the doctor still tests `checks`. Schema is strict, like the rest of `RepoConfigSchema`.

### Candidate list

Each candidate is `{ command, source }` with `source` one of:

- `declared` — from `doctor.commands`;
- `checks` — one per entry of `checks`. `setup` is not a candidate: the foreman runs it itself
  through `sh -c`, never a session, so no permission rule applies to it;
- `replay <session8> #<issue>` — from a transcript.

Replay reads the last `replaySessions` lines of `<stateDir>/sessions.log` whose `denials > 0`,
resolves each to `transcriptPath(<workDir>/<issue>, sessionId)`, and pairs every `tool_result`
that is a denial (text starting `Permission to use Bash` and containing `has been denied`, which
covers both the dontAsk refusal and a deny rule, or a line marked `toolDenialKind:
"permission-rule"`) with the `tool_use` of the same `tool_use_id` to recover `input.command`. Missing transcripts are skipped silently (they are
Claude Code's files, not the foreman's). This record shape is verified against 402 denials in
real MC v2 transcripts, not assumed.

Candidates are deduplicated on exact command text; the first source wins. Rejected candidates
are reported under their own heading and never dispatched. A candidate is rejected when it is
empty; uses shell expansion; runs a program by absolute path at any command position; starts a
login shell (`bash -l`); or runs code the doctor cannot stub. The last means, for any simple
command of the line: the program is `claude`; or it is `sh`/`bash`/`zsh`/`node` with an argument
starting `-e`, `-c`, `-p`, `--eval`, `--print` (or a shell flag cluster holding `c`, as `-xc`) or
starting `/`, `~` or `..`; or it is `cd`/`pushd` into a directory starting `/`, `~` or `..` (a
bare `cd` goes home and is rejected too). `sh tools/x.sh`, `node tools/x.js` and `cd config && …`
stay accepted.

### Session

- cwd: a fresh empty directory beside the worktrees, `<workDir>/doctor-<id>`, removed
  afterwards. It sits there, not under `<stateDir>`, because Claude Code checks redirect targets
  and file-writing commands (`mkdir`, `mv`, `rm`, `tee`, `> file`) against the Edit/Write rules
  and the working directory: a directory under `~/.foreman` is denied writes by the base
  settings (`Edit(~/.foreman/**)`, `Write(~/.foreman/**)`), so a probe there would report
  denials a builder in `<workDir>/<issue>` never meets. The settings, stubs and unused role
  prompt still live in a temporary directory under `<stateDir>/doctor/`, also removed. Not a
  git worktree: nothing in the candidate list should need the repository, and the stubs make
  sure nothing runs for real anyway. The directory is trusted in `~/.claude.json` the way
  worktrees are, so project settings load.
- settings: `writeSessionFiles` output for the role `builder` against the clone's `.foreman/`,
  so base + repository allow/deny, the worktree denies for that directory and the target-branch
  denies are all present. The clone's `.foreman/` is used because the doctor is about the
  settings a builder *will* get, which the daemon reads from the clone at dispatch anyway.
- `PATH`: `<tmp>/bin:` prefixed to the daemon's own `PATH`, set through the composed settings
  file's `env` object (merged over any `env` already there; ours wins for `PATH` only), which
  Claude Code applies to the session after it starts. The spawn env itself is the daemon's,
  through the same `childEnv` path a role session uses (so `FORBIDDEN_ENV` stripping applies),
  with `PATH` untouched: a `claude` launcher script that runs, say, `mv` while starting must
  never see a stub. `<tmp>/bin` holds one executable
  per distinct program at every command position of every dispatched candidate (assignments and
  `time`/`command`/`exec`/`nohup`/`env` wrappers skipped): `#!/bin/sh` /
  `echo "doctor-stub: $0 $*"` / `exit 0`. `git`, `yarn` and the like are stubbed like anything
  else. `sh`, `bash`, `zsh`, `node` and `claude` are never stubbed: Claude Code's Bash tool needs
  a real shell, and the probe is `claude` itself, launched through `PATH` and possibly as a
  `node` script. That is why a candidate that hands one of them code to run is rejected (see
  Candidate list). A candidate such as `sh tools/validate.sh` is harmless in the empty temporary
  directory, where the script does not exist; its "no such file" result is an ordinary tool
  error, which classifies as `allowed`. The served repository's `.claude/settings.json` is
  copied into the cwd, as a worktree carries it.
- argv: its own `doctorArgs`, not the builder's: `-p --output-format stream-json --verbose`,
  `--max-turns` = `candidates.length * 2 + 4`, `--permission-mode dontAsk --permission-prompts
  none --setting-sources user,project --settings <composed>`, a fresh `--session-id`,
  `--model haiku --effort low --tools Bash --strict-mcp-config`. No system-prompt file; the
  candidates go in as the user prompt on stdin.
- prompt: the candidate commands, numbered, with the rule "run each one exactly as written, as a
  single Bash call, in order; do not reword, combine, retry or skip; after the last one, stop".
- parse: the stream-json `tool_use` blocks named `Bash` and their `tool_result`s. A candidate is
  `allowed` when a `tool_use` with exactly its command text got a non-denial result, `denied`
  when the result is a denial (dontAsk or deny rule), `untested` when no `tool_use` matched. A
  `tool_use` whose command matches no candidate is reported as `unexpected` (the model reworded
  something) so the operator can see why a candidate went untested.

### Report

```
doctor: 3 denied, 9 allowed, 1 untested, 1 rejected  (session 7f1c…, 0.4 min)

denied
  apptree list data --app coreys.mc.v2 --list workorders     declared
    add to .foreman/settings.json allow:  "Bash(apptree list:*)"
  yarn compile                                               checks
    add to .foreman/settings.json allow:  "Bash(yarn compile:*)"
  apptree trace 123                                          replay 9c2a0000 #611
    add to .foreman/settings.json allow:  "Bash(apptree trace:*)"

untested
  sh tools/validate.sh                                       declared   (session never ran it)

rejected
  apptree list data --app $APP                               declared
    shell expansion is refused in dontAsk mode; move it under tools/ and declare `sh tools/<script>`
```

Exit code `0` when nothing is denied, untested or rejected; `1` otherwise; `2` when the session
itself failed (no result line, timeout, non-zero exit, interrupted by a stop) and the report
reads `doctor could not run: <reason>`.

Advice is per simple command of the line, since Claude Code checks each on its own. The
suggested line is `Bash(<first two words>:*)`, or `Bash(<word>:*)` for a one-word command. A
part a deny rule matches reads `denied by rule X; a deny rule wins, an allow line cannot help`.
A command whose every part is already allowed yet was denied reads `already allowed by rule X
yet denied; check user settings and hooks`. A line no allow rule can name says so. Long or
multi-line commands are shown on one line, cut at 110 characters.

### Daemon

`state.json` gains `doctor: { hash, ranAt, denied, allowed, untested, rejected, sessionId,
error }`. At the top of a tick the daemon computes the hash (sha256 of the clone's
`.foreman/settings.json` text + the base `settings/headless.json` text + JSON of `doctor` and
`checks`). When it differs from `state.doctor.hash`, the daemon records the new hash immediately
with `ranAt: null` (so one bad run does not re-run every tick) and starts the doctor session
without awaiting it; the result updates `state.doctor` when it lands. The session counts against
the daily cap like any session and is logged to `sessions.log` with `role: "doctor"` and
`issue: 0`.

A run superseded by a newer hash while in flight is discarded. A run interrupted by the daemon's
stop signal is not a result: `state.doctor` keeps the pending entry (`ranAt: null`), the daemon
start drops an entry with `ranAt: null`, and the next start runs it again. A dry-run daemon never
starts one. `doctor` and `checks` come from `config.json`, which is read at daemon start, so an
edit there takes effect on the next restart; `settings.json` is re-read every tick.

`status` and `next` print one line when `state.doctor.denied + untested + rejected > 0` or
`state.doctor.error` is set:

```
doctor: 3 denied, 1 untested (run: foreman -p mc-v2 doctor)
doctor could not run: <reason>  (run: foreman -p mc-v2 doctor)
```

The web page shows the same line in its warnings area.

### CLI

- `foreman -p <name> doctor` — runs the session in the foreground and prints the report.
  `--replay <n>` overrides `doctor.replaySessions` for the run (`0` disables replay; anything
  but a non-negative integer is refused); `--json` prints the structured result.
- `foreman -p <name> init` — scaffolds the `doctor` block into a new `config.json` (the scaffold
  derives it from the schema defaults; existing files are not touched, as today) and ends with
  the hint `declare the commands your
  roles run under doctor.commands, then: foreman -p <name> doctor`.

## Changes

- `src/repo-config.ts` — `doctor` schema with defaults.
- `src/doctor.ts` (new) — candidate collection and rejection, transcript replay, stub
  directory, prompt, `doctorArgs`, stream parse, classification, suggestion, report rendering,
  hash, `scheduleDoctor`. Pure functions with spawn/fs doubles; one `runDoctor(run, deps)` entry
  and `realDoctor` for production wiring.
- `src/dispatch.ts` — unchanged; the doctor reuses its exported `childEnv`, `parseResult`,
  `realSpawn`, `transcriptPath` and `trustWorktree`.
- `src/loop.ts` — hash check + background launch at the top of a tick; the `doctor` context.
- `src/state-file.ts` — `DoctorStateSchema`, `doctor` defaulting to null so existing
  `state.json` files load. `src/cli/daemon.ts` keeps the last finished result across a restart.
- `src/session-history.ts` — doctor sessions (issue 0) kept out of the per-task table.
- `src/status.ts`, `src/web.html` — the warning line.
- `src/cli/args.ts`, `src/cli/main.ts`, `src/cli/doctor.ts` (new), `src/cli/ctl.ts` — the
  `doctor` subcommand, `--replay <n>`, the `next` line; `src/bootstrap/init.ts` the `init` hint.
  No `src/bootstrap/scaffold.ts` change: the scaffold derives the block from the schema.
- `README.md` — a `foreman doctor` section and a troubleshooting entry.

Nothing in `roles/` or `settings/` changes. No product names enter `src/`: the examples above
are documentation only; the code knows nothing about `apptree` or `yarn`.

## Testing

- Candidate collection: declared + checks + replay, dedupe order, `setup` never a candidate,
  rejection of `$X`, `${X}`, `$(x)`, backticks, leading `/`, empty strings, login shells and
  unstubbable code.
- Transcript replay: a fixture transcript with two denials and one ordinary result yields
  exactly the two commands with their session/issue labels; a missing transcript is skipped.
- Stub directory: one executable per distinct first word, executable bit set, prints and exits 0.
- Classification from a fixture stream: allowed / denied / untested / unexpected, including a
  reworded command.
- Suggestion: two-word prefix, one-word fallback, "already allowed; deny rule wins" with the
  named deny.
- Hash: changes when settings text, base settings text, `doctor` or `checks` change; stable
  otherwise.
- Daemon: a tick with a changed hash records the hash and launches once; an unchanged hash
  launches nothing; a failed run sets `error` and the warning line.
- CLI: exit codes 0/1/2 with an exec double; `init` scaffold includes the `doctor` block.
- Live: driven by hand on mc-v2 before merge, with its real `.foreman/` and a declared list
  built from its current `settings.json`; the run must report `yarn compile` and friends as
  allowed on this Mac (user settings) and the report must match what builders actually hit.

## Out of scope

- The connector settings preset and `extends` (issue #18 part 2).
- Moving the `$VAR` rule from MC's `rules.md` into the shipped ground rules (part 3).
- Always allowing `setup`/`checks` automatically. The doctor reports them; the preset work
  decides whether the foreman should allow them by itself.
- Per-role settings. Composed permissions are role-independent today, so one session is enough.
