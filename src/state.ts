import { ciActions } from "./ci.ts";
import { reclaimActions, resumeAction } from "./claim.ts";
import { blockActions, mergeActions, skipValidatorActions } from "./merge.ts";
import { applyPlanActions, phaseActions } from "./phase.ts";
import { type Kind, pick } from "./pick.ts";
import { defaultRepoConfig, type RepoConfig } from "./repo-config.ts";
import type { Action, Role, Snapshot } from "./types.ts";

export function roleFor(kind: Kind): Role {
  return kind === "review" ? "reviewer" : kind === "validate" ? "validator" : "builder";
}

/**
 * Order matters: the loop executes in order and stops after the first action that starts a
 * session. `waiting` names roles that cannot start a session this tick (their endpoint is not
 * reachable): nothing is claimed or resumed for them, and everything else is planned as usual.
 * `held` names issues that must not start a session this tick (a session process for the issue
 * is still alive, issue #22): they are neither resumed nor claimed, and the rest is planned.
 */
export function plan(
  s: Snapshot,
  repo: RepoConfig = defaultRepoConfig(),
  waiting: ReadonlySet<Role> = new Set(),
  held: ReadonlySet<number> = new Set(),
): Action[] {
  const resume = resumeAction(s);
  if (resume && !waiting.has(resume.role) && !held.has(resume.issue)) return [resume];
  const out: Action[] = [
    ...mergeActions(s),
    // Before the pick: a rerun that turns the checks green makes the next tick's merge possible
    // and saves the builder round the picker would otherwise queue.
    ...ciActions(s, repo),
    ...skipValidatorActions(s, repo),
    ...reclaimActions(s, repo.limits.staleHours),
    ...blockActions(s, repo),
    // Ahead of the pick: merging and applying an approved plan starts no session, and the claim
    // after it would otherwise end the tick for the length of a review or a build.
    ...applyPlanActions(s),
  ];
  const c = pick(s, repo, (x) => waiting.has(roleFor(x.kind)) || held.has(x.issue));
  if (c)
    out.push({
      type: "claim",
      issue: c.issue,
      role: roleFor(c.kind),
      pr: c.pr,
      round: c.round,
      ...(c.kind === "rebase" ? { rebase: true } : {}),
    });
  out.push(...phaseActions(s));
  return out.length ? out : [{ type: "idle", reason: "nothing eligible" }];
}
