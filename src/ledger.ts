import type { Comment, Role } from "./types.ts";

export interface Claim {
  host: string;
  at: string;
  role: Role;
  round: number;
}

export const fmt = {
  claimed: (host: string, at: string, role: Role, round: number) =>
    `claimed by ${host} at ${at} role=${role} round=${round}`,
  session: (id: string, host: string, role: Role, attempt: number) =>
    `session ${id} on ${host} role=${role} attempt=${attempt}`,
  finished: (
    id: string,
    host: string,
    outcome: string,
    turns: number,
    cost: number,
    minutes: number,
  ) =>
    `session ${id} finished on ${host}: outcome=${outcome} turns=${turns} cost=$${cost.toFixed(2)} duration=${minutes}m`,
  released: (host: string, reason: string) => `released by ${host}: ${reason}`,
  reclaimed: (from: string, by: string, at: string) => `reclaimed from ${from} by ${by} at ${at}`,
  merged: (host: string) => `merged by foreman@${host}`,
  ciRerun: (host: string, sha: string) => `ci rerun by foreman@${host} for ${sha}`,
  planApplied: (host: string) => `plan applied by foreman@${host}`,
  interrupted: (id: string, host: string, minutes: number) =>
    `session ${id} interrupted on ${host}: stopped by operator after ${minutes}m`,
  aborted: (host: string) => `released by ${host}: aborted by operator`,
  unblocked: (host: string) => `unblocked by owner via foreman@${host}`,
  /**
   * The foreman unblocked a task because decision #`decision` was closed as completed. Not
   * TERMINAL and not `blocked by`: it must neither close a claim nor count as a block.
   */
  /**
   * `followOnly`, given when no writer settled the decision, names the writers among its author
   * and commenters: the only people the builder may take the answer from.
   */
  decisionUnblocked: (
    host: string,
    decision: number,
    answer: string | null,
    followOnly?: string[],
  ) => {
    const tail = `— unblocked by decision via foreman@${host}`;
    if (answer) return `decision #${decision} settled: ${answer} ${tail}`;
    const who =
      followOnly === undefined
        ? ""
        : followOnly.length === 0
          ? " (follow only: nobody — ask the owner)"
          : ` (follow only: ${followOnly.map((l) => `@${l}`).join(", ")})`;
    return `decision #${decision} closed; read it before continuing${who} ${tail}`;
  },
  /**
   * Deliberately none of CLAIM, SESSION or TERMINAL, and not `blocked by`: the claim stays open
   * so the first tick after the reset resumes this session.
   */
  usageLimit: (id: string, host: string, until: string) =>
    `usage limit reached on foreman@${host}: session ${id} paused until ${until}; the claim stays open and the session resumes then`,
  planPrStuck: (host: string, pr: number, sha: string, reason: string) =>
    `plan PR #${pr} cannot merge at ${sha}: ${reason}. Fix it or merge it by hand (foreman@${host})`,
};

const CLAIM =
  /^claimed by (\S+) at (\S+) role=(builder|reviewer|validator|phase-closer|planner) round=(\d+)/;
const SESSION = /^session ([0-9a-f-]{36}) on (\S+) role=(\S+) attempt=(\d+)/;
const TERMINAL = /^(session \S+ finished|released by|reclaimed from|merged by foreman@)/;
/** Deliberately not TERMINAL: a rerun happens beside a claim and must not close one. */
const CI_RERUN = /^ci rerun by foreman@\S+ for ([0-9a-f]{7,40})\b/;

export function parseClaim(body: string): Claim | null {
  const m = CLAIM.exec(body.trim());
  return m
    ? { host: m[1] as string, at: m[2] as string, role: m[3] as Role, round: Number(m[4]) }
    : null;
}

export function openClaim(comments: Comment[]): { claim: Claim; sessionId: string | null } | null {
  let open: { claim: Claim; sessionId: string | null } | null = null;
  for (const c of [...comments].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    const body = c.body.trim();
    const claim = parseClaim(body);
    if (claim) open = { claim, sessionId: null };
    else if (open && SESSION.test(body))
      open.sessionId = (SESSION.exec(body) as RegExpExecArray)[1] as string;
    else if (TERMINAL.test(body)) open = null;
  }
  return open;
}

export function activeClaims(comments: Comment[]): Claim[] {
  const sorted = [...comments].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  let lastTerminal = -1;
  for (const [i, c] of sorted.entries()) {
    if (TERMINAL.test(c.body.trim())) lastTerminal = i;
  }
  return sorted
    .slice(lastTerminal + 1)
    .map((c) => parseClaim(c.body))
    .filter((c): c is Claim => c !== null);
}

export function fixRound(comments: Comment[]): number {
  return Math.max(
    1,
    ...comments
      .map((c) => parseClaim(c.body))
      .filter((c) => c?.role === "builder")
      .map((c) => (c as Claim).round),
  );
}

/**
 * How many times the foreman has already rerun CI for this head commit. The ledger is the only
 * record — the daemon restarts, and a rerun that is forgotten is a rerun that repeats.
 */
export function ciRerunCount(comments: Comment[], sha: string): number {
  if (!sha) return 0;
  return comments.filter((c) => CI_RERUN.exec(c.body.trim())?.[1] === sha).length;
}

const PLAN_PR_STUCK = /^plan PR #(\d+) cannot merge at ([0-9a-f]{7,40}):/;

/** Whether the owner was already told this plan PR head cannot merge; one comment per push. */
export function planPrStuckReported(comments: Comment[], pr: number, sha: string): boolean {
  return comments.some((c) => {
    const m = PLAN_PR_STUCK.exec(c.body.trim());
    return m?.[1] === String(pr) && m[2] === sha;
  });
}

export function lastActivityAt(comments: Comment[]): string | null {
  return (
    comments
      .map((c) => c.createdAt)
      .sort()
      .at(-1) ?? null
  );
}

/** When the plan was applied to this epic: the phase's start. Null when it never was. */
export function planAppliedAt(comments: Comment[]): string | null {
  return (
    comments.find((c) => c.body.trim().startsWith("plan applied by foreman@"))?.createdAt ?? null
  );
}

export function planApplied(comments: Comment[]): boolean {
  return comments.some((c) => c.body.trim().startsWith("plan applied by foreman@"));
}

const DECISION_UNBLOCKED =
  /^decision #(\d+) (?:settled: |closed; ).* — unblocked by decision via foreman@\S+$/;

/** Whether decision `n` already unblocked this task; each decision unblocks at most once. */
export function decisionUnblocked(comments: Comment[], n: number): boolean {
  return comments.some((c) => DECISION_UNBLOCKED.exec(c.body.trim())?.[1] === String(n));
}

/**
 * When the task last left a blocked spell: the owner's Unblock or a settled decision. A decision
 * opened before this belongs to an earlier spell and must not release the current one. Null when
 * neither ever happened.
 */
export function lastUnblockedAt(comments: Comment[]): string | null {
  return (
    comments
      .filter((c) => {
        const b = c.body.trim();
        return b.startsWith("unblocked by owner via foreman@") || DECISION_UNBLOCKED.test(b);
      })
      .map((c) => c.createdAt)
      .sort()
      .at(-1) ?? null
  );
}

const FINISHED = /^session ([0-9a-f-]{36}) finished on \S+: outcome=(\S+)/;

/**
 * Which stage the next planner session for this epic is in, read from the epic's own ledger.
 * Draft once a planner session finished `researched`; it stays draft through later planner
 * sessions that were blocked or cut short, so the research is not lost, and goes back to
 * research when a planner session finished `plan_drafted` (a re-plan starts over). Only
 * sessions whose `session <id> … role=planner` line is on the issue count.
 */
export function plannerStage(
  comments: Comment[],
): { stage: "research" } | { stage: "draft"; sessionId: string } {
  const roles = new Map<string, string>();
  let stage: { stage: "research" } | { stage: "draft"; sessionId: string } = { stage: "research" };
  for (const c of [...comments].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    const body = c.body.trim();
    const s = SESSION.exec(body);
    if (s) {
      roles.set(s[1] as string, s[3] as string);
      continue;
    }
    const f = FINISHED.exec(body);
    if (!f || roles.get(f[1] as string) !== "planner") continue;
    if (f[2] === "researched") stage = { stage: "draft", sessionId: f[1] as string };
    else if (f[2] === "plan_drafted") stage = { stage: "research" };
  }
  return stage;
}
