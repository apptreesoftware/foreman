import type { Exec } from "./exec.ts";
import type { GitHubApi } from "./github.ts";
import type { Comment, Issue } from "./types.ts";

/**
 * An owner prerequisite: something a phase needs before any of its tasks can succeed and that
 * only the owner can supply (a credentials file, a reserved address, a test account). A plan
 * lists them; `apply_plan` files each as an issue carrying this label and a
 * `Prerequisite for: #<epic>` line; no task of that epic is built while one is open.
 */
export const PREREQUISITE_LABEL = "prerequisite";

/** How long one prerequisite check may run before it counts as failed. */
export const CHECK_TIMEOUT_MS = 30_000;

/** The epic a prerequisite issue holds; null when the body has no line of its own saying so. */
export function prerequisiteFor(body: string): number | null {
  const m = /^Prerequisite for:\s*#(\d+)\s*$/m.exec(body);
  return m ? Number(m[1]) : null;
}

/** The plan's body with the line that ties the issue to its epic, last. */
export function prerequisiteBody(body: string, epic: number): string {
  return `${body.trimEnd()}\n\nPrerequisite for: #${epic}`;
}

function isPrerequisite(i: Issue): boolean {
  // Both, on purpose: the label alone names no epic, and the line alone is something anyone
  // can type into any issue.
  return i.labels.includes(PREREQUISITE_LABEL) && prerequisiteFor(i.body) !== null;
}

/** Open prerequisite issues, for one epic when `epic` is given. */
export function openPrerequisites(issues: Issue[], epic?: number): Issue[] {
  return issues.filter(
    (i) =>
      i.state === "OPEN" &&
      isPrerequisite(i) &&
      (epic === undefined || prerequisiteFor(i.body) === epic),
  );
}

/** Epics with at least one open prerequisite: none of their tasks is a build candidate. */
export function heldEpics(issues: Issue[]): Set<number> {
  return new Set(openPrerequisites(issues).map((i) => prerequisiteFor(i.body) as number));
}

const FAILED_PREFIX = "prerequisite check failed on ";

/** The comments a check leaves on its issue. The first line of a failure is its identity. */
export const checkFmt = {
  passed: (host: string, command: string, at: string) =>
    `prerequisite check passed on ${host} at ${at}: \`${command}\``,
  failed: (host: string, code: number, tail: string) =>
    `${FAILED_PREFIX}${host}: exit ${code}${tail ? `\n\n${tail}` : ""}`,
};

/** First line of the newest check failure on an issue; null when no check has failed on it. */
export function lastCheckFailure(comments: Comment[]): string | null {
  const c = [...comments]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .find((x) => x.body.trim().startsWith(FAILED_PREFIX));
  return c ? (c.body.trim().split("\n")[0] ?? null) : null;
}

/** One prerequisite as the merged plan file states it. */
export interface PlannedPrerequisite {
  title: string;
  check?: string;
}

export interface CheckDeps {
  gh: Pick<GitHubApi, "comment" | "closeIssue">;
  exec: Exec;
  /** The clone: where a check runs. */
  repoDir: string;
  host: string;
  now: () => string;
  dryRun: boolean;
  /**
   * The prerequisites of an epic's plan as merged on the target branch. The only source of a
   * command: an issue body is editable by anyone with write access, the plan was approved.
   */
  planFor: (epic: number) => Promise<PlannedPrerequisite[]>;
}

const TAIL_LINES = 5;

/**
 * Runs the check of every open prerequisite that has one. Exit 0 closes the issue with a comment
 * naming the command; anything else leaves it open and says why once per distinct failure.
 * Returns the issues closed.
 */
export async function runPrerequisiteChecks(issues: Issue[], d: CheckDeps): Promise<number[]> {
  const closed: number[] = [];
  if (d.dryRun) return closed;
  for (const epic of heldEpics(issues)) {
    const planned = await d.planFor(epic);
    for (const issue of openPrerequisites(issues, epic)) {
      const check = planned.find((p) => p.title === issue.title)?.check;
      if (!check) continue;
      const r = await d.exec("sh", ["-c", check], { cwd: d.repoDir, timeoutMs: CHECK_TIMEOUT_MS });
      if (r.code === 0) {
        await d.gh.comment("issue", issue.number, checkFmt.passed(d.host, check, d.now()));
        await d.gh.closeIssue(issue.number);
        closed.push(issue.number);
        continue;
      }
      const tail = `${r.stdout}\n${r.stderr}`.trim().split("\n").slice(-TAIL_LINES).join("\n");
      const failure = checkFmt.failed(d.host, r.code, tail);
      if (lastCheckFailure(issue.comments) !== failure.split("\n")[0])
        await d.gh.comment("issue", issue.number, failure);
    }
  }
  return closed;
}
