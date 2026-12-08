export type Status = "Backlog" | "Ready" | "In Progress" | "In Review" | "Done";
export type Role = "builder" | "reviewer" | "validator" | "phase-closer" | "planner";
export type Size = "S" | "M" | "L";

export interface Comment {
  author: string;
  body: string;
  createdAt: string;
}

export interface Issue {
  number: number;
  title: string;
  body: string;
  state: "OPEN" | "CLOSED";
  labels: string[];
  assignees: string[];
  comments: Comment[];
  updatedAt: string;
  status: Status | null; // from the project board; null when not on the board
  itemId: string | null; // project item id, needed for status writes
}

/** A closed `decision` issue, read only to resume the task its `Blocks: #N` line names. */
export interface ClosedDecision {
  number: number;
  /** Who opened the decision; empty for a deleted account. */
  author: string;
  body: string;
  /** GitHub's close reason. Only COMPLETED resumes; NOT_PLANNED, DUPLICATE and the rest do not. */
  stateReason: string | null;
  /** When the decision was opened; ties it to the blocked spell it belongs to. */
  createdAt: string;
  closedAt: string;
  comments: Comment[];
}

export type CheckState = "success" | "pending" | "failure" | "none";

export type Mergeable = "MERGEABLE" | "CONFLICTING" | "UNKNOWN";

export interface PullRequest {
  number: number;
  title: string;
  body: string;
  headRefName: string;
  /**
   * The branch the PR merges into. Only PRs aimed at the target branch are the foreman's; empty
   * when GitHub did not say, which no target matches.
   */
  baseRefName: string;
  /**
   * The head commit. A CI rerun is budgeted per sha, so a new push starts the count over
   * on its own without anything having to remember what the last one was.
   */
  headSha: string;
  labels: string[];
  isDraft: boolean;
  checks: CheckState;
  /** GitHub's own verdict on the branch; CONFLICTING gets a rebase job instead of a merge. */
  mergeable: Mergeable;
  issue: number | null; // parsed from "Closes #N"
  updatedAt: string;
}

export interface Epic {
  number: number;
  phase: number;
  labels: string[];
  status: Status | null;
  state: "OPEN" | "CLOSED";
  taskNumbers: number[];
  /**
   * Sub-issue titles by number, from the same `sub_issues` read as `taskNumbers`. Closed tasks
   * leave the snapshot, so this is the only place their titles survive. Optional: absent means none.
   */
  taskTitles?: Record<number, string>;
  directionCritical: boolean;
  specPath: string | null;
}

export interface Snapshot {
  host: string;
  now: string; // ISO
  issues: Issue[]; // all open issues + closed ones referenced by Depends on
  prs: PullRequest[]; // open, non-draft
  epics: Epic[];
  branchLastCommitAt: Record<number, string | null>; // issue → ISO of last commit on its branch
  /** The branch the foreman builds into; `prs` holds only PRs aimed at it. Absent means `main`. */
  targetBranch?: string;
  /**
   * The open non-draft PRs left out of `prs`: aimed at another branch, or from a protected one.
   * Never worked; read only to tell the owner why a task or plan PR goes nowhere. Absent is none.
   */
  offTargetPRs?: PullRequest[];
  /** Open draft PRs, any base branch. Display only: never worked, never paired. Absent is none. */
  draftPRs?: PullRequest[];
}

export type Action =
  | { type: "resume"; issue: number; role: Role; sessionId: string | null; pr: number | null }
  | { type: "merge"; pr: number; issue: number }
  /** Rerun the failed jobs of a red PR's newest run. Costs no session, only a `gh` call. */
  | { type: "ci_rerun"; pr: number; issue: number; sha: string }
  | { type: "skip_validator"; pr: number; issue: number }
  | {
      type: "claim";
      issue: number;
      role: Role;
      pr: number | null;
      round: number;
      /** A builder round that only merges origin/<target>; does not count as a fix round. */
      rebase?: boolean;
    }
  | { type: "release"; issue: number; reason: string }
  | { type: "reclaim"; issue: number; fromHost: string }
  | { type: "block"; issue: number; reason: string }
  | { type: "phase_close"; epic: number }
  | { type: "plan"; epic: number }
  | { type: "apply_plan"; epic: number }
  /** Squash-merge an approved epic's plan PR so the apply_plan after it finds the plan file. */
  | { type: "merge_plan"; epic: number; pr: number }
  /** Tell the owner, once per head commit, that an approved plan's PR cannot merge. */
  | { type: "plan_pr_stuck"; epic: number; pr: number; sha: string; reason: string }
  | { type: "idle"; reason: string };
