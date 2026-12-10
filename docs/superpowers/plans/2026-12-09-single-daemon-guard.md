# Single Daemon and Live-Session Guard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Two daemons can never serve one instance at once, and no session is started or resumed while a session process for the same issue is still alive (issue #22; design `docs/superpowers/specs/2026-12-08-builder-blockers-design.md` §3, PR #30).

**Architecture:** A lock file in the instance directory, taken by `foreman run` and released on exit, refuses a second daemon. `foreman start` and `restart` stop spawning a daemon of their own when the launchd agent already manages the instance. As a second line of defence, `runRole` looks for a live `claude` process carrying any session id from the issue's ledger and, if one exists, starts nothing. `realSpawn` stops its child before resolving on a spawn error.

**Tech Stack:** TypeScript (ESM, `.ts` import extensions), Vitest, Biome. Node `fs`, `ps` through the existing `Exec`.

## Root cause (established 2026-12-09 from `~/.foreman/mc-v2/logs/`, replacing the design's three candidates)

On 2026-12-01 at 21:34:56 the launchd-managed daemon (`foreman.out.log`) was stopped. At 21:35:21 a daemon started by `foreman start` (`foreman.log`) came up, took the status page port and resumed #687 with session `15646be3…`. At 21:36:00 launchd restarted its own daemon (`KeepAlive`), which failed to bind the port (`EADDRINUSE`), and resumed #687 with the **same** session. From then until the next day both daemons ran: each resumed the other's open claims (the 23:27:25 claim in one log, the 23:27:55 resume of the same issue in the other). The "one-turn $10 session" and the "session finished while its process is alive" in the issue are two daemons' views of one claim. Two `foreman -p mc-v2 run` processes were again alive on 2026-12-09 (pids 21854 and 21875). Nothing in the package prevents it: `start` checks `state.json`'s pid, which the stopped daemon had just marked exited, and `runDaemon` checks nothing.

**Before starting:** work in `/Users/coreys/apptree/upgrade/wt-foreman-single` (branch `feat/single-daemon-guard`, from `origin/main`). `pnpm install --frozen-lockfile` once. One test file: `pnpm exec vitest run <file>`. Every commit leaves `pnpm lint && pnpm typecheck && pnpm test` green (16 pre-existing lint warnings; add none). Run `pnpm exec biome check --write` on changed files before each commit. Never amend or rebase. Commit trailer, after a blank line: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`

---

### Task 1: The daemon lock

**Files:** Create `src/daemon-lock.ts`, `src/daemon-lock.test.ts`.

- [ ] **Step 1: Write the failing tests** (real temp directories via `mkdtempSync(join(tmpdir(), "lock-"))`):

```ts
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { acquireDaemonLock, LOCK_FILENAME } from "./daemon-lock.ts";

const dir = () => mkdtempSync(join(tmpdir(), "lock-"));

describe("acquireDaemonLock", () => {
  it("takes a free lock, writing its own pid, and releases it", () => {
    const d = dir();
    const r = acquireDaemonLock(d, 100, () => false);
    expect(r.ok).toBe(true);
    expect(readFileSync(join(d, LOCK_FILENAME), "utf8").trim()).toBe("100");
    if (r.ok) r.release();
    expect(existsSync(join(d, LOCK_FILENAME))).toBe(false);
  });
  it("refuses while another live process holds it, naming that pid", () => {
    const d = dir();
    writeFileSync(join(d, LOCK_FILENAME), "200\n");
    expect(acquireDaemonLock(d, 100, (pid) => pid === 200)).toEqual({ ok: false, holder: 200 });
    expect(readFileSync(join(d, LOCK_FILENAME), "utf8").trim()).toBe("200");
  });
  it("takes over a lock whose holder is gone, or that holds no pid", () => {
    for (const stale of ["200\n", "", "not a pid"]) {
      const d = dir();
      writeFileSync(join(d, LOCK_FILENAME), stale);
      const r = acquireDaemonLock(d, 100, () => false);
      expect(r.ok).toBe(true);
      expect(readFileSync(join(d, LOCK_FILENAME), "utf8").trim()).toBe("100");
    }
  });
  it("treats its own pid in the file as its own lock", () => {
    const d = dir();
    writeFileSync(join(d, LOCK_FILENAME), "100\n");
    expect(acquireDaemonLock(d, 100, () => true).ok).toBe(true);
  });
  it("release leaves a lock another process has since taken", () => {
    const d = dir();
    const r = acquireDaemonLock(d, 100, () => false);
    writeFileSync(join(d, LOCK_FILENAME), "300\n");
    if (r.ok) r.release();
    expect(readFileSync(join(d, LOCK_FILENAME), "utf8").trim()).toBe("300");
  });
});
```

- [ ] **Step 2:** Run; expect FAIL (module missing).
- [ ] **Step 3: Implement** `src/daemon-lock.ts`:

```ts
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** One daemon per instance: the file holds the pid of the daemon that serves it. */
export const LOCK_FILENAME = "daemon.lock";

export type LockResult = { ok: true; release: () => void } | { ok: false; holder: number };

function holderOf(path: string): number | null {
  try {
    const n = Number(readFileSync(path, "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/**
 * Takes the instance's daemon lock for `pid`, or names the live process that holds it. A lock
 * whose holder is gone, or that holds no pid, is taken over: a daemon killed outright leaves its
 * file behind, and that must not keep the instance down. Two daemons on one instance each resume
 * the other's open claims, which started two builders in one worktree on 2026-12-01.
 */
export function acquireDaemonLock(
  dir: string,
  pid: number,
  pidAlive: (pid: number) => boolean,
): LockResult {
  const path = join(dir, LOCK_FILENAME);
  try {
    writeFileSync(path, `${pid}\n`, { flag: "wx" });
  } catch {
    const holder = holderOf(path);
    if (holder !== null && holder !== pid && pidAlive(holder)) return { ok: false, holder };
    writeFileSync(path, `${pid}\n`);
  }
  return {
    ok: true,
    release: () => {
      if (holderOf(path) !== pid) return;
      try {
        unlinkSync(path);
      } catch {
        // Already gone: nothing to release.
      }
    },
  };
}
```

- [ ] **Step 4:** Run; expect PASS. **Step 5:** Commit `feat(daemon): a lock file allows one daemon per instance (#22)`.

### Task 2: `foreman run` takes the lock

**Files:** Modify `src/cli/daemon.ts`.

- [ ] **Step 1:** Read `runDaemon`: the `--once` path (it exits after `runOnce`) and the long-running path (it writes `state.json` and installs signal handlers; find where it exits). Find the existing `pidAlive` helper used by `start` in `src/cli/main.ts` (or an equivalent in `src/status.ts`); reuse it, moving it to a shared module only if it is not importable.
- [ ] **Step 2:** Directly after the `repoError` exit and the endpoint clash block, and before anything is written to `state.json`, insert (skipped for `--once --dry-run`, which writes nothing):

```ts
  // One daemon per instance. Two each resume the other's open claims and start a second builder
  // in the same worktree (issue #22: launchd's daemon and one from `foreman start` on 2026-12-01).
  const lock = o.once && o.dryRun ? null : acquireDaemonLock(STATE_DIR, process.pid, pidAlive);
  if (lock && !lock.ok) {
    process.stderr.write(
      `foreman: instance ${instance.name} is already served by pid ${lock.holder}; stop it first\n`,
    );
    process.exit(2);
  }
  if (lock?.ok) process.on("exit", () => lock.release());
```

- [ ] **Step 3:** `pnpm typecheck && pnpm test`; then a manual check recorded in the commit message body: with a temp `FOREMAN_HOME`-style instance is not available in tests, so instead add a unit test only if `runDaemon` has an existing test harness; otherwise state "wiring not unit-tested; covered by Task 1's tests and Task 5's live check". **Commit** `feat(daemon): foreman run refuses to start while another daemon serves the instance (#22)`.

### Task 3: `start` and `restart` defer to launchd

**Files:** Modify `src/cli/main.ts` (`start`, `restart`).

- [ ] **Step 1:** In `start`, after the existing `state.json` check, add: if `await launchdInstalled(launchdLabel(instance.name))` (from `../launchd-status.ts` and `./launchd.ts`; check the exact names and whether `start` must become async; it is called from a `switch` that already awaits other commands), print `launchd manages ${instance.name}: it starts the daemon itself. Use "launchctl kickstart -k gui/<uid>/<label>" to restart it now.` with the real uid and label, and return 1. Do not spawn.
- [ ] **Step 2:** In `restart`, when launchd is installed: run the existing stop, remove the `STOP` file, print `stopped; launchd starts ${instance.name} again within a minute`, and return 0 without calling `start`.
- [ ] **Step 3:** Add tests if `src/cli/main.ts` has a harness for `start`/`restart` with injectable spawn and launchd checks; if it does not, extract the decision into a pure function `startPlan(launchd: boolean, running: number | null): "refuse-running" | "refuse-launchd" | "spawn"` with tests, and use it. **Commit** `fix(cli): start and restart do not spawn a second daemon beside launchd's (#22)`.

### Task 4: No session into a live one

**Files:** Create `src/live-session.ts`, `src/live-session.test.ts`; modify `src/loop.ts` (`runRole`, `Ctx`, the real context builder); modify `src/dispatch.ts` (`realSpawn`).

- [ ] **Step 1: Tests** for two pure functions:
  - `ledgerSessionIds(comments)`: every `<id>` from lines `session <id> on <host> role=…` (use `fmt.session` from `src/ledger.ts` to build fixtures), de-duplicated, in order.
  - `liveSessionPids(psOutput, ids)`: from `ps -axo pid=,command=` output, the pids whose command line contains `--session-id <id>` or `--resume <id>` for any `id` in `ids` and whose command contains `claude`. Fixture lines: a matching `claude -p … --session-id abc …`, a matching `--resume abc`, a `claude` line for another id, a non-claude line that happens to contain `abc`, leading spaces before the pid.
- [ ] **Step 2: Implement** both in `src/live-session.ts`.
- [ ] **Step 3: Wire it.** Add `liveSessions?: (ids: string[]) => Promise<number[]>` to `Ctx` (optional; absent means "none", so every existing test is unchanged). In the real context builder supply it as: run `ps -axo pid=,command=` via `realExec`, return `liveSessionPids(stdout, ids)`, and return `[]` if `ps` fails. At the top of `runRole`, after the dry-run return and before `prepareSession`:

```ts
  // Issue #22: a session process for this issue is still running (a second daemon started it,
  // or this daemon lost track of it). Starting another would put two sessions in one worktree.
  // Start nothing and leave the claim open; the next tick looks again. Never kill it.
  const live = ctx.liveSessions
    ? await ctx.liveSessions(ledgerSessionIds(r.issue.comments))
    : [];
  if (live.length > 0) {
    log("warn", "live session for this issue; not starting another", {
      issue: r.issue.number,
      role: r.role,
      pids: live,
    });
    return;
  }
```

  Add one `runOnce` test in `src/loop.test.ts` (copy the plumbing of the existing endpoint `runOnce` tests, including their `okExec`): an issue with an open builder claim on this host and a `session <id> on <host>` line, `liveSessions` returning `[4242]`: the spawn double records no call. With `liveSessions` returning `[]` the session is spawned.
- [ ] **Step 4: `realSpawn`** (`src/dispatch.ts`): in the `child.on("error", …)` handler, call the existing `kill()` before `done(...)`, so a spawn that resolves through `error` never leaves a child running. If a test harness for `realSpawn` exists, add a case; otherwise note it in the report.
- [ ] **Step 5:** Commit `feat(loop): no session starts while a session process for the same issue is alive (#22)`.

### Task 5: Document, verify live, open the PR

- [ ] **Step 1:** README: in the section that covers running the daemon (find `foreman start` / `launchd install`), add: one daemon per instance is enforced by `<instance>/daemon.lock`; a second `foreman run` exits naming the pid that serves it; `start` and `restart` leave a launchd-managed instance to launchd; a session is never started while a process for the same issue's session is alive. Update `CLAUDE.md`'s "Never run two daemons on one instance" sentence to say the daemon now refuses it.
- [ ] **Step 2: Live check, read-only and harmless.** In a temporary directory create a fake instance only if the CLI allows pointing at one without touching `~/.foreman` (`FOREMAN_CONFIG` or `-p` with a home override; read `src/instance.ts`). If it does not, skip and say so. Do NOT start, stop or signal any real daemon, and do not touch `~/.foreman/mc-v2` or `~/.foreman/famis-v2`.
- [ ] **Step 3:** `pnpm lint && pnpm typecheck && pnpm test`; `git diff origin/main...HEAD -- src | grep '^+' | grep -nE "process\.kill\("` must show only the `kill()` call inside `realSpawn`'s own child handling, if any.
- [ ] **Step 4:** Commit docs as `docs(daemon): one daemon per instance, enforced (#22)`. Do not push; the controller opens the PR.
