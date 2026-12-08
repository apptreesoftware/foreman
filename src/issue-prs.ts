import { parseClosesIssue } from "./github.ts";
import type { MergeRecord, SessionLogEntry } from "./sessions.ts";
import type { Board, IssuePr } from "./state-file.ts";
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
  // The PR the foreman works on comes first, then off-target, then drafts; `gh` lists newest
  // first, so the first match is also the newest of several.
  const seen = new Set<number>();
  for (const p of [...s.prs, ...(s.offTargetPRs ?? []), ...(s.draftPRs ?? [])]) {
    if (p.issue === null || seen.has(p.issue)) continue;
    seen.add(p.issue);
    out[String(p.issue)] = { pr: p.number, draft: p.isDraft, open: true };
  }
  return out;
}

/**
 * The issues the page shows whose PR is still unknown and was never looked up: closed phase
 * tasks, done tasks under a Board group, and the issues in `sessions.log`. Open issues are left
 * to the snapshot, so a remembered "none" is only ever written for a closed issue.
 */
export function prLookupWanted(
  board: Board,
  s: Snapshot,
  sessions: SessionLogEntry[],
  lookup: Record<string, number | null>,
): number[] {
  const open = new Set(s.issues.filter((i) => i.state === "OPEN").map((i) => i.number));
  const shown = [
    ...board.phases.flatMap((p) => p.tasks.filter((t) => t.closed).map((t) => t.issue)),
    ...board.groups.flatMap((g) => g.doneTasks),
    ...sessions.map((e) => e.issue),
  ];
  const wanted = new Set(
    shown.filter((n) => !open.has(n) && !(String(n) in board.issuePrs) && !(String(n) in lookup)),
  );
  return [...wanted].sort((a, b) => a - b);
}

/**
 * Places each wanted issue's merged PR: the issue a PR body closes, else the `feat/<issue>-`
 * branch it came from. The newest PR wins; a wanted issue with none is recorded as `null`.
 */
export function resolveLookup(
  wanted: number[],
  merged: Array<{ number: number; body: string; headRefName: string }>,
): Record<string, number | null> {
  const found = new Map<number, number>();
  for (const p of merged) {
    const branch = /^feat\/(\d+)-/.exec(p.headRefName);
    const n = parseClosesIssue(p.body) ?? (branch ? Number(branch[1]) : null);
    if (n !== null) found.set(n, Math.max(p.number, found.get(n) ?? 0));
  }
  return Object.fromEntries(wanted.map((n) => [String(n), found.get(n) ?? null]));
}
