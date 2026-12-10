import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ForemanConfig } from "./config.ts";
import type { Exec } from "./exec.ts";
import type { FeedEntry } from "./feed.ts";
import { log } from "./log.ts";
import { FORBIDDEN_ENV } from "./preflight.ts";
import { defaultRepoConfig } from "./repo-config.ts";
import { classifyEnd, type SessionEnd } from "./session-end.ts";
import { EFFORT_DEFAULT_LEVEL, type EffortLevel } from "./state-file.ts";
import { type Activity, emptyActivity, foldEvent } from "./stream.ts";
import type { Role } from "./types.ts";

export const OUTCOME_KINDS = [
  "pr_opened",
  "approved",
  "changes_requested",
  "passed",
  "failed",
  "blocked",
  "phase_closed",
  "plan_drafted",
  "researched",
] as const;
export const OutcomeSchema = z.object({
  outcome: z.enum(OUTCOME_KINDS),
  pr: z.number().int().nullable(),
  notes: z.string(),
});
export type Outcome = z.infer<typeof OutcomeSchema>;
export const OUTCOME_JSON_SCHEMA = {
  type: "object",
  properties: {
    outcome: { type: "string", enum: [...OUTCOME_KINDS] },
    pr: { type: ["integer", "null"] },
    notes: { type: "string" },
  },
  required: ["outcome", "pr", "notes"],
  additionalProperties: false,
};

export interface DispatchRequest {
  role: Role;
  issue: number;
  pr: number | null;
  title: string;
  specPath: string | null;
  worktree: string;
  branch: string;
  sessionId: string;
  resume: boolean;
  attempt: number;
  round: number;
  notes: string;
  /** The served repo's `session-env` hook output: extra child env and prompt lines. */
  env: Record<string, string>;
  promptLines: string[];
  /** The composed role prompt and settings for this dispatch, written under the instance state dir. */
  promptPath: string;
  settingsPath: string;
  /** A builder round that only merges origin/<target branch> into the PR branch. */
  rebase: boolean;
  /** The issue's `effort:<level>` label; absent means `EFFORT_DEFAULT_LEVEL`. */
  effort?: EffortLevel;
  /** The repository's endpoint, when this role needs one: named in the prompt, never checked here. */
  endpoint?: { url: string; port: number };
}

/**
 * The rebase round's prompt, naming the repo's own checks rather than a hardcoded trio, and
 * the branch the foreman builds into rather than a hardcoded `main`.
 */
export function rebaseNotes(checks: string[], targetBranch = "main"): string {
  const cmds = checks.map((c) => `\`${c}\``).join(", ");
  return `This is a rebase round: the PR is approved but its branch conflicts with ${targetBranch}. Run \`git merge origin/${targetBranch}\`, resolve every conflict keeping both sides' intent, run ${cmds}, commit the merge and push. Change nothing else, do not open a new PR, and return \`pr_opened\` with this PR's number.`;
}

export interface SessionResult {
  sessionId: string;
  subtype: string;
  isError: boolean;
  numTurns: number;
  costUsd: number;
  durationMs: number;
  outcome: Outcome | null;
  resultText: string | null;
  denials: number;
  timedOut: boolean;
  stderr: string;
  interrupted: boolean;
  /** Why a session with no outcome ended (`classifyEnd`); absent when it has an outcome. */
  end?: SessionEnd;
  /** The request id of each safeguard-flagged session this dispatch ran, in order. */
  flagged?: (string | null)[];
}

export function slugify(title: string): string {
  return title
    .replace(/^\[[^\]]*\]\s*/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
}

export function branchFor(issue: number, title: string): string {
  return `feat/${issue}-${slugify(title)}`;
}

export function transcriptPath(worktree: string, sessionId: string): string {
  return join(
    homedir(),
    ".claude",
    "projects",
    worktree.replace(/[/._]/g, "-"),
    `${sessionId}.jsonl`,
  );
}

export function trustWorktree(
  worktree: string,
  claudeJson = join(homedir(), ".claude.json"),
): void {
  const j = existsSync(claudeJson)
    ? (JSON.parse(readFileSync(claudeJson, "utf8")) as Record<string, unknown>)
    : {};
  const projects = (j.projects ?? {}) as Record<string, Record<string, unknown>>;
  projects[worktree] = { ...(projects[worktree] ?? {}), hasTrustDialogAccepted: true };
  writeFileSync(claudeJson, JSON.stringify({ ...j, projects }, null, 2));
}

export function childEnv(
  env: NodeJS.ProcessEnv,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const forbidden = new Set<string>(FORBIDDEN_ENV);
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (!forbidden.has(k)) out[k] = v;
  }
  // `extra` comes from a served repo's `session-env` hook: arbitrary stdout, not a trusted
  // source. Without this, a hook printing `ANTHROPIC_API_KEY=...` would put it straight into the
  // child, defeating preflight's billing-variable check.
  for (const [k, v] of Object.entries(extra)) {
    if (forbidden.has(k)) {
      log("warn", "session-env hook tried to set a billing variable; ignored", { name: k });
      continue;
    }
    out[k] = v;
  }
  return out;
}

export function buildArgs(req: DispatchRequest, cfg: ForemanConfig): string[] {
  return [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--json-schema",
    JSON.stringify(OUTCOME_JSON_SCHEMA),
    "--max-turns",
    String(cfg.maxTurns),
    "--permission-mode",
    "dontAsk",
    "--permission-prompts",
    "none",
    "--setting-sources",
    "user,project",
    // Both files are written per dispatch by `writeSessionFiles`, from the package's base prompt
    // and base settings composed with the served repo's `.foreman/`. `claude -p --settings <file>`
    // applies that file's allow+deny rules even in an untrusted directory; trustWorktree() below
    // is still needed so the project's .mcp.json servers load.
    "--settings",
    req.settingsPath,
    "--append-system-prompt-file",
    req.promptPath,
    ...(req.resume ? ["--resume", req.sessionId] : ["--session-id", req.sessionId]),
    // Always pinned: `cfg.model` is defaulted, so a session never inherits the interactive CLI
    // default on this Mac. `runRole` passes the live override through here when one is set.
    "--model",
    cfg.model,
    // Pinned for the same reason as `--model`: the interactive CLI's effort setting on this Mac
    // must not leak in. A task's `effort:<level>` label is the only way off the default.
    "--effort",
    req.effort ?? EFFORT_DEFAULT_LEVEL,
  ];
}

export function buildPrompt(
  req: DispatchRequest,
  cfg: ForemanConfig,
  checks: string[],
  targetBranch = "main",
): string {
  const lines = [
    `Role: ${req.role}. Repository: ${cfg.repo}. Host: ${cfg.host}. Session: ${req.sessionId}.`,
    `Task issue: #${req.issue} — ${req.title}.`,
    req.pr ? `Pull request: #${req.pr}.` : "Pull request: none yet.",
    `Worktree (your cwd): ${req.worktree}. Branch: ${req.branch}. Never touch ${targetBranch}.`,
    ...(req.endpoint
      ? [`Endpoint: ${req.endpoint.url} reaches local port ${req.endpoint.port} on this machine.`]
      : []),
    `Spec: ${req.specPath ?? "see the issue body"}.`,
    ...req.promptLines,
  ];
  if (req.rebase) lines.push(rebaseNotes(checks, targetBranch));
  else if (req.round > 1)
    lines.push(
      `This is fix round ${req.round}. Address the reviewer/validator feedback on the PR before anything else.`,
    );
  if (req.notes) lines.push(`Notes from the previous step:\n${req.notes}`);
  if (req.resume)
    lines.push(
      `You are resuming interrupted work. Read your last Progress comment on the issue and \`git log origin/${targetBranch}..HEAD\`, then continue from there. Do not redo finished steps.`,
    );
  lines.push(
    "When completely done, return the outcome object required by the output schema. Do not return it early.",
  );
  return lines.join("\n");
}

function lastResultLine(stdout: string): string | undefined {
  const lines = stdout.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line?.startsWith("{") && line.includes('"type":"result"')) return line;
  }
  return undefined;
}

export function parseResult(stdout: string, timedOut: boolean): SessionResult {
  const line = lastResultLine(stdout);
  const base: SessionResult = {
    sessionId: "",
    subtype: "no_result",
    isError: true,
    numTurns: 0,
    costUsd: 0,
    durationMs: 0,
    outcome: null,
    resultText: null,
    denials: 0,
    timedOut,
    stderr: "",
    interrupted: false,
  };
  if (!line) return base;
  try {
    const j = JSON.parse(line) as Record<string, unknown>;
    const parsed = OutcomeSchema.safeParse(j.structured_output);
    return {
      ...base,
      sessionId: String(j.session_id ?? ""),
      subtype: String(j.subtype ?? "unknown"),
      isError: Boolean(j.is_error),
      numTurns: Number(j.num_turns ?? 0),
      costUsd: Number(j.total_cost_usd ?? 0),
      durationMs: Number(j.duration_ms ?? 0),
      outcome: parsed.success ? parsed.data : null,
      resultText: typeof j.result === "string" ? j.result : null,
      denials: Array.isArray(j.permission_denials) ? j.permission_denials.length : 0,
    };
  } catch {
    return base;
  }
}

export async function ensureWorktree(
  cfg: ForemanConfig,
  issue: number,
  branch: string,
  exec: Exec,
  exists: (p: string) => boolean = existsSync,
  // Spec §13.5: the process defaults live in repo-config.ts and nowhere else, so a grep over
  // `src/` for a stack-specific string finds one file.
  setup: string | null = defaultRepoConfig().setup,
  targetBranch = "main",
): Promise<string> {
  const dir = join(cfg.workDir, String(issue));
  const git = async (args: string[], cwd = cfg.repoDir) => {
    const r = await exec("git", ["-C", cwd, ...args]);
    if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.trim()}`);
    return r.stdout;
  };
  await git(["fetch", "origin", "--prune"]);
  if (!exists(dir)) {
    const remote = (await git(["ls-remote", "--heads", "origin", branch])).trim().length > 0;
    // -B (create-or-reset) survives a stale local branch left behind by a prior removeWorktree;
    // every checkpoint pushes the branch (spec §6), so resetting it to the remote/target-branch tip is safe.
    if (remote) {
      await git(["worktree", "add", "-B", branch, dir, `origin/${branch}`]);
      await exec("git", ["-C", dir, "branch", `--set-upstream-to=origin/${branch}`]);
    } else {
      // --no-track: a new branch must not track the target, or a bare `git push` under
      // `push.default=upstream` lands on it. The first `git push -u origin <branch>` sets the
      // real upstream; until then a reused worktree's `pull --ff-only` below warns and carries on.
      await git(["worktree", "add", "--no-track", "-B", branch, dir, `origin/${targetBranch}`]);
    }
  } else {
    const r = await exec("git", ["-C", dir, "pull", "--ff-only"]);
    if (r.code !== 0)
      log("warn", "worktree pull failed; continuing with local state", {
        dir,
        stderr: r.stderr.trim(),
      });
  }
  if (setup !== null) {
    const install = await exec("sh", ["-c", setup], { cwd: dir });
    if (install.code !== 0)
      throw new Error(`setup command failed in ${dir}: ${install.stderr.slice(-2000)}`);
  }
  trustWorktree(dir);
  return dir;
}

export async function removeWorktree(cfg: ForemanConfig, issue: number, exec: Exec): Promise<void> {
  const dir = join(cfg.workDir, String(issue));
  await exec("git", ["-C", cfg.repoDir, "worktree", "remove", "--force", dir]);
  await exec("git", ["-C", cfg.repoDir, "worktree", "prune"]);
}

export interface SpawnResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** True when the operator's abort signal killed the child. */
  interrupted: boolean;
}
export interface SpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  input: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onSpawn?: (pid: number) => void;
  onStdoutLine?: (line: string) => void;
}
export type Spawner = (cmd: string, args: string[], opts: SpawnOptions) => Promise<SpawnResult>;

export const KILL_GRACE_MS = 30_000;

export const realSpawn: Spawner = (cmd, args, opts) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    if (child.pid && opts.onSpawn) opts.onSpawn(child.pid);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let interrupted = false;
    let pending = "";
    const emit = (chunk: string) => {
      if (!opts.onStdoutLine) return;
      pending += chunk;
      const parts = pending.split("\n");
      pending = parts.pop() ?? "";
      for (const p of parts) if (p.length > 0) opts.onStdoutLine(p);
    };
    child.stdout.on("data", (d) => {
      const s = String(d);
      stdout += s;
      emit(s);
    });
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    const kill = () => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS).unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs);
    const onAbort = () => {
      interrupted = true;
      kill();
    };
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });
    const done = (r: SpawnResult) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (pending.length > 0 && opts.onStdoutLine) {
        opts.onStdoutLine(pending);
        pending = "";
      }
      resolve(r);
    };
    child.on("close", (code) => done({ code: code ?? 1, stdout, stderr, timedOut, interrupted }));
    child.on("error", (err) => {
      // Resolving here must not leave a child running: a caller that sees the result would
      // start another session beside it (issue #22).
      kill();
      done({ code: 1, stdout, stderr: `${stderr}\n${err.message}`, timedOut, interrupted });
    });
    child.stdin.end(opts.input);
  });

export interface DispatchDeps {
  spawn: Spawner;
  onAttempt: (req: DispatchRequest) => Promise<void>;
  /** What a rebase round runs, named in the prompt in place of a hardcoded trio. */
  checks?: string[];
  /** The branch the foreman builds into, named in the prompt in place of a hardcoded `main`. */
  targetBranch?: string;
  signal?: AbortSignal;
  onSpawn?: (pid: number) => void;
  onActivity?: (activity: Activity, entries: FeedEntry[]) => void;
  /** The id a fresh session after a safeguard flag runs under; `randomUUID` when absent. */
  newSessionId?: () => string;
}

export async function runSession(
  req: DispatchRequest,
  cfg: ForemanConfig,
  deps: DispatchDeps,
): Promise<SessionResult> {
  await deps.onAttempt(req);
  let activity = emptyActivity();
  const r = await deps.spawn("claude", buildArgs(req, cfg), {
    cwd: req.worktree,
    env: childEnv(process.env, req.env),
    input: buildPrompt(
      req,
      cfg,
      deps.checks ?? defaultRepoConfig().checks,
      deps.targetBranch ?? "main",
    ),
    timeoutMs: cfg.wallClockMinutes * 60_000,
    signal: deps.signal,
    onSpawn: deps.onSpawn,
    onStdoutLine: (line) => {
      try {
        const f = foldEvent(activity, line, new Date().toISOString(), req.worktree);
        activity = f.activity;
        deps.onActivity?.(activity, f.entries);
      } catch (err) {
        log("warn", "stream fold failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
  });
  const parsed = parseResult(r.stdout, r.timedOut);
  parsed.stderr = r.stderr.slice(-4000);
  parsed.interrupted = r.interrupted;
  if (r.interrupted && !parsed.outcome) parsed.subtype = "interrupted";
  if (!parsed.sessionId) parsed.sessionId = req.sessionId;
  if (!parsed.outcome && !parsed.interrupted) parsed.end = classifyEnd(parsed, activity);
  deps.onActivity?.(activity, [
    {
      t: new Date().toISOString(),
      kind: "result",
      subtype: parsed.subtype,
      outcome: parsed.outcome?.outcome ?? null,
      turns: parsed.numTurns,
      costUsd: parsed.costUsd,
    },
  ]);
  log("info", "session finished", {
    issue: req.issue,
    role: req.role,
    attempt: req.attempt,
    subtype: parsed.subtype,
    turns: parsed.numTurns,
    cost: parsed.costUsd,
    denials: parsed.denials,
    timedOut: r.timedOut,
    interrupted: r.interrupted,
  });
  return parsed;
}

/**
 * What a session started after a safeguard flag is told. It cannot resume the flagged
 * conversation, so it starts cold in a worktree that already holds the earlier work.
 */
export function freshAfterFlagNotes(targetBranch = "main"): string {
  return `An earlier session on this task was stopped by an API safeguard flag and cannot be resumed, so this is a new session. The earlier work is already in this worktree: commits on this branch and any uncommitted changes. Run \`git status\` and \`git log origin/${targetBranch}..HEAD\`, read your last Progress comment on the issue, and continue from the worktree's current state. Do not redo finished steps and do not discard uncommitted changes.`;
}

/**
 * Attempt 1 as requested; later attempts resume the same session id. Stops on a valid outcome.
 *
 * Two API refusals are not the task's doing, and resuming cannot get past either:
 *  - a usage limit returns at once. The caller pauses the daemon; it is neither retried nor
 *    counted against `attempts`.
 *  - a safeguard flag is never resumed, because resuming resends the flagged context. The next
 *    attempt is one new session in the same worktree; a second flag returns.
 */
export async function dispatchWithRetry(
  req: DispatchRequest,
  cfg: ForemanConfig,
  deps: DispatchDeps,
  attempts = 3,
): Promise<SessionResult> {
  let last: SessionResult | null = null;
  let sessionId = req.sessionId;
  let resume = req.resume;
  let notes = req.notes;
  const flagged: (string | null)[] = [];
  let end = req.attempt + attempts;
  for (let attempt = req.attempt; attempt < end; attempt++) {
    // An abort landing between attempts (the first attempt always runs) must not post another
    // "session …" comment and spawn a child just to kill it.
    if (attempt > req.attempt && deps.signal?.aborted) break;
    const r = await runSession({ ...req, attempt, sessionId, resume, notes }, cfg, deps);
    last = r;
    if (r.outcome) return r;
    if (r.interrupted) return r; // operator stop/abort: never retry
    if (r.end?.cause === "usage_limit") {
      log("warn", "session stopped by the usage limit; not retrying", {
        issue: req.issue,
        attempt,
        resetsAt: r.end.resetsAt,
      });
      return r;
    }
    if (r.end?.cause === "safeguard") {
      flagged.push(r.end.requestId);
      r.flagged = [...flagged];
      if (flagged.length > 1) return r;
      log("warn", "session flagged by API safeguards; retrying once as a new session", {
        issue: req.issue,
        attempt,
        requestId: r.end.requestId,
      });
      // The one fresh session runs even when the flag used up the last attempt.
      end = Math.max(end, attempt + 2);
      sessionId = (deps.newSessionId ?? randomUUID)();
      resume = false;
      notes = [freshAfterFlagNotes(deps.targetBranch ?? "main"), req.notes]
        .filter(Boolean)
        .join("\n");
      continue;
    }
    // Every later attempt resumes the session that just ended: the requested one, or the new one
    // a safeguard flag started.
    resume = true;
    log("warn", "session ended without outcome; retrying", {
      issue: req.issue,
      attempt,
      subtype: r.subtype,
      timedOut: r.timedOut,
    });
  }
  if (!last) throw new Error("dispatchWithRetry: attempts must be at least 1");
  if (flagged.length > 0) last.flagged = [...flagged];
  return last;
}
