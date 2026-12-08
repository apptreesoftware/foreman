import type { MergeRecord } from "./sessions.ts";
import type { IssuePr } from "./state-file.ts";
import type { Snapshot } from "./types.ts";

/**
 * Each issue's PR, for the page to show beside the issue: an open PR from the snapshot (draft or
 * not, aimed at any branch), else the newest merge this Mac recorded in `merges.log`, else a PR
 * the loop looked up and remembered in `state.json`. Costs no GitHub read.
 */
export function issuePrs(
  s: Snapshot,
  merges: MergeRecord[],
  lookup: Record<string, number | null>,
): Record<string, IssuePr> {
  const out: Record<string, IssuePr> = {};
  const merged = (pr: number): IssuePr => ({ pr, draft: false, open: false });
  for (const [n, pr] of Object.entries(lookup)) if (pr !== null) out[n] = merged(pr);
  const newest = new Map<number, number>();
  for (const m of merges) newest.set(m.issue, Math.max(m.pr, newest.get(m.issue) ?? 0));
  for (const [n, pr] of newest) out[String(n)] = merged(pr);
  for (const p of [...s.prs, ...(s.offTargetPRs ?? []), ...(s.draftPRs ?? [])])
    if (p.issue !== null) out[String(p.issue)] = { pr: p.number, draft: p.isDraft, open: true };
  return out;
}
