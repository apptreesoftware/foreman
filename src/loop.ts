import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { nextActivePhase } from "./active-phase.ts";
import { artifactIndex, readArchivedPrs } from "./artifacts.ts";
import { describeBoard } from "./board.ts";
import { ensurePlanLabels } from "./bootstrap/labels.ts";
import { budgetUpdate } from "./budget.ts";
import { conflictOn } from "./claim.ts";
import type { ForemanConfig } from "./config.ts";
import { resumeSettledDecisions } from "./decisions.ts";
import {
  branchFor,
  type DispatchRequest,
  dispatchWithRetry,
  ensureWorktree as realEnsureWorktree,
  removeWorktree as realRemoveWorktree,
  realSpawn,
  type SessionResult,
  type Spawner,
  transcriptPath,
} from "./dispatch.ts";
import {
  type DoctorReport,
  doctorHash,
  realDoctor,
  repoSettingsText,
  scheduleDoctor,
  writeDoctorReport,
} from "./doctor.ts";
import { checkEndpoint, realTunnelFetch } from "./endpoint.ts";
import type { Exec } from "./exec.ts";
import { realExec } from "./exec.ts";
import { appendFeed, type FeedEntry } from "./feed.ts";
import { effortOf, type GitHubApi, modelOf, phaseOf } from "./github.ts";
import type { HookName, HookResult } from "./hooks.ts";
import { fileHookLog, parseSessionEnv, runHook } from "./hooks.ts";
import { prLookupWanted, resolveLookup } from "./issue-prs.ts";
import { fmt, openClaim, parseClaim, planAppliedAt, plannerStage } from "./ledger.ts";
import { ledgerSessionIds, liveSessionPids } from "./live-session.ts";
import { log } from "./log.ts";
import { createNotifier, type NotifyPort, noopNotify } from "./notify.ts";
import {
  fillPlanBody,
  hasPlanPlaceholder,
  offTargetBlockReason,
  offTargetWhy,
  PlanIssuesSchema,
  parseDirectionCritical,
  parseSpecPath,
  planPhaseNumber,
  planPlaceholderErrors,
} from "./phase.ts";
import { matchedSkipLabels } from "./pick.ts";
import { fetchOrigin, listPlanFilesOnMain, readPlanFileOnMain } from "./plans.ts";
import { graphqlBudget, preflight } from "./preflight.ts";
import { PREREQUISITE_LABEL, prerequisiteBody, prerequisiteFor } from "./prerequisites.ts";
import { PACKAGE_ROOT, writeSessionFiles } from "./prompts.ts";
import { ledgerInterrupt } from "./release.ts";
import {
  defaultRepoConfig,
  type Endpoint,
  type RepoConfig,
  resolveTargetBranch,
} from "./repo-config.ts";
import {
  endReason,
  exhaustedResetAt,
  formatResetAt,
  pauseUntil,
  USAGE_LIMIT_REASON,
} from "./session-end.ts";
import {
  appendMerge,
  appendSession,
  readMerges,
  readSessions,
  type SessionLogEntry,
  todayStats,
} from "./sessions.ts";
import { plan } from "./state.ts";
import {
  type Board,
  type CurrentSession,
  EFFORT_DEFAULT_LEVEL,
  type EffortLevel,
  type StateStore,
  type StopMode,
} from "./state-file.ts";
import type { Activity } from "./stream.ts";
import type { Action, Epic, Issue, PullRequest, Role, Snapshot } from "./types.ts";

/** Activity lands in state.json at most this often; the feed file is appended per event. */
export const ACTIVITY_FLUSH_MS = 2000;

export interface Ctx {
  cfg: ForemanConfig;
  gh: GitHubApi;
  exec: Exec;
  spawn: Spawner;
  /** Push notifications; `noopNotify` when `notify` is absent from foreman.json. */
  notify: NotifyPort;
  dryRun: boolean;
  stateDir: string;
  /** Where validator screenshots are archived: `<artifactsDir>/<pr>/`. */
  artifactsDir: string;
  copyDir: (src: string, dest: string) => Promise<void>;
  login: string;
  readFile: (absPath: string) => string | null;
  /** Repo-relative `*.issues.json` paths on `origin/<targetBranch>`. */
  planFiles: () => Promise<string[]>;
  /** Content of a repo-relative path on `origin/<targetBranch>`, or null when it is not there. */
  readPlanFile: (repoRelPath: string) => Promise<string | null>;
  /**
   * Why a session that needs the repository's endpoint cannot start now, or null when it can.
   * Absent means nothing is checked, which is every repository that declares no endpoint.
   */
  checkEndpoint?: (e: Endpoint) => Promise<string | null>;
  ensureWorktree: (
    cfg: ForemanConfig,
    issue: number,
    branch: string,
    exec: Exec,
  ) => Promise<string>;
  removeWorktree: (cfg: ForemanConfig, issue: number, exec: Exec) => Promise<void>;
  transcriptExists: (worktree: string, sessionId: string) => boolean;
  now: () => string;
  /** Aborted when the operator requests stop or abort. */
  signal: AbortSignal;
  stopMode: () => StopMode | null;
  /** The daemon's state.json writer; null for --once runs and tests. */
  state: Pick<StateStore, "patch" | "get"> | null;
  /** `.foreman/config.json` from the served repo; defaults when the repo has none. */
  repo: RepoConfig;
  /**
   * The branch the foreman builds into: `.foreman/config.json` `targetBranch`, else the repo's
   * GitHub default branch (`main`, `trunk`, ...). Empty while that lookup has not succeeded yet:
   * `runOnce` retries it and parks until it does, rather than guess.
   */
  targetBranch: string;
  /** This foreman instance's name (`-p`/`FOREMAN_INSTANCE`/cwd match); passed to every hook. */
  instance: string;
  /** Appends one line per hook run to `<stateDir>/logs/hooks.log`. */
  hookLog: (line: string) => void;
  /**
   * Runs one `foreman doctor` against the clone's `.foreman/`; absent in tests that do not care.
   * `runOnce` starts it in the background whenever `doctorHash` changes, never gating a claim.
   */
  doctor?: () => Promise<DoctorReport>;
  /**
   * Pids of live `claude` processes carrying any of these session ids. Absent means none, which
   * is every test that does not care; the real context asks `ps`.
   */
  liveSessions?: (ids: string[]) => Promise<number[]>;
}

export function realCtx(
  cfg: ForemanConfig,
  gh: GitHubApi,
  login: string,
  dryRun: boolean,
  stateDir: string,
  control: { signal: AbortSignal; stopMode: () => StopMode | null; state: Ctx["state"] },
  repo: RepoConfig = defaultRepoConfig(),
  targetBranch = "main",
  instance = "default",
  hookLog: Ctx["hookLog"] = fileHookLog(stateDir),
): Ctx {
  // The closures read `ctx.targetBranch` when they run, not the parameter: a daemon that started
  // before the default branch could be resolved fills it in on a later tick.
  const ctx: Ctx = {
    cfg,
    gh,
    ...control,
    exec: realExec,
    spawn: realSpawn,
    // A dry run must stay silent: it reports what it would do without doing it, so it has no
    // business waking the owner's phone.
    notify: dryRun
      ? noopNotify
      : createNotifier(cfg.notify, {
          fetch: globalThis.fetch,
          exec: realExec,
          stateDir,
          repo: cfg.repo,
          host: cfg.host,
          instance,
        }),
    dryRun,
    stateDir,
    artifactsDir: join(stateDir, "artifacts"),
    copyDir: async (src, dest) => {
      await cp(src, dest, { recursive: true, force: true });
    },
    login,
    readFile: (p) => (existsSync(p) ? readFileSync(p, "utf8") : null),
    planFiles: () =>
      listPlanFilesOnMain(realExec, cfg.repoDir, repo.plans.dir, `origin/${ctx.targetBranch}`),
    readPlanFile: (p) => readPlanFileOnMain(realExec, cfg.repoDir, p, `origin/${ctx.targetBranch}`),
    checkEndpoint: (e) =>
      checkEndpoint(e, { fetch: realTunnelFetch, exec: realExec, worktreesDir: cfg.workDir }),
    ensureWorktree: (c, issue, branch, exec) =>
      realEnsureWorktree(c, issue, branch, exec, undefined, repo.setup, ctx.targetBranch),
    removeWorktree: realRemoveWorktree,
    transcriptExists: (w, s) => existsSync(transcriptPath(w, s)),
    liveSessions: async (ids) => {
      const ps = await realExec("ps", ["-axo", "pid=,command="]);
      return ps.code === 0 ? liveSessionPids(ps.stdout, ids) : [];
    },
    now: () => new Date().toISOString(),
    repo,
    targetBranch,
    instance,
    hookLog,
    doctor: () =>
      realDoctor(
        {
          cfg,
          repo,
          targetBranch: ctx.targetBranch || "main",
          stateDir,
          replaySessions: null,
        },
        realSpawn,
        ctx.signal,
      ),
  };
  return ctx;
}

/** Why a tick parks while the default branch is still unknown. */
export const UNRESOLVED_TARGET = "could not resolve the default branch";

/**
 * Resolves `ctx.targetBranch` for a daemon that started while `gh` could not answer. No-op once
 * it is set, so a healthy daemon, or a repository that names its `targetBranch`, never asks. A
 * failure leaves it empty for the next tick to try again.
 */
export async function ensureTargetBranch(ctx: Ctx): Promise<void> {
  if (ctx.targetBranch) return;
  try {
    ctx.targetBranch = await resolveTargetBranch(ctx.repo, () => ctx.gh.defaultBranch());
  } catch {
    // still unknown; try again next tick
  }
}

/**
 * Refetches the viewer login for a daemon that started before `gh` was authenticated. No-op
 * once `ctx.login` is set, so a healthy daemon never re-fetches it. Preflight's `gh auth status`
 * check inside `runOnce` keeps any write from reaching GitHub while the login is still empty, so
 * a repeated failure here is harmless — the next tick just tries again.
 */
export async function ensureLogin(ctx: Ctx): Promise<void> {
  if (ctx.login) return;
  try {
    ctx.login = await ctx.gh.viewerLogin();
  } catch {
    // still unauthenticated; try again next tick
  }
}

/**
 * Whether an open PR is the foreman's to work: aimed at the target branch, from a branch that is
 * neither the target nor `main`/`master` (`offTargetWhy` says why not).
 */
export function workablePR(p: PullRequest, target: string): boolean {
  return offTargetWhy(p, target) === null;
}

export async function buildSnapshot(ctx: Ctx): Promise<Snapshot> {
  // Without a target every PR would be filtered out, which reads as "nothing open" rather than
  // "unknown"; `runOnce` parks first, so this only guards the page's and ctl's own snapshots.
  await ensureTargetBranch(ctx);
  if (!ctx.targetBranch) throw new Error(UNRESOLVED_TARGET);
  const issues = await ctx.gh.listIssues("open");
  // A PR aimed at any other branch, or from a protected one, is not the foreman's: kept out of
  // `prs`, it is never paired with a task, reviewed, rebased, rerun or merged, and never moves the
  // idle fingerprint. It is kept aside only so the planner can say why its task goes nowhere.
  const all = await ctx.gh.listOpenPRs();
  const open = all.filter((p) => !p.isDraft);
  // Drafts are only shown on the page beside their issue; nothing schedules on them.
  const draftPRs = all.filter((p) => p.isDraft);
  const prs = open.filter((p) => workablePR(p, ctx.targetBranch));
  const offTargetPRs = open.filter((p) => !workablePR(p, ctx.targetBranch));
  const epics: Epic[] = [];
  for (const e of issues.filter((i) => i.labels.includes("epic"))) {
    const subs = await ctx.gh.subIssues(e.number);
    const specPath = parseSpecPath(e.body);
    const specText = specPath ? ctx.readFile(join(ctx.cfg.repoDir, specPath)) : null;
    epics.push({
      number: e.number,
      phase: phaseOf(e.labels) ?? 99,
      labels: e.labels,
      status: e.status,
      state: e.state,
      taskNumbers: subs.map((t) => t.number),
      taskTitles: Object.fromEntries(subs.map((t) => [t.number, t.title])),
      directionCritical: specText ? parseDirectionCritical(specText) : false,
      specPath,
    });
  }
  const branchLastCommitAt: Record<number, string | null> = {};
  for (const i of issues) {
    const open = openClaim(i.comments);
    if (open && open.claim.host !== ctx.cfg.host)
      branchLastCommitAt[i.number] = await ctx.gh.branchLastCommitAt(branchFor(i.number, i.title));
  }
  return {
    host: ctx.cfg.host,
    now: ctx.now(),
    issues,
    prs,
    epics,
    branchLastCommitAt,
    targetBranch: ctx.targetBranch,
    offTargetPRs,
    draftPRs,
  };
}

/**
 * Places the merged PR of each shown done task the board could not: one `gh pr list --state
 * merged` read, only when such a task exists. Found PRs go straight onto `board.issuePrs`; every
 * looked-up issue is remembered, a miss as null, so no issue is asked about twice. A failed read
 * remembers nothing, and the next try waits an hour.
 */
async function lookUpMergedPRs(
  ctx: Ctx,
  board: Board,
  s: Snapshot,
  sessions: SessionLogEntry[],
  prev: { prLookup: Record<string, number | null>; prLookupFailedAt: string | null },
): Promise<{ prLookup: Record<string, number | null>; prLookupFailedAt: string | null }> {
  const { prLookup, prLookupFailedAt } = prev;
  const wanted = prLookupWanted(board, s, sessions, prLookup);
  if (!wanted.length) return prev;
  const now = ctx.now();
  if (prLookupFailedAt && Date.parse(now) - Date.parse(prLookupFailedAt) < 60 * 60_000) return prev;
  try {
    const found = resolveLookup(wanted, await ctx.gh.listMergedPRs());
    for (const [n, pr] of Object.entries(found))
      if (pr !== null) board.issuePrs[n] = { pr, draft: false, open: false };
    return { prLookup: { ...prLookup, ...found }, prLookupFailedAt: null };
  } catch (err) {
    log("warn", "merged PR lookup failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return { prLookup, prLookupFailedAt: now };
  }
}

async function setStatus(ctx: Ctx, issue: Issue, status: Issue["status"] & string): Promise<void> {
  if (issue.itemId) await ctx.gh.setStatus(issue.itemId, status);
  else log("warn", "issue not on board; status not set", { issue: issue.number, status });
}

// conflictOn only sees claims already present in the fetched issue's comments. A real GitHub
// re-fetch after gh.comment() picks up the comment we just posted, but that isn't guaranteed
// (eventual consistency, or a stub in tests), so merge our own pending claim in locally before
// checking for a race with another host's claim.
function withOwnClaim(issue: Issue, body: string, at: string, login: string): Issue {
  return { ...issue, comments: [...issue.comments, { author: login, body, createdAt: at }] };
}

interface RunRole {
  issue: Issue;
  role: Role;
  pr: number | null;
  round: number;
  resumeSessionId: string | null;
  notes: string;
  rebase?: boolean;
  /** Which stage a planner session was told it is in; unset for every other role. */
  stage?: "research" | "draft";
}

/**
 * The model a session on this issue runs as: the issue's `model:<name>` label, else the
 * owner's live override, else `model` from foreman.json.
 */
export function modelFor(ctx: Ctx, labels: string[]): string {
  return modelOf(labels) ?? ctx.state?.get().model ?? ctx.cfg.model;
}

/**
 * The effort a session on this issue runs at: the issue's `effort:<level>` label, else the fixed
 * default. Unlike the model there is no live override or foreman.json knob — any level other
 * than the default is chosen for one task.
 */
export function effortFor(labels: string[]): EffortLevel {
  return effortOf(labels) ?? EFFORT_DEFAULT_LEVEL;
}

/** The daily session cap this tick enforces: the owner's live override, else foreman.json's. */
export function capFor(ctx: Ctx): number {
  return ctx.state?.get().maxSessionsPerDay ?? ctx.cfg.maxSessionsPerDay;
}

/**
 * The comparable half of a `sessions.log` line: what the session ran as and what it spent getting
 * there. `activity.model` is the id the CLI reported at init (`claude-opus-5`), which is what
 * makes opus-vs-sonnet comparable; the dispatched name is the fallback for a session that never
 * emitted an init event.
 */
function sessionMetrics(
  result: SessionResult,
  current: CurrentSession,
  model: string,
): Pick<SessionLogEntry, "model" | "turns" | "durationMinutes" | "denials" | "subtype"> {
  return {
    model: current.activity?.model ?? model,
    turns: result.numTurns,
    durationMinutes: Math.round(result.durationMs / 6_000) / 10,
    denials: result.denials,
    subtype: result.subtype,
  };
}

type HookFn = (name: HookName) => Promise<HookResult>;

interface SessionSetup {
  worktree: string;
  sessionId: string;
  resume: boolean;
  notes: string;
  sessionEnv: ReturnType<typeof parseSessionEnv>;
  files: ReturnType<typeof writeSessionFiles>;
  hook: HookFn;
}

/**
 * Everything between the claim and the first `claude` spawn: the worktree (and the repo's `setup`
 * command inside it), the resume decision, the repo's session hooks, and the prompt and settings
 * files composed from the worktree's `.foreman/`. Every step of it can throw, which is why it is
 * one function `runRole` can wrap. `held` carries the hook runner back out the moment there is a
 * worktree to run it in, so the failure path can still run `after-session`.
 */
async function prepareSession(
  ctx: Ctx,
  r: RunRole,
  branch: string,
  held: { hook: HookFn | null },
): Promise<SessionSetup> {
  const { cfg, gh } = ctx;
  const worktree = await ctx.ensureWorktree(cfg, r.issue.number, branch, ctx.exec);
  let sessionId = r.resumeSessionId ?? randomUUID();
  let resume = r.resumeSessionId !== null;
  let notes = r.notes;
  if (resume && !ctx.transcriptExists(worktree, sessionId)) {
    notes = `Previous session ${sessionId} on ${cfg.host} has no local transcript. Read the Progress comments and the branch diff, then continue.\n${notes}`;
    sessionId = randomUUID();
    resume = false;
  }
  if (r.round > 1 && r.pr)
    await gh.removeLabels("pr", r.pr, ["reviewer:changes", "validator:failed"]);
  const hookCtx = {
    instance: ctx.instance,
    stateDir: ctx.stateDir,
    repoDir: cfg.repoDir,
    role: r.role,
    issue: r.issue.number,
    pr: r.pr,
    worktree,
    round: r.round,
  };
  const hook: HookFn = (name) => runHook(name, worktree, hookCtx, ctx.exec, { log: ctx.hookLog });
  held.hook = hook;
  // Spec §6: after-session also runs before the next session on the same worktree, so whatever a
  // crashed session left behind is undone before this one starts.
  await hook("after-session");
  const env = await hook("session-env");
  if (env.ran && env.code !== 0)
    throw new Error(`session-env hook failed (${env.code}): ${env.stderr.trim().slice(-500)}`);
  const sessionEnv = parseSessionEnv(env);
  const before = await hook("before-session");
  if (before.ran && before.code !== 0)
    throw new Error(
      `before-session hook failed (${before.code}): ${before.stderr.trim().slice(-500)}`,
    );
  // The base prompt and base settings this package ships, composed with the served repo's
  // `.foreman/rules.md`, `.foreman/roles/<role>.md` and `.foreman/settings.json`, written where
  // `claude -p` is pointed at them. Regenerated per dispatch, so an edit to either side lands on
  // the next session without restarting the daemon.
  const files = writeSessionFiles(ctx.stateDir, worktree, r.role, ctx.repo, ctx.targetBranch);
  return { worktree, sessionId, resume, notes, sessionEnv, files, hook };
}

/**
 * A setup failure lands here, after the claim comment and the assignment are already on the issue.
 * Left to throw it reached `runForever`'s catch, and the next tick saw our own open claim and
 * dispatched the same role into the same failure — every tick, for ever, with nothing labelled,
 * released or notified. So: close the ledger entry, block the issue with what failed, tell the
 * owner, and return so the tick carries on. No attempt counting across ticks — a broken hook or a
 * broken worktree is the operator's to fix, and `blocked` is how they are asked.
 */
async function blockOnSetupFailure(
  ctx: Ctx,
  r: RunRole,
  err: unknown,
  hook: HookFn | null,
): Promise<void> {
  const { cfg, gh } = ctx;
  const message = err instanceof Error ? err.message : String(err);
  const firstLine = message.split("\n")[0]?.trim() || message;
  log("error", "session setup failed; blocking the issue", {
    issue: r.issue.number,
    role: r.role,
    error: message,
  });
  if (hook) {
    // Best-effort: after-session is the repo's undo, and a setup that got as far as a worktree may
    // already have changed it. Its own failure must not take the bookkeeping below down with it.
    try {
      await hook("after-session");
    } catch (e) {
      log("warn", "after-session failed after a setup failure", {
        issue: r.issue.number,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  await gh.comment("issue", r.issue.number, fmt.released(cfg.host, `setup failed: ${firstLine}`));
  await gh.unassign(r.issue.number, ctx.login);
  await gh.addLabels("issue", r.issue.number, ["blocked"]);
  await gh.comment(
    "issue",
    r.issue.number,
    `blocked by foreman@${cfg.host}: ${message.slice(0, 1500)}`,
  );
  await ctx.notify.send({
    kind: "blocked",
    issue: r.issue.number,
    title: r.issue.title,
    reason: `setup failed: ${firstLine}`,
  });
  ctx.state?.patch({ current: null });
}

/** Resolves "skipped" when the live-session backstop started nothing; undefined otherwise. */
async function runRole(ctx: Ctx, r: RunRole): Promise<"skipped" | undefined> {
  const { cfg, gh } = ctx;
  if (ctx.dryRun) {
    log("info", "dry-run: would dispatch", {
      issue: r.issue.number,
      role: r.role,
      pr: r.pr,
      round: r.round,
      resume: r.resumeSessionId,
    });
    return;
  }
  // Issue #22: a session process for this issue is still running (a second daemon started it,
  // or this daemon lost track of it). Starting another would put two sessions in one worktree.
  // Start nothing and leave the claim open; the next tick looks again. Never kill it.
  // runOnce already plans around such an issue; this is the backstop for one that started since.
  const live = ctx.liveSessions ? await ctx.liveSessions(ledgerSessionIds(r.issue.comments)) : [];
  if (live.length > 0) {
    log("warn", "live session for this issue; not starting another", {
      issue: r.issue.number,
      role: r.role,
      pids: live,
    });
    return "skipped";
  }
  const prs = await gh.listOpenPRs();
  const branch =
    prs.find((p) => p.number === r.pr && workablePR(p, ctx.targetBranch))?.headRefName ??
    branchFor(r.issue.number, r.issue.title);
  const held: { hook: HookFn | null } = { hook: null };
  let setup: SessionSetup;
  try {
    setup = await prepareSession(ctx, r, branch, held);
  } catch (err) {
    await blockOnSetupFailure(ctx, r, err, held.hook);
    return;
  }
  const { worktree, sessionId, resume, notes, sessionEnv, files, hook } = setup;
  // Spec §6: the hooks bracket this one dispatch, not each attempt. `session-env` and
  // `before-session` ran once above; `dispatchWithRetry` below may spawn `claude` up to
  // `limits.attempts` times inside that bracket, and `after-session` runs once when the last of
  // them is done.
  // Controller ruling (Task 6 review): always dispatch with attempt: 1 — dispatchWithRetry owns
  // retry counting internally, and no attempt count carries across loop iterations.
  const req: DispatchRequest = {
    role: r.role,
    issue: r.issue.number,
    pr: r.pr,
    title: r.issue.title,
    specPath: parseSpecPath(r.issue.body),
    worktree,
    branch,
    sessionId,
    resume,
    attempt: 1,
    round: r.round,
    notes,
    env: sessionEnv.env,
    promptLines: sessionEnv.promptLines,
    promptPath: files.promptPath,
    settingsPath: files.settingsPath,
    rebase: r.rebase === true,
    // Read per dispatch, so a label set mid-run applies from the issue's next session.
    effort: effortFor(r.issue.labels),
    ...(ctx.repo.endpoint?.roles.some((role) => role === r.role)
      ? { endpoint: { url: ctx.repo.endpoint.url, port: ctx.repo.endpoint.port } }
      : {}),
  };
  const started = Date.now();
  let current: CurrentSession = {
    issue: r.issue.number,
    title: r.issue.title,
    role: r.role,
    pr: r.pr,
    round: r.round,
    attempt: 1,
    sessionId,
    resume,
    worktree,
    branch,
    childPid: null,
    startedAt: ctx.now(),
    deadlineAt: new Date(started + cfg.wallClockMinutes * 60_000).toISOString(),
    activity: null,
  };
  const setCurrent = (p: Partial<CurrentSession>) => {
    current = { ...current, ...p };
    ctx.state?.patch({ current });
  };
  setCurrent({});
  if (ctx.state) {
    const st = ctx.state.get();
    ctx.state.patch({ activePhase: nextActivePhase(st.activePhase, st.board, current) });
  }
  let flushTimer: NodeJS.Timeout | null = null;
  let dirty = false;
  const flush = () => {
    flushTimer = null;
    if (!dirty) return;
    dirty = false;
    ctx.state?.patch({ current });
  };
  let feedWarned = false;
  const onActivity = (activity: Activity, entries: FeedEntry[]) => {
    current = { ...current, activity };
    dirty = true;
    if (!flushTimer) {
      flushTimer = setTimeout(flush, ACTIVITY_FLUSH_MS);
      flushTimer.unref();
    }
    for (const e of entries) {
      try {
        appendFeed(ctx.stateDir, current.sessionId, e);
      } catch (err) {
        if (!feedWarned) {
          feedWarned = true;
          log("warn", "feed append failed; continuing without the feed", {
            sessionId: current.sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  };
  // The owner can change the model from the page or `ctl model` mid-run; it lands in state.json
  // and is read here, per dispatch, so it takes effect without restarting the daemon. A
  // `model:<name>` label on the issue outranks both, for every role that runs on it.
  const model = modelFor(ctx, r.issue.labels);
  let result: SessionResult;
  try {
    result = await dispatchWithRetry(
      req,
      { ...cfg, model },
      {
        spawn: ctx.spawn,
        signal: ctx.signal,
        checks: ctx.repo.checks,
        targetBranch: ctx.targetBranch,
        onSpawn: (pid) => setCurrent({ childPid: pid }),
        onActivity,
        onAttempt: async (a) => {
          setCurrent({
            attempt: a.attempt,
            sessionId: a.sessionId,
            resume: a.resume,
            childPid: null,
            activity: null,
          });
          await gh.comment("issue", a.issue, fmt.session(a.sessionId, cfg.host, a.role, a.attempt));
        },
      },
      ctx.repo.limits.attempts,
    );
  } finally {
    // Unconditional, even on a throw, a session that never ran (dispatchWithRetry itself
    // throwing) or an operator abort: whatever the served repo's after-session hook undoes must
    // not survive into the next session on this worktree.
    await hook("after-session");
  }
  if (flushTimer) clearTimeout(flushTimer);
  flush();
  const minutes = Math.round((Date.now() - started) / 60_000);
  // Outcome wins over interrupted: a child that printed its structured result JSON just before
  // the kill landed did finish its work, so it takes the normal completion path below (comment +
  // applyOutcome) rather than the interrupt bookkeeping — on `abort` that means the interrupt
  // path's unassign/Ready reset is deliberately skipped, because the work is done.
  if (!result.outcome && result.interrupted) {
    const mode = ctx.stopMode() ?? "stop";
    appendSession(ctx.stateDir, {
      t: ctx.now(),
      host: cfg.host,
      role: r.role,
      issue: r.issue.number,
      sessionId: result.sessionId,
      attempt: current.attempt,
      costUsd: result.costUsd,
      outcome: mode === "abort" ? "aborted" : "interrupted",
      title: r.issue.title,
      ...sessionMetrics(result, current, model),
    });
    try {
      const writes = await ledgerInterrupt(gh, {
        mode,
        host: cfg.host,
        login: ctx.login,
        issue: r.issue.number,
        role: r.role,
        round: r.round,
        sessionId: result.sessionId,
        minutes,
      });
      log("info", "session interrupted by operator", { issue: r.issue.number, mode, writes });
      ctx.state?.patch({ current: null, unfinished: null });
    } catch (err) {
      log("error", "interrupt bookkeeping failed; recorded as unfinished", {
        issue: r.issue.number,
        mode,
        error: err instanceof Error ? err.message : String(err),
      });
      ctx.state?.patch({ current: null, unfinished: { ...current, mode } });
    }
    return;
  }
  if (!result.outcome && result.end?.cause === "usage_limit") {
    await pauseForUsageLimit(ctx, r, result, current, model);
    return;
  }
  // A session can return its outcome on the very turn its window runs out; the next one would
  // be refused on its first turn, so the pause starts now all the same.
  const spentReset = current.activity ? exhaustedResetAt(current.activity) : null;
  if (result.outcome && spentReset) setPause(ctx, pauseUntil(spentReset, ctx.now()));
  if (result.interrupted && result.outcome) {
    const mode = ctx.stopMode() ?? "stop";
    log("info", "session finished despite interrupt; applying its outcome", {
      issue: r.issue.number,
      mode,
    });
  }
  appendSession(ctx.stateDir, {
    t: ctx.now(),
    host: cfg.host,
    role: r.role,
    issue: r.issue.number,
    sessionId: result.sessionId,
    attempt: req.attempt,
    costUsd: result.costUsd,
    outcome: result.outcome?.outcome ?? result.subtype,
    title: r.issue.title,
    ...sessionMetrics(result, current, model),
  });
  await gh.comment(
    "issue",
    r.issue.number,
    fmt.finished(
      result.sessionId,
      cfg.host,
      result.outcome?.outcome ?? result.subtype,
      result.numTurns,
      result.costUsd,
      minutes,
    ),
  );
  ctx.state?.patch({ current: null });
  await applyOutcome(ctx, r, result, worktree);
}

function setPause(ctx: Ctx, until: string): void {
  ctx.state?.patch({ pausedUntil: until, pauseReason: USAGE_LIMIT_REASON });
  log("warn", "Claude usage limit spent; dispatching paused", { until });
}

/**
 * The API stopped the session, not the task: nothing is wrong with the issue, so it is neither
 * blocked nor released. Like an operator `stop`, the claim stays open — assignee, worktree and
 * session id all kept — and the first tick after the reset resumes it with its context intact,
 * as a new dispatch that counts nothing against `limits.attempts`. Releasing it instead would
 * lose the fix-round labels `prepareSession` already removed. No `finished` comment, which
 * would close the claim; one short note says what happened and when work resumes.
 */
async function pauseForUsageLimit(
  ctx: Ctx,
  r: RunRole,
  result: SessionResult,
  current: CurrentSession,
  model: string,
): Promise<void> {
  const { cfg, gh } = ctx;
  const until = pauseUntil(result.end?.resetsAt ?? null, ctx.now());
  setPause(ctx, until);
  appendSession(ctx.stateDir, {
    t: ctx.now(),
    host: cfg.host,
    role: r.role,
    issue: r.issue.number,
    sessionId: result.sessionId,
    attempt: current.attempt,
    costUsd: result.costUsd,
    outcome: "usage_limit",
    title: r.issue.title,
    ...sessionMetrics(result, current, model),
  });
  await gh.comment(
    "issue",
    r.issue.number,
    fmt.usageLimit(result.sessionId, cfg.host, formatResetAt(until, ctx.now())),
  );
  ctx.state?.patch({ current: null });
}

// Role sessions cannot write outside their worktree (`--permission-mode dontAsk` denies it even
// for allowlisted mkdir/mv), so the validator leaves screenshots in
// `<worktree>/.validation-artifacts/<pr>/` and the foreman archives them here before the worktree
// is removed on merge.
async function archiveArtifacts(ctx: Ctx, worktree: string, pr: number | null): Promise<void> {
  if (!pr) return;
  const src = join(worktree, ".validation-artifacts", String(pr));
  if (!existsSync(src)) return;
  const dest = join(ctx.artifactsDir, String(pr));
  await ctx.copyDir(src, dest);
  log("info", "archived validation artifacts", { pr, dest });
}

async function blockWithNote(ctx: Ctx, r: RunRole, reason: string): Promise<void> {
  const n = r.issue.number;
  await ctx.gh.addLabels("issue", n, ["blocked"]);
  await ctx.gh.comment("issue", n, `blocked by ${r.role}: ${reason}`);
  await ctx.gh.unassign(n, ctx.login);
  await ctx.notify.send({ kind: "blocked", issue: n, title: r.issue.title, reason });
}

/**
 * The planner's stage and the note that tells it. Read from the epic's ledger, so a planner cut
 * short after the research stage is told the draft stage next time.
 */
function plannerStageNote(ctx: Ctx, issue: Issue): { stage: "research" | "draft"; notes: string } {
  const st = plannerStage(issue.comments);
  if (st.stage === "research")
    return {
      stage: "research",
      notes:
        "Stage: research. Write the research file and return researched. Do not write the plan or open a PR in this session.",
    };
  const nn = planPhaseNumber(issue.labels, parseSpecPath(issue.body) ?? "") ?? "NN";
  return {
    stage: "draft",
    notes: `Stage: draft. The research stage finished in session ${st.sessionId}. Read the newest ${ctx.repo.plans.dir}/*-phase-${nn}-research.md on this branch and build the plan from it; do not re-derive what it already records.`,
  };
}

async function applyOutcome(
  ctx: Ctx,
  r: RunRole,
  res: SessionResult,
  worktree: string,
): Promise<void> {
  const { gh, cfg } = ctx;
  const n = r.issue.number;
  const pr = res.outcome?.pr ?? r.pr;
  if (!res.outcome) {
    const excerpt = [res.resultText ?? "", res.stderr].join("\n").trim().slice(-1500);
    // Names what `classifyEnd` found; a session with no refusal keeps today's wording.
    const reason = endReason(res);
    await gh.addLabels("issue", n, ["blocked"]);
    await gh.comment(
      "issue",
      n,
      `blocked by foreman@${cfg.host}: ${reason}\n\n\`\`\`\n${excerpt}\n\`\`\``,
    );
    await gh.unassign(n, ctx.login);
    // The excerpt is session output — stderr, the model's last words — so it stays on GitHub.
    // Only the foreman's own one-line reason is pushed.
    await ctx.notify.send({ kind: "blocked", issue: n, title: r.issue.title, reason });
    return;
  }
  switch (res.outcome.outcome) {
    case "pr_opened": {
      // A PR aimed at another branch would never be paired with the task: In Review, it would
      // sit there for ever with nothing saying why. Blocked now, the owner sees the fix.
      const reason = pr === null ? null : await offTargetPrOpened(ctx, pr);
      if (reason) {
        await gh.addLabels("issue", n, ["blocked"]);
        await gh.comment("issue", n, `blocked by foreman@${cfg.host}: ${reason}`);
        await gh.unassign(n, ctx.login);
        await ctx.notify.send({ kind: "blocked", issue: n, title: r.issue.title, reason });
        break;
      }
      await setStatus(ctx, r.issue, "In Review");
      break;
    }
    case "researched": {
      // The planner's first stage: the research is committed and the epic stays assigned and In
      // Progress, so the next tick plans it again, now in the draft stage.
      if (r.role === "planner" && r.stage === "research") break;
      await blockWithNote(ctx, r, "returned researched outside the research stage");
      break;
    }
    case "blocked":
      await blockWithNote(ctx, r, res.outcome.notes);
      break;
    case "approved":
      if (pr) {
        await gh.addLabels("pr", pr, ["reviewer:approved"]);
        await gh.removeLabels("pr", pr, ["reviewer:changes"]);
      }
      break;
    case "changes_requested":
      if (pr) await gh.addLabels("pr", pr, ["reviewer:changes"]);
      break;
    case "passed":
      await archiveArtifacts(ctx, worktree, pr);
      if (pr) {
        await gh.addLabels("pr", pr, ["validator:passed"]);
        await gh.removeLabels("pr", pr, ["validator:failed"]);
      }
      break;
    case "failed":
      await archiveArtifacts(ctx, worktree, pr);
      if (pr) await gh.addLabels("pr", pr, ["validator:failed"]);
      break;
    case "phase_closed":
      await setStatus(ctx, r.issue, "In Review");
      await gh.addLabels("issue", n, ["needs-owner"]);
      await ctx.notify.send({
        kind: "phase_closed",
        epic: n,
        title: r.issue.title,
        review: firstIssueRef(res.outcome.notes),
      });
      break;
    // The plan is drafted; hand the epic back to the owner. `needs-owner` and the dropped
    // `agent-ready` are both gates on the next planner session — either one alone stops
    // a re-plan, so a failed write here cannot restart a $5 planning session by itself.
    case "plan_drafted":
      await gh.addLabels("issue", n, ["needs-owner"]);
      await gh.removeLabels("issue", n, ["agent-ready"]);
      await setStatus(ctx, r.issue, "In Review");
      await gh.unassign(n, ctx.login);
      await ctx.notify.send({
        kind: "plan_drafted",
        epic: n,
        title: r.issue.title,
        pr: res.outcome.pr,
      });
      break;
  }
}

/**
 * The block reason when the PR a builder reports is not the foreman's to work, else null. A
 * failed read is null too: the task goes to In Review as before, and the snapshot's off-target
 * rule blocks it on the next tick if the base was wrong after all.
 */
async function offTargetPrOpened(ctx: Ctx, pr: number): Promise<string | null> {
  try {
    const refs = await ctx.gh.prRefs(pr);
    return offTargetBlockReason({ number: pr, ...refs }, ctx.targetBranch);
  } catch (e) {
    log("warn", "could not read the PR's base; moving to In Review unchecked", {
      pr,
      error: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}

/**
 * The phase-closer returns the review issue it opened in its notes ("review issue #55; DM sent");
 * the number is what the owner actually wants to open. Null when the notes name none, and the
 * notification falls back to linking the epic.
 */
export function firstIssueRef(notes: string): number | null {
  const m = /#(\d+)/.exec(notes);
  return m ? Number(m[1]) : null;
}

/** True when the plan's tasks were written to GitHub; false when it was left for a later tick. */
async function applyPlan(ctx: Ctx, epicNumber: number, snapshot?: Snapshot): Promise<boolean> {
  const { gh, cfg } = ctx;
  const epic = await issueFor(ctx, epicNumber, snapshot);
  const specPath = parseSpecPath(epic.body) ?? "";
  const nn = planPhaseNumber(epic.labels, specPath);
  // Nothing else in the daemon refreshes repoDir, so a plan PR merged minutes ago is only
  // visible after this fetch; a failed fetch falls back to the last known origin/<target>.
  if (!(await fetchOrigin(ctx.exec, cfg.repoDir)))
    log("warn", `fetch failed; reading the plan from the last known origin/${ctx.targetBranch}`, {
      epic: epicNumber,
    });
  const file = (await ctx.planFiles())
    .filter((f) => nn && f.includes(`phase-${nn}-plan.issues.json`))
    .sort()
    .at(-1);
  const text = file ? await ctx.readPlanFile(file) : null;
  if (!text) {
    // Deliberately no `plan applied` comment: planApplied() reads that as done and the epic
    // would never get its tasks. Leave the epic untouched so the next tick retries.
    log("warn", `approved plan file not on origin/${ctx.targetBranch}; retrying next tick`, {
      epic: epicNumber,
      phase: nn ?? null,
    });
    return false;
  }
  const planFile = PlanIssuesSchema.parse(JSON.parse(text));
  // Refused before the first write, like a body that fails the schema: half-applied, the plan's
  // created issues would point their dependencies at whatever the bad placeholder became.
  const placeholderErrors = planPlaceholderErrors(planFile);
  if (placeholderErrors.length > 0) throw new Error(`${file}: ${placeholderErrors.join("; ")}`);
  const prerequisites = planFile.prerequisites ?? [];
  await ensurePlanLabels(gh, [
    ...planFile.tasks.flatMap((t) => t.labels),
    ...(prerequisites.length > 0 ? ["needs-owner", PREREQUISITE_LABEL] : []),
  ]);
  // One board read for the whole plan. This used to be one `listIssues` per task, which is a
  // `gh project item-list` each time; a twenty-task plan tripped GitHub's rate limiter, the
  // tick failed, and the retry started the same storm again.
  const issues = snapshot?.issues ?? (await gh.listIssues("open"));
  const itemIds = new Map(issues.map((i) => [i.number, i.itemId]));
  // The epic's sub-issues, read at most once and only when a task is actually being reused: a
  // reused issue may be unlinked, because the attempt that created it can have died between
  // createIssue and addSubIssue. phaseComplete() only walks Epic.taskNumbers, so an unlinked task
  // is invisible to it and the phase closes with the task still open and `agent-ready`.
  let cache: Set<number> | null = null;
  const linkedTasks = async () => {
    cache ??= new Set(
      snapshot?.epics.find((e) => e.number === epicNumber)?.taskNumbers ??
        (await gh.subIssues(epicNumber)).map((t) => t.number),
    );
    return cache;
  };
  // Owner prerequisites are filed before any task is created or armed: a task must never be
  // Ready while its phase's prerequisites are not yet filed, or an apply that dies in between
  // leaves the next tick a Ready task with nothing holding it back. Matched by title and
  // the body line among the issues this tick read. A tick that read only open issues can
  // re-file one the owner closed between a failed apply and its retry; that window is the
  // few minutes of one retry, and the cost is a duplicate issue the owner closes.
  for (const p of prerequisites) {
    const filed = issues.find((i) => i.title === p.title && prerequisiteFor(i.body) === epicNumber);
    if (filed) {
      // An earlier attempt can have created the issue and died before it reached the board; an
      // open one with no board item would otherwise stay off the board for good.
      if (filed.state === "OPEN" && filed.itemId === null)
        await gh.setStatus(await gh.addToProject(filed.number), "Backlog");
      continue;
    }
    const number = await gh.createIssue({
      title: p.title,
      body: prerequisiteBody(p.body, epicNumber),
      labels: ["needs-owner", PREREQUISITE_LABEL],
    });
    await gh.setStatus(await gh.addToProject(number), "Backlog");
  }
  // Every task's number first, so a body's `{{task:K}}` can name a task created after it.
  const numbers: number[] = [];
  const created = new Set<number>();
  const reusedTasks = new Set<number>();
  for (const t of planFile.tasks) {
    // A task without a number is created — unless an earlier attempt already did: an apply that
    // failed later in the tick and was retried once created an exact duplicate. The title plus the "Parent epic" line the planner puts in every body is the key.
    const reused = t.number
      ? undefined
      : issues.find(
          (i) =>
            i.state === "OPEN" &&
            i.title === t.title &&
            i.body.includes(`Parent epic: #${epicNumber}`),
        )?.number;
    let number = t.number ?? reused;
    if (number) {
      // Only for a reused issue: on the t.number path the planner is naming an issue it already
      // linked, and addSubIssue on an existing link is a 422 that would fail the whole tick.
      if (reused) {
        reusedTasks.add(reused);
        const linked = await linkedTasks();
        if (!linked.has(reused)) {
          await gh.addSubIssue(epicNumber, reused);
          // Two plan tasks with the same title resolve to the same issue; don't link it twice.
          linked.add(reused);
        }
      }
    } else {
      // Created with its placeholders still in; nothing picks it up before the edit below,
      // because it has no `agent-ready` until then, and a retry reuses it by title.
      number = await gh.createIssue({ title: t.title, body: t.body, labels: t.labels });
      created.add(number);
      await gh.addSubIssue(epicNumber, number);
    }
    numbers.push(number);
  }
  for (const [i, t] of planFile.tasks.entries()) {
    const number = numbers[i] as number;
    if (!created.has(number) || hasPlanPlaceholder(t.body))
      await gh.editBody(number, fillPlanBody(t.body, number, numbers));
    const reused = reusedTasks.has(number) ? number : undefined;
    // A reused task the board has already moved on (In Progress / In Review / Done) must not be
    // re-armed: setStatus("Ready") makes mergeDecision reject its approved PR forever, and
    // buildCandidates would dispatch a second builder round on finished work. The retry that
    // gets here is slow (apply_plan only re-runs on a tick with nothing claimable), so this is
    // the common case for a reused issue, not a corner.
    const existing = reused ? issues.find((i) => i.number === reused) : undefined;
    const inFlight =
      existing !== undefined &&
      existing.status !== null &&
      existing.status !== "Backlog" &&
      existing.status !== "Ready";
    if (inFlight) {
      log("warn", "reused plan task already in flight; leaving its labels and status alone", {
        issue: number,
        status: existing.status,
      });
    } else {
      await gh.addLabels("issue", number, [...t.labels, "agent-ready"]);
      const itemId = itemIds.get(number) ?? (await gh.addToProject(number));
      await gh.setStatus(itemId, "Ready");
    }
  }
  // The plan is applied, so the epic is no longer waiting on the owner: clear the gate that
  // holds the planner and put the epic back where the phase-closer can see it.
  await gh.removeLabels("issue", epicNumber, ["needs-owner"]);
  const item = epic.itemId ?? (await gh.addToProject(epicNumber));
  await gh.setStatus(item, "In Progress");
  await gh.comment("issue", epicNumber, fmt.planApplied(cfg.host));
  return true;
}

/** When this issue was first claimed, from its ledger; null when nothing ever claimed it. */
function firstClaimAt(issue: Issue): string | null {
  return (
    [...issue.comments]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .find((c) => parseClaim(c.body) !== null)?.createdAt ?? null
  );
}

/**
 * The issue as this tick's snapshot already saw it, falling back to a single-issue read. Only
 * the claim paths below re-read from GitHub on purpose, to spot a competing host's claim.
 */
async function issueFor(ctx: Ctx, n: number, snapshot?: Snapshot): Promise<Issue> {
  return snapshot?.issues.find((i) => i.number === n) ?? (await ctx.gh.getIssue(n));
}

export async function execute(
  action: Action,
  ctx: Ctx,
  snapshot?: Snapshot,
): Promise<"continue" | "stop" | "noop"> {
  const { gh, cfg } = ctx;
  log("info", "action", { ...action, dryRun: ctx.dryRun });
  // Dry-run must not call any gh method: return before the switch dispatches to a case that would.
  if (ctx.dryRun)
    return action.type === "claim" ||
      action.type === "resume" ||
      action.type === "phase_close" ||
      action.type === "plan"
      ? "stop"
      : "continue";
  switch (action.type) {
    case "idle":
      return "stop";
    // Deviation from the brief: types.ts declares a "release" Action variant but no producer
    // (claim.ts/merge.ts/phase.ts/pick.ts) ever constructs one; the brief's execute() switch
    // omitted it, which fails tsc's exhaustiveness check. Handled the same way "block" releases
    // a claim without blocking, since that is the plain reading of the action's shape.
    case "release":
      await gh.comment("issue", action.issue, fmt.released(cfg.host, action.reason));
      await gh.unassign(action.issue, ctx.login);
      return "continue";
    case "merge": {
      const issue = await issueFor(ctx, action.issue, snapshot);
      await gh.mergePR(action.pr);
      await gh.comment("issue", action.issue, fmt.merged(cfg.host));
      await gh.closeIssue(action.issue);
      // The issue closes here and drops out of every later snapshot (`gh issue list --state
      // open`), so its claim→merge span is recorded now, while the ledger is still in hand.
      appendMerge(ctx.stateDir, {
        issue: action.issue,
        pr: action.pr,
        host: cfg.host,
        claimedAt: firstClaimAt(issue),
        mergedAt: ctx.now(),
      });
      await setStatus(ctx, issue, "Done");
      await ctx.removeWorktree(cfg, action.issue, ctx.exec);
      await ctx.notify.send({
        kind: "merged",
        pr: action.pr,
        issue: action.issue,
        title: issue.title,
      });
      return "continue";
    }
    case "ci_rerun": {
      // Free recovery for a red PR: rerun the failed jobs, record it on the ledger so the budget
      // is spent, and let the following ticks watch the checks. A run still in progress is the
      // one case that spends nothing.
      const runId = await gh.rerunFailedChecks(action.sha);
      if (runId === "running") {
        // A run for this commit is still going, so its failed jobs cannot be rerun yet. Writing the
        // ledger line here once spent the only rerun on nothing and blocked the task (#36); the
        // budget stays owed and a later tick reruns once the run completes.
        log("info", "ci rerun deferred: a workflow run is still in progress", {
          issue: action.issue,
          pr: action.pr,
          sha: action.sha,
        });
        return "noop";
      }
      // A null run id still spends the budget: nothing for this commit can be rerun (a cancelled
      // run, a check from another app), and red CI that cannot be rerun must escalate to a fix
      // round, not sit at idle. Writing the line unconditionally also ends the 403 loop of #5.
      await gh.comment("issue", action.issue, fmt.ciRerun(cfg.host, action.sha));
      log("info", runId === null ? "no workflow run to rerun" : "ci rerun requested", {
        issue: action.issue,
        pr: action.pr,
        sha: action.sha,
        runId,
      });
      // "noop", not "continue": the rerun changed nothing this tick can act on — the checks are
      // pending for the next several minutes — and an immediate re-tick would spend ~310 GraphQL
      // reads re-reading a board that has not moved. The normal poll interval is soon enough.
      return "noop";
    }
    case "skip_validator": {
      await gh.addLabels("pr", action.pr, ["validator:skipped"]);
      // Name the labels that justified the skip: the skip list is per repository, so a fixed
      // "infra/db/shared" sentence was wrong everywhere but the repository it was written for.
      const skipped = matchedSkipLabels(
        (await issueFor(ctx, action.issue, snapshot)).labels,
        ctx.repo.validator.skipLabels,
      );
      await gh.comment(
        "pr",
        action.pr,
        `validator skipped by foreman@${cfg.host}: issue carries only ${skipped.join(", ")}`,
      );
      return "continue";
    }
    case "block":
      await gh.addLabels("issue", action.issue, ["blocked"]);
      await gh.comment("issue", action.issue, `blocked by foreman@${cfg.host}: ${action.reason}`);
      await gh.unassign(action.issue, ctx.login);
      // The title is a nicety here: take it from the tick's snapshot rather than spending a read.
      await ctx.notify.send({
        kind: "blocked",
        issue: action.issue,
        title: snapshot?.issues.find((i) => i.number === action.issue)?.title ?? "",
        reason: action.reason,
      });
      return "continue";
    case "reclaim": {
      await gh.comment("issue", action.issue, fmt.reclaimed(action.fromHost, cfg.host, ctx.now()));
      const issue = await issueFor(ctx, action.issue, snapshot);
      const prs = snapshot?.prs ?? (await gh.listOpenPRs());
      const pr = prs.find((p) => p.issue === action.issue)?.number ?? null;
      await gh.comment("issue", action.issue, fmt.claimed(cfg.host, ctx.now(), "builder", 1));
      await gh.assign(action.issue, ctx.login);
      await runRole(ctx, {
        issue,
        role: "builder",
        pr,
        round: 1,
        resumeSessionId: null,
        notes: `Reclaimed from ${action.fromHost} after two idle hours. Read Progress comments and the branch diff, then continue.`,
      });
      return "stop";
    }
    case "claim": {
      const claimBody = fmt.claimed(cfg.host, ctx.now(), action.role, action.round);
      await gh.comment("issue", action.issue, claimBody);
      await gh.assign(action.issue, ctx.login);
      const fetched = await gh.getIssue(action.issue);
      const withClaim = withOwnClaim(fetched, claimBody, ctx.now(), ctx.login);
      if (conflictOn(withClaim, cfg.host) === "release") {
        await gh.comment("issue", action.issue, fmt.released(cfg.host, "conflict"));
        await gh.unassign(action.issue, ctx.login);
        return "continue";
      }
      const issue = fetched;
      const rebase = action.rebase === true;
      // A rebase round is builder work on an In Review issue; the board stays where it is.
      if (
        action.role === "builder" &&
        action.round === 1 &&
        !rebase &&
        issue.status !== "In Progress"
      )
        await setStatus(ctx, issue, "In Progress");
      const ran = await runRole(ctx, {
        issue,
        role: action.role,
        pr: action.pr,
        round: action.round,
        resumeSessionId: null,
        rebase,
        notes:
          !rebase && action.round > 1
            ? "Read the PR review and the latest validator comment; address every item."
            : "",
      });
      // A skipped start is not work: counting it would re-tick at once while the process lives.
      return ran === "skipped" ? "noop" : "stop";
    }
    case "resume": {
      const issue = await issueFor(ctx, action.issue, snapshot);
      // A resumed planner session keeps the stage it began in: its `finished` line is not on the
      // ledger yet, so the ledger still reads that stage. The note is passed again because a
      // session resumed into a fresh one (no transcript) has no context that holds it.
      const planner = action.role === "planner" ? plannerStageNote(ctx, issue) : null;
      const ran = await runRole(ctx, {
        issue,
        role: action.role,
        pr: action.pr,
        round: 1,
        resumeSessionId: action.sessionId,
        notes: planner?.notes ?? "",
        ...(planner ? { stage: planner.stage } : {}),
      });
      return ran === "skipped" ? "noop" : "stop";
    }
    case "phase_close":
    case "plan": {
      const role: Role = action.type === "phase_close" ? "phase-closer" : "planner";
      const claimBody = fmt.claimed(cfg.host, ctx.now(), role, 1);
      await gh.comment("issue", action.epic, claimBody);
      const issue = await gh.getIssue(action.epic);
      const withClaim = withOwnClaim(issue, claimBody, ctx.now(), ctx.login);
      if (conflictOn(withClaim, cfg.host) === "release") {
        await gh.comment("issue", action.epic, fmt.released(cfg.host, "conflict"));
        return "continue";
      }
      // A planner session runs for an hour or more with nothing else to show for it on GitHub,
      // so mark the epic the way a builder marks a task: assigned and In Progress.
      if (action.type === "plan") {
        await gh.assign(action.epic, ctx.login);
        if (issue.status !== "In Progress") await setStatus(ctx, issue, "In Progress");
      }
      // The phase-closer cites the validator's archived artifacts but cannot list them itself:
      // the archive is outside its worktree, Bash there is denied and there is no Glob tool.
      if (action.type === "phase_close") {
        const notes = artifactIndex(
          ctx.artifactsDir,
          readArchivedPrs(ctx.artifactsDir),
          planAppliedAt(issue.comments),
        );
        await runRole(ctx, { issue, role, pr: null, round: 1, resumeSessionId: null, notes });
        return "stop";
      }
      const { stage, notes } = plannerStageNote(ctx, issue);
      await runRole(ctx, { issue, role, pr: null, round: 1, resumeSessionId: null, notes, stage });
      return "stop";
    }
    case "merge_plan":
      // The owner's approval is the review; the apply_plan queued after this one fetches origin
      // and finds the plan file in the same tick.
      await gh.mergePR(action.pr);
      log("info", "plan PR merged", { epic: action.epic, pr: action.pr });
      return "continue";
    case "plan_pr_stuck":
      await gh.comment(
        "issue",
        action.epic,
        fmt.planPrStuck(cfg.host, action.pr, action.sha, action.reason),
      );
      log("warn", "plan PR cannot merge", {
        epic: action.epic,
        pr: action.pr,
        reason: action.reason,
      });
      return "continue";
    case "apply_plan":
      // A plan whose file is not on origin/<target> yet is left for the next tick, and that is not
      // work: counting it would make the loop hot until the plan PR merges.
      return (await applyPlan(ctx, action.epic, snapshot)) ? "continue" : "noop";
  }
}

export interface TickOutcome {
  /**
   * True when this tick changed the board — started a session, merged, applied a plan, released,
   * blocked, or unblocked a task whose decision was settled — so the next tick need not wait out
   * `pollSeconds`.
   */
  didWork: boolean;
  /** The last action that counted as work, for the log line; null when none did. */
  action: Action["type"] | null;
  /**
   * What GitHub looked like this tick, for the idle backoff to compare against the last one.
   * Absent when the tick never got as far as a snapshot — a parked daemon keeps polling at
   * `pollSeconds` so that un-parking it is noticed promptly — and, for the same reason, while
   * roles wait on the repository's endpoint.
   */
  fingerprint?: string;
}

/**
 * Everything a tick would react to, in one string. Issue `updatedAt` alone is not enough: moving
 * a card on the board does not touch it, so Status is in here too. PR head sha, checks, mergeable
 * and labels cover a CI run going green and a reviewer's label landing.
 */
export function snapshotFingerprint(s: Snapshot): string {
  const issues = s.issues.map((i) => `${i.number}|${i.updatedAt}|${i.status ?? ""}`).sort();
  const prs = s.prs
    .map(
      (p) =>
        `${p.number}|${p.updatedAt}|${p.headSha}|${p.checks}|${p.mergeable}|${p.labels.join(",")}`,
    )
    .sort();
  return [...issues, "--", ...prs].join("\n");
}

export async function runOnce(ctx: Ctx): Promise<TickOutcome> {
  // Read per tick, so raising the cap from the page un-parks the daemon on the next tick rather
  // than needing a restart to reload foreman.json.
  const checked = await preflight(
    { ...ctx.cfg, maxSessionsPerDay: capFor(ctx) },
    {
      env: process.env,
      exec: ctx.exec,
      stateDir: ctx.stateDir,
      now: new Date(),
      repoDir: ctx.cfg.repoDir,
      instance: ctx.instance,
      hookLog: ctx.hookLog,
      targetBranch: ctx.repo.targetBranch,
      pause: ctx.state
        ? {
            until: ctx.state.get().pausedUntil ?? null,
            reason: ctx.state.get().pauseReason ?? null,
          }
        : null,
    },
  );
  // Only once preflight has seen `gh` authenticated is a failed default-branch lookup worth
  // retrying; until one succeeds the tick parks instead of guessing a branch, which would hide
  // every PR from the snapshot and open new ones against the wrong base.
  if (checked.ok) await ensureTargetBranch(ctx);
  const pre: typeof checked =
    checked.ok && !ctx.targetBranch ? { ok: false, reason: UNRESOLVED_TARGET } : checked;
  ctx.state?.patch({ lastPreflight: { ok: pre.ok, reason: pre.ok ? null : pre.reason } });
  // Preflight fails on every tick of a parked spell, so the notifier — not the loop — decides
  // whether this transition is worth a push.
  await ctx.notify.syncParked(pre.ok ? null : pre.reason);
  if (!pre.ok) {
    log("warn", "preflight failed; sleeping", { reason: pre.reason });
    return { didWork: false, action: null };
  }
  // Preflight has just confirmed `claude` and `gh` work, so this is the first safe moment. In
  // the background: a denial is a warning on the page, never a reason to skip a claim.
  // The doctor may run alongside this tick's role session, so it can take the day one session
  // past the cap; by design, since it never gates a claim.
  if (ctx.state && ctx.doctor && !ctx.dryRun) {
    const hash = doctorHash(
      repoSettingsText(ctx.cfg.repoDir, ctx.readFile),
      ctx.repo,
      ctx.readFile(join(PACKAGE_ROOT, "settings", "headless.json")) ?? "",
    );
    if (
      scheduleDoctor({
        state: ctx.state,
        hash,
        now: ctx.now,
        run: ctx.doctor,
        save: (r, ranAt) => writeDoctorReport(ctx.stateDir, { hash, ranAt, report: r }),
      })
    )
      log("info", "doctor started", { hash: hash.slice(0, 12) });
  }
  // Free `rateLimit` reads around the tick's two phases, so the page can say whether the hourly
  // GraphQL budget went on the loop's own reads, the session it dispatched, or something else.
  const before = await graphqlBudget(ctx.exec);
  const snapshot = await buildSnapshot(ctx);
  // A decision issue is opened by a role session, not by the foreman, so the snapshot is the only
  // place it shows up; the notifier announces each one once.
  await ctx.notify.syncDecisions(snapshot.issues);
  // A settled decision resumes the task it blocked. The snapshot still shows that task blocked,
  // so the picker claims it next tick — which is why a resume counts as work below: the next
  // tick follows at once rather than after an idle backoff. A failed read or write is logged and
  // never costs the tick: the decision stays closed and the next tick tries again.
  let resumed: number[] = [];
  try {
    resumed = await resumeSettledDecisions(ctx.gh, snapshot);
  } catch (e) {
    log("warn", "decision resume failed", { error: e instanceof Error ? e.message : String(e) });
  }
  // Issues a live session process holds this tick (issue #22), with one of its pids.
  const held = new Map<number, number>();
  let waitingRoles: ReadonlySet<Role> = new Set();
  const replan = () => plan(snapshot, ctx.repo, waitingRoles, new Set(held.keys()));
  let actions = plan(snapshot, ctx.repo);
  // Checked only on a tick that would start a session needing it, so an idle board makes no
  // request. A dry run starts nothing and so checks nothing.
  let endpointWait: string | null = null;
  let endpointChecked = false;
  const endpoint = ctx.repo.endpoint;
  const needsEndpoint = (a: Action) =>
    (a.type === "claim" || a.type === "resume") &&
    endpoint !== undefined &&
    endpoint.roles.some((role) => role === a.role);
  // Each round either checks the endpoint once or holds one more issue, so this ends.
  for (;;) {
    if (
      endpoint &&
      ctx.checkEndpoint &&
      !ctx.dryRun &&
      !endpointChecked &&
      actions.some(needsEndpoint)
    ) {
      endpointChecked = true;
      try {
        endpointWait = await ctx.checkEndpoint(endpoint);
      } catch (e) {
        // Starting a session blind is the failure this exists to prevent.
        endpointWait = `endpoint check failed: ${e instanceof Error ? e.message : String(e)}`;
      }
      if (endpointWait) {
        log("info", "endpoint not reachable; holding the roles that need it", {
          reason: endpointWait,
          roles: endpoint.roles,
        });
        waitingRoles = new Set(endpoint.roles);
        actions = replan();
        continue;
      }
    }
    // Issue #22: a session process for the issue a resume or claim would start is still alive,
    // and starting another would put two sessions in one worktree. Hold that issue and plan the
    // rest of the tick, so merges, reruns and other claims carry on while it runs.
    const start = actions.find(
      (a): a is Extract<Action, { type: "claim" | "resume" }> =>
        (a.type === "claim" || a.type === "resume") && !held.has(a.issue),
    );
    const comments = snapshot.issues.find((i) => i.number === start?.issue)?.comments ?? [];
    const ids = ledgerSessionIds(comments);
    if (!start || !ctx.liveSessions || ids.length === 0) break;
    const pid = (await ctx.liveSessions(ids))[0];
    if (pid === undefined) break;
    log("warn", "live session for this issue; holding it this tick", { issue: start.issue, pid });
    held.set(start.issue, pid);
    actions = replan();
  }
  const names = actions.map((a) =>
    // Every non-idle Action variant carries either "issue" or "epic" — never neither — so a
    // third fallback branch is unreachable (and TS correctly types it as `never`).
    a.type === "idle" ? `idle(${a.reason})` : `${a.type}#${"issue" in a ? a.issue : a.epic}`,
  );
  log("info", "plan", { actions: names });
  const sessions = readSessions(ctx.stateDir);
  const today = todayStats(sessions, new Date(snapshot.now));
  const board = describeBoard(
    snapshot,
    {
      host: ctx.cfg.host,
      preflight: { ok: true, reason: null },
      stopPresent: false,
      todayCount: today.count,
      cap: capFor(ctx),
      endpoint: endpointWait,
      liveSessions: [...held].map(([issue, pid]) => ({ issue, pid })),
    },
    { sessions, merges: readMerges(ctx.stateDir), prLookup: ctx.state?.get().prLookup },
    ctx.repo,
  );
  if (ctx.state) {
    const st = ctx.state.get();
    const lookup = await lookUpMergedPRs(ctx, board, snapshot, sessions, {
      prLookup: st.prLookup ?? {},
      prLookupFailedAt: st.prLookupFailedAt ?? null,
    });
    ctx.state.patch({
      lastPlan: names,
      board,
      activePhase: nextActivePhase(st.activePhase, board, st.current),
      ...lookup,
    });
  }
  const afterReads = await graphqlBudget(ctx.exec);
  // A dry run writes nothing, so its resumes changed nothing either.
  let didWork = !ctx.dryRun && resumed.length > 0;
  let worked: Action["type"] | null = null;
  for (const a of actions) {
    if (ctx.signal.aborted) {
      log("info", "stopping before next action", { next: a.type });
      break;
    }
    const r = await execute(a, ctx, snapshot);
    // A dry run performs nothing, so it must not shorten the next wait — otherwise
    // `runForever --dry-run` becomes a hot loop. "noop" is an action that chose to wait.
    // The *last* action that counted, not the first: a tick that merges and then dispatches a
    // session should name the session, which is always executed last because dispatching returns
    // "stop". Naming the first would log "merge" and hide the more interesting event.
    if (!ctx.dryRun && a.type !== "idle" && r !== "noop") {
      didWork = true;
      worked = a.type;
    }
    if (r === "stop") break;
  }
  const budget = budgetUpdate(
    ctx.state?.get().budget ?? null,
    { before, afterReads, afterActions: await graphqlBudget(ctx.exec) },
    ctx.now(),
  );
  if (budget) {
    ctx.state?.patch({ budget });
    log("info", "graphql budget", {
      remaining: budget.remaining,
      tickReads: budget.tickReads,
      actionSpend: budget.actionSpend,
      betweenTicks: budget.betweenTicks,
    });
  }
  // No fingerprint while roles wait on the endpoint: nothing on GitHub changes meanwhile, and an
  // idle backoff would notice the endpoint's return, and clear the Waiting row, far too late.
  // Nor while an issue is held on a live session: its process exiting changes nothing on GitHub.
  if (endpointWait || held.size > 0) return { didWork, action: worked };
  return { didWork, action: worked, fingerprint: snapshotFingerprint(snapshot) };
}

/**
 * Longest gap between attempts. A GitHub rate-limit lockout clears within the hour, so the
 * cap keeps a locked-out foreman retrying often enough to pick the work back up on its own.
 */
export const MAX_BACKOFF_SECONDS = 900;

/** Poll interval while healthy; doubles per consecutive failure, capped. */
export function backoffSeconds(pollSeconds: number, consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return pollSeconds;
  return Math.min(pollSeconds * 2 ** consecutiveFailures, MAX_BACKOFF_SECONDS);
}

/**
 * Longest gap between ticks while nothing is happening. Every tick costs GraphQL points whether
 * or not there is work, and a quiet spell is most of a day; half an hour is late enough to
 * matter only for work that arrives while the owner is away, and `go`/`refresh` wake the loop at
 * once either way.
 */
export const MAX_IDLE_SECONDS = 1800;

/**
 * Poll interval after `consecutiveQuiet` ticks that both found nothing to do and saw a GitHub
 * unchanged since the tick before. Doubles like the failure backoff, from the same base.
 */
export function idleSeconds(pollSeconds: number, consecutiveQuiet: number): number {
  if (consecutiveQuiet <= 0) return pollSeconds;
  return Math.min(pollSeconds * 2 ** consecutiveQuiet, MAX_IDLE_SECONDS);
}

export interface LoopDeps {
  sleep?: (ms: number) => Promise<void>;
  iterate?: (ctx: Ctx) => Promise<TickOutcome>;
  /** Serialises ticks with the web page's on-demand `next`; identity when absent. */
  lock?: <T>(fn: () => Promise<T>) => Promise<T>;
}

export async function runForever(ctx: Ctx, deps: LoopDeps = {}): Promise<void> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const iterate = deps.iterate ?? runOnce;
  const lock = deps.lock ?? (<T>(fn: () => Promise<T>) => fn());
  let consecutiveFailures = 0;
  let consecutiveQuiet = 0;
  let lastFingerprint: string | null = null;
  for (;;) {
    if (ctx.signal.aborted) return;
    let outcome: TickOutcome = { didWork: false, action: null };
    try {
      outcome = await lock(() => iterate(ctx));
      consecutiveFailures = 0;
    } catch (err) {
      consecutiveFailures++;
      log("error", "loop iteration failed", {
        error: err instanceof Error ? err.message : String(err),
        consecutiveFailures,
        nextAttemptSeconds: backoffSeconds(ctx.cfg.pollSeconds, consecutiveFailures),
      });
    }
    // A tick is quiet when it found nothing to do *and* GitHub has not moved since the tick
    // before — no new comment, label, push, check or board Status. Quiet ticks are the ones
    // that spent the hourly GraphQL budget on nothing, so they are the ones that back off.
    // A failure is never quiet: its own backoff owns the delay.
    const quiet =
      consecutiveFailures === 0 &&
      !outcome.didWork &&
      outcome.fingerprint !== undefined &&
      outcome.fingerprint === lastFingerprint;
    consecutiveQuiet = quiet ? consecutiveQuiet + 1 : 0;
    if (outcome.fingerprint !== undefined) lastFingerprint = outcome.fingerprint;

    // A tick that did work has changed the board — a merge unblocks dependents, a session has
    // already spent its minutes — so waiting out another `pollSeconds` is dead time.
    // A tick that found something new still sleeps the plain interval, and a failure backs off.
    const tickDelay =
      outcome.didWork && consecutiveFailures === 0
        ? 0
        : consecutiveFailures > 0
          ? backoffSeconds(ctx.cfg.pollSeconds, consecutiveFailures)
          : idleSeconds(ctx.cfg.pollSeconds, consecutiveQuiet);
    const at = ctx.now();
    // A usage-limit pause outranks every other delay, the zero after a tick that did work
    // included: each tick before the reset would only be refused. The sleep is the controller's,
    // so `go` (which clears the pause) still wakes it at once.
    const pausedUntil = ctx.state?.get().pausedUntil ?? null;
    const pausedFor = pausedUntil
      ? Math.ceil((Date.parse(pausedUntil) - Date.parse(at)) / 1000)
      : 0;
    const delaySeconds = Math.max(tickDelay, pausedFor);
    if (pausedFor > tickDelay) log("info", "paused until the usage limit resets", { pausedUntil });
    else if (delaySeconds === 0)
      log("info", "ticking again immediately", { action: outcome.action });
    if (consecutiveQuiet > 0) log("info", "idle backoff", { consecutiveQuiet, delaySeconds });
    ctx.state?.patch({
      lastTickAt: at,
      nextTickAt: new Date(Date.parse(at) + delaySeconds * 1000).toISOString(),
      consecutiveFailures,
    });
    if (ctx.signal.aborted) return;
    await sleep(delaySeconds * 1000);
  }
}
