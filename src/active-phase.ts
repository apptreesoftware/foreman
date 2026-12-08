import type { ActivePhase, Board } from "./state-file.ts";

/**
 * The phase the Board tab lists first: the epic of the session this daemon is running, else the
 * one remembered from an earlier session, until that epic is no longer an open epic on the board.
 * Planner and phase-closer sessions run on the epic itself, so a running epic counts too. Pure:
 * the loop re-evaluates it when a session starts and whenever it writes a new board.
 */
export function nextActivePhase(
  prev: ActivePhase | null,
  board: Board | null,
  current: { issue: number; startedAt: string } | null,
): ActivePhase | null {
  if (!board) return prev;
  const openEpic = (epic: number) => board.groups.some((g) => g.kind === "epic" && g.epic === epic);
  let next = prev;
  if (current) {
    const group = board.issues.find((i) => i.issue === current.issue)?.group;
    const epic = openEpic(current.issue)
      ? current.issue
      : (board.groups.find((g) => g.key === group && g.kind === "epic")?.epic ?? null);
    if (epic !== null) next = { epic, issue: current.issue, at: current.startedAt };
  }
  return next && openEpic(next.epic) ? next : null;
}
