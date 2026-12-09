import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

/** Where a repository keeps what the foreman needs to know about it (spec §5). */
export const REPO_DIRNAME = ".foreman";

/**
 * A plain branch name, as `git` and `gh pr create --base` take it. It is interpolated into git
 * argv, permission rules and prompts, so anything that could read as an option (`-x`), a full or
 * remote ref (`refs/…`, `origin/…`), a glob or a shell metacharacter is refused outright.
 */
const BranchNameSchema = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9._/-]+$/, "only letters, digits and . _ / - are allowed")
  .refine((s) => !s.startsWith("-"), "must not start with -")
  .refine((s) => !s.startsWith("refs/"), "name the branch, not refs/heads/<branch>")
  .refine((s) => !s.startsWith("origin/"), "name the branch, not origin/<branch>");

const LimitsSchema = z
  .object({
    fixRounds: z.number().int().min(1).default(2),
    ciReruns: z.number().int().min(0).default(1),
    blockedPerPhase: z.number().int().min(1).default(2),
    staleHours: z.number().int().min(1).default(2),
    attempts: z.number().int().min(1).default(3),
  })
  .strict();

/**
 * What `foreman doctor` tests against the composed permissions. `commands` are the ones the
 * repository expects its roles to run; `setup` and `checks` are always tested too.
 */
const DoctorSchema = z
  .object({
    commands: z.array(z.string()).default([]),
    /** How many of the most recent sessions' transcripts to mine for past denials; 0 disables. */
    replaySessions: z.number().int().min(0).default(20),
  })
  .strict();

/** False for `https://user:pass@host`; a string that is no URL is another check's to refuse. */
function hasNoCredentials(u: string): boolean {
  try {
    const parsed = new URL(u);
    return parsed.username === "" && parsed.password === "";
  } catch {
    return true;
  }
}

/**
 * The public URL and local port a repository's sessions need to reach the application they
 * start: a tunnel address and the port it forwards to. The foreman only checks them; it never
 * starts, stops or repoints a tunnel.
 */
const EndpointSchema = z
  .object({
    url: z
      .string()
      .url()
      .refine((u) => /^https?:\/\//i.test(u), "must be an http or https URL")
      // The reason that names the URL goes to the log, the status page and session prompts.
      .refine(hasNoCredentials, "must not contain credentials"),
    port: z.number().int().min(1).max(65535),
    /**
     * The roles that need the endpoint; a session of any other role starts regardless. Only roles
     * whose sessions start through a claim can be held, so the planner and the phase-closer are
     * not accepted: listing them would promise a hold that does not happen.
     */
    roles: z
      .array(z.enum(["builder", "reviewer", "validator"]))
      .min(1)
      .default(["builder", "validator"]),
    /**
     * How the tunnel provider says "this address has no tunnel behind it": a response header and
     * its value. Without it only a failed connection counts as offline, because an offline
     * address and an application's own 404 are otherwise the same answer.
     */
    offline: z
      .object({ header: z.string().min(1), value: z.string().min(1) })
      .strict()
      .optional(),
  })
  .strict();
export type Endpoint = z.infer<typeof EndpointSchema>;

export const RepoConfigSchema = z
  .object({
    /** Run once when a worktree is created; null skips it. */
    setup: z.string().nullable().default("pnpm install"),
    /** What a rebase round runs, and what the base builder prompt calls "the checks". */
    checks: z.array(z.string()).default(["pnpm lint", "pnpm typecheck", "pnpm test"]),
    plans: z
      .object({
        dir: z.string().default("docs/superpowers/plans"),
        specGlob: z.string().default("docs/**/*.md"),
      })
      .strict()
      .prefault({}),
    validator: z
      .object({ skipLabels: z.array(z.string()).default([]) })
      .strict()
      .prefault({}),
    limits: LimitsSchema.prefault({}),
    /** The page's model buttons and the accepted `model:<name>` labels. */
    models: z.array(z.string().min(1)).min(1).default(["opus", "sonnet", "haiku", "fable"]),
    doctor: DoctorSchema.prefault({}),
    /**
     * The branch the foreman builds into: worktrees start from it, PRs target it, and PRs aimed
     * anywhere else are ignored. Absent means the repository's GitHub default branch.
     */
    targetBranch: BranchNameSchema.optional(),
    /** Absent means the repository's sessions need no endpoint and nothing is checked. */
    endpoint: EndpointSchema.optional(),
  })
  .strict();
export type RepoConfig = z.infer<typeof RepoConfigSchema>;

export function defaultRepoConfig(): RepoConfig {
  return RepoConfigSchema.parse({});
}

/**
 * The branch this repository's work targets: `targetBranch` when the repository names one, which
 * needs no GitHub call, else the GitHub default branch. A failing lookup throws; the caller
 * decides the fallback.
 */
export async function resolveTargetBranch(
  repo: RepoConfig,
  defaultBranch: () => Promise<string>,
): Promise<string> {
  return repo.targetBranch ?? (await defaultBranch());
}

export function repoConfigPath(dir: string): string {
  return join(dir, REPO_DIRNAME, "config.json");
}

/**
 * One line naming what is wrong: the first Zod issue's path and message, or a parse error. Used
 * to prefix every repo-config and repo-settings failure with the file it came from, because a
 * bare Zod blob on stderr never says which file the operator has to open.
 */
export function firstIssue(err: unknown): string {
  if (err instanceof z.ZodError) {
    const i = err.issues[0];
    if (i) return `${i.path.length ? i.path.join(".") : "<root>"}: ${i.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

/** `<dir>/.foreman/config.json`, or the defaults when there is none. A bad file throws. */
export function loadRepoConfig(dir: string): RepoConfig {
  const p = repoConfigPath(dir);
  if (!existsSync(p)) return defaultRepoConfig();
  try {
    return RepoConfigSchema.parse(JSON.parse(readFileSync(p, "utf8")));
  } catch (err) {
    throw new Error(`${p}: ${firstIssue(err).replace(/\s+/g, " ")}`);
  }
}

/**
 * Never throws: a mistyped `config.json` must not brick `foreman status`, `stop` or `go`. The
 * caller decides what to do with `error` — ctl warns and carries on with the defaults, the
 * daemon refuses to start so the mistake is visible in `foreman.err.log` rather than silently
 * running a different process than the repository asked for.
 */
export function loadRepoConfigSafe(dir: string): { config: RepoConfig; error: string | null } {
  try {
    return { config: loadRepoConfig(dir), error: null };
  } catch (err) {
    return {
      config: defaultRepoConfig(),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
