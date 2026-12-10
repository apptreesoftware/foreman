import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ActivitySchema } from "./stream.ts";
import { type ThemeName, ThemeSchema } from "./theme.ts";

export const StopModeSchema = z.enum(["stop", "abort"]);
export type StopMode = z.infer<typeof StopModeSchema>;

/**
 * Order is the wait list's rank: what stops this Mac acting at all comes first, then the live
 * blockers on work in flight, and last `phase_gate` — a background label gate on a phase that has
 * not started, which must never headline the Now card ahead of a real blocker.
 */
export const WAIT_KINDS = [
  "stop",
  "preflight",
  "cap",
  "endpoint",
  "live_session",
  "paused",
  "human",
  "ci",
  "review_cycle",
  "dependency",
  "other_host",
  "phase_gate",
] as const;
export const WaitItemSchema = z.object({
  kind: z.enum(WAIT_KINDS),
  subject: z.string(),
  detail: z.string(),
  since: z.string().nullable(),
});
export type WaitItem = z.infer<typeof WaitItemSchema>;

export const StageStateSchema = z.enum(["done", "active", "pending", "failed", "skipped"]);
export type StageState = z.infer<typeof StageStateSchema>;
export const PipelineRowSchema = z.object({
  issue: z.number().int(),
  title: z.string(),
  phase: z.number().int(),
  status: z.string().nullable(),
  pr: z.number().int().nullable(),
  stages: z.object({
    build: StageStateSchema,
    review: StageStateSchema,
    validate: StageStateSchema,
    ci: z.enum(["success", "pending", "failure", "none"]),
    merge: StageStateSchema,
  }),
  claim: z
    .object({ host: z.string(), role: z.string(), round: z.number().int(), at: z.string() })
    .nullable(),
  fixRound: z.number().int(),
  blocked: z.boolean(),
  /** The issue's `model:<name>` label, so the row can say which model its sessions run as. */
  model: z.string().nullable().default(null),
  /** The issue's `effort:<level>` label; older state.json rows predate it, hence the default. */
  effort: z.string().nullable().default(null),
});
export type PipelineRow = z.infer<typeof PipelineRowSchema>;

/** GitHub's hourly GraphQL budget, sampled around each tick and attributed. */
export const BudgetReportSchema = z.object({
  at: z.string(),
  remaining: z.number().int(),
  limit: z.number().int(),
  resetAt: z.string(),
  tickReads: z.number().int(),
  actionSpend: z.number().int(),
  betweenTicks: z.number().int(),
});
export type BudgetReport = z.infer<typeof BudgetReportSchema>;

/**
 * The models the page and `ctl model` offer as one-click choices. Not a whitelist of what
 * is *allowed* — `foreman.json` and `ctl model <name>` accept any name matching `ModelSchema`, so
 * a dated model id still works and this list never has to be right about the future.
 */
export const MODEL_CHOICES = ["opus", "sonnet", "haiku", "fable"] as const;
/**
 * The name that clears the override instead of setting one, so `model` in foreman.json is
 * reachable again after a click. Nothing is actually dispatched under this name.
 */
export const MODEL_DEFAULT = "default";
/** Conservative shape check: an alias or a dated model id, never a flag or a path. */
export const ModelSchema = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/);
/**
 * The label that pins one issue's sessions to a model, outranking the live override and
 * `foreman.json`. A label has to exist in the repo, so the page offers only the repo's
 * configured `models` here (plus `MODEL_DEFAULT`, which removes the label); `gh issue edit
 * --add-label` can still attach any `model:<name>` whose name passes `ModelSchema`.
 */
export const MODEL_LABEL_PREFIX = "model:";
/**
 * Any well-formed model name, plus `MODEL_DEFAULT`. The allowlist check against a repo's
 * configured `models` moves to the web handler, so this schema stays a shape check only.
 */
export const TaskModelChoiceSchema = z.union([ModelSchema, z.literal(MODEL_DEFAULT)]);
export type TaskModelChoice = z.infer<typeof TaskModelChoiceSchema>;

/**
 * Claude Code's own effort levels, in order, exactly as `claude --effort` takes them. Unlike
 * models this set is fixed by the CLI, so it is both the page's buttons and the allowlist: an
 * effort reaches `claude` as argv, and nothing outside this list ever does.
 */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export const EffortSchema = z.enum(EFFORT_LEVELS);
export type EffortLevel = z.infer<typeof EffortSchema>;
/**
 * The effort every session runs at unless its issue says otherwise. Fixed on purpose: there is
 * no global override and no foreman.json knob, so any other level is a choice made for one task.
 */
export const EFFORT_DEFAULT_LEVEL: EffortLevel = "high";
/** Removes the issue's effort label, putting it back on `EFFORT_DEFAULT_LEVEL`. */
export const EFFORT_DEFAULT = "default";
/**
 * The label that runs one issue's sessions at another effort. `init` creates one per level
 * other than `EFFORT_DEFAULT_LEVEL`, so the page and `gh issue edit` can both add it.
 */
export const EFFORT_LABEL_PREFIX = "effort:";
export const EffortChoiceSchema = z.union([EffortSchema, z.literal(EFFORT_DEFAULT)]);
export type EffortChoice = z.infer<typeof EffortChoiceSchema>;

/**
 * Daily session caps the page and `ctl cap` offer as one-click choices. As with
 * `MODEL_CHOICES`, any value passing `CapSchema` is accepted; these are only the shortcuts.
 */
export const CAP_CHOICES = [20, 40, 60, 100] as const;
/** A day's worth of sessions, bounded: a typo of 100000 must not uncap the Mac by accident. */
export const CapSchema = z.number().int().min(1).max(500);

/** The label gates a human owns; the page turns each into a button. */
export const OWNER_ACTIONS = [
  "sign_off",
  "approve_plan",
  "start_planning",
  "pause",
  "unpause",
] as const;
export const OwnerActionSchema = z.enum(OWNER_ACTIONS);
export type OwnerAction = z.infer<typeof OwnerActionSchema>;

export const OwnerItemSchema = z.object({
  epic: z.number().int(),
  title: z.string(),
  phase: z.number(),
  detail: z.string(),
  actions: z.array(OwnerActionSchema),
  /** The epic issue's `updatedAt`, so the page can say how long it has waited. */
  since: z.string().nullable().default(null),
  /** The phase review issue paired with this epic; set only when it offers `sign_off`. */
  review: z.number().int().nullable().default(null),
  /** An approved plan's PR that cannot merge without the owner (red checks or a conflict). */
  planPr: z.number().int().nullable().default(null),
});
export type OwnerItem = z.infer<typeof OwnerItemSchema>;

/**
 * The labels that put a non-epic issue on the Needs you card: two the owner has to answer, and
 * one the owner has to clear. Order is the order they are listed in on a row.
 */
export const NEEDS_YOU_LABELS = ["decision", "needs-owner", "blocked"] as const;
export const NeedsYouItemSchema = z.object({
  issue: z.number().int(),
  title: z.string(),
  /** Which of `NEEDS_YOU_LABELS` the issue carries; `blocked` is what offers the Unblock button. */
  labels: z.array(z.string()),
  /** The issue's `updatedAt`, so the page and `ctl status` can say how long it has waited. */
  since: z.string(),
  /** Project item id, so Unblock can set Status Ready without another read; null when off board. */
  itemId: z.string().nullable(),
  /** The open epic this phase review belongs to; its Sign off row shows it instead of a row here. */
  reviewOf: z.number().int().nullable().default(null),
  /** Titled like a phase review; with `reviewOf` null, its epic is no longer open. */
  phaseReview: z.boolean().default(false),
});
export type NeedsYouItem = z.infer<typeof NeedsYouItemSchema>;

/**
 * One task of a phase as the tick saw it. A closed task has left the snapshot: its `title` is
 * the sub-issue title when known, else `#<n>`, and the page offers it no model button.
 */
export const PhaseTaskSchema = z.object({
  issue: z.number().int(),
  title: z.string(),
  status: z.string().nullable(),
  closed: z.boolean(),
  /** The issue's `model:<name>` label, or null when the global model applies. */
  model: z.string().nullable(),
  /** The issue's `effort:<level>` label, or null when the global effort applies. */
  effort: z.string().nullable().default(null),
});
export type PhaseTask = z.infer<typeof PhaseTaskSchema>;

/**
 * How far one approved phase has come and what it has cost. Computed inside the tick from
 * the snapshot plus `sessions.log`/`merges.log`, so the card is free of extra GitHub reads.
 */
export const PhaseProgressSchema = z.object({
  epic: z.number().int(),
  phase: z.number(),
  title: z.string(),
  tasksDone: z.number().int(),
  tasksTotal: z.number().int(),
  spendUsd: z.number(),
  /** Sessions logged against this phase's tasks, so the spend has a denominator. */
  sessions: z.number().int(),
  /** Median claim→merge minutes of the merged tasks; null until one has merged. */
  medianMergeMinutes: z.number().nullable(),
  mergedTasks: z.number().int(),
  /** Every task of the phase, by number, so the page can offer a per-task model. */
  tasks: z.array(PhaseTaskSchema).default([]),
});
export type PhaseProgress = z.infer<typeof PhaseProgressSchema>;

/**
 * One open issue as the Board tab lists it: every open non-epic issue in the snapshot, on the
 * project board or not (`status` null is "Off board"). Computed in the tick, so no extra reads.
 */
/** An issue's PR as the page shows it: open (maybe a draft), or merged and remembered. */
export const IssuePrSchema = z.object({
  pr: z.number().int(),
  draft: z.boolean(),
  /** Open now; false for a PR known only from `merges.log` or a remembered lookup. */
  open: z.boolean(),
});
export type IssuePr = z.infer<typeof IssuePrSchema>;

export const BoardIssueSchema = z.object({
  issue: z.number().int(),
  title: z.string(),
  status: z.string().nullable(),
  /** The labels worth showing on the row: `blocked`, `size:*`, `area:*`. */
  labels: z.array(z.string()),
  /** The `BoardGroup.key` this issue is listed under. */
  group: z.string(),
  /** The open non-draft PR that closes this issue, if any. */
  pr: z.number().int().nullable(),
  dependsOn: z.array(z.number().int()),
  /** The subset of `dependsOn` still open in the snapshot. */
  openDependsOn: z.array(z.number().int()),
  blocked: z.boolean(),
  /** The issue's `model:<name>` label, or null when the global model applies. */
  model: z.string().nullable(),
  /** The issue's `effort:<level>` label, or null when the default effort applies. */
  effort: z.string().nullable(),
});
export type BoardIssue = z.infer<typeof BoardIssueSchema>;

export const BOARD_GROUP_STATES = [
  "planning",
  "plan_waiting",
  "building",
  "signoff_waiting",
  "not_started",
] as const;

/**
 * A heading on the Board tab: an open epic, or — for issues no open epic claims — their phase
 * (`unlinked` when several open epics share it, `closed` when none is open), or "No phase".
 */
export const BoardGroupSchema = z.object({
  key: z.string(),
  kind: z.enum(["epic", "unlinked", "closed", "none"]),
  epic: z.number().int().nullable(),
  phase: z.number().nullable(),
  title: z.string(),
  /** Where an epic stands, from its labels; null for the non-epic groups. */
  state: z.enum(BOARD_GROUP_STATES).nullable(),
  paused: z.boolean(),
  /** Closed task numbers: closed issues have left the snapshot, so only their numbers remain. */
  doneTasks: z.array(z.number().int()),
});
export type BoardGroup = z.infer<typeof BoardGroupSchema>;

export const BoardSchema = z.object({
  at: z.string(),
  waiting: z.array(WaitItemSchema),
  pipeline: z.array(PipelineRowSchema),
  // Older state.json files predate this field; default keeps them readable.
  owner: z.array(OwnerItemSchema).default([]),
  // Same: added later, and an older file must still parse.
  needsYou: z.array(NeedsYouItemSchema).default([]),
  // Same.
  phases: z.array(PhaseProgressSchema).default([]),
  // Same: the Board tab's rows and headings.
  issues: z.array(BoardIssueSchema).default([]),
  groups: z.array(BoardGroupSchema).default([]),
  // Same: issue number → its PR, for every surface that names an issue.
  issuePrs: z.record(z.string(), IssuePrSchema).default({}),
  explain: z.array(z.string()),
  prs: z.array(
    z.object({
      pr: z.number().int(),
      issue: z.number().int().nullable(),
      status: z.string(),
      checks: z.string(),
      labels: z.array(z.string()),
      reason: z.string(),
    }),
  ),
});
export type Board = z.infer<typeof BoardSchema>;

export const CurrentSessionSchema = z.object({
  issue: z.number().int(),
  title: z.string(),
  role: z.string(),
  pr: z.number().int().nullable(),
  round: z.number().int(),
  attempt: z.number().int(),
  sessionId: z.string(),
  resume: z.boolean(),
  worktree: z.string(),
  branch: z.string(),
  childPid: z.number().int().nullable(),
  startedAt: z.string(),
  deadlineAt: z.string(),
  activity: ActivitySchema.nullable().default(null),
});
export type CurrentSession = z.infer<typeof CurrentSessionSchema>;

export const DoctorStateSchema = z.object({
  hash: z.string(),
  ranAt: z.string().nullable(),
  denied: z.number().int(),
  allowed: z.number().int(),
  untested: z.number().int(),
  rejected: z.number().int(),
  sessionId: z.string().nullable(),
  error: z.string().nullable(),
});

export type DoctorState = z.infer<typeof DoctorStateSchema>;

/**
 * The phase the Board tab lists first: the epic of the last session this daemon ran (`issue`,
 * started `at`). Kept until a session on another phase replaces it or the epic closes.
 */
export const ActivePhaseSchema = z.object({
  epic: z.number().int(),
  issue: z.number().int(),
  at: z.string(),
});
export type ActivePhase = z.infer<typeof ActivePhaseSchema>;

/**
 * `doctor/report.json`: the daemon's last full doctor report, keyed by the hash it ran under. The
 * `report` shape mirrors `DoctorReport` in doctor.ts by hand (importing it would be a cycle): a
 * field added there must be added here too, or zod strips it on the way to the page.
 */
export const DoctorReportFileSchema = z.object({
  hash: z.string(),
  ranAt: z.string(),
  report: z.object({
    sessionId: z.string().nullable(),
    durationMinutes: z.number(),
    costUsd: z.number(),
    turns: z.number().int().optional(),
    results: z.array(
      z.object({
        command: z.string(),
        source: z.string(),
        verdict: z.enum(["allowed", "denied", "untested"]),
      }),
    ),
    rejected: z.array(z.object({ command: z.string(), source: z.string(), reason: z.string() })),
    unexpected: z.array(z.string()),
    error: z.string().nullable(),
    interrupted: z.boolean(),
    passes: z.number().int(),
    allow: z.array(z.string()),
    deny: z.array(z.string()),
  }),
});
export type DoctorReportFile = z.infer<typeof DoctorReportFileSchema>;

export const ForemanStateSchema = z.object({
  version: z.literal(1),
  pid: z.number().int(),
  host: z.string(),
  configPath: z.string(),
  dryRun: z.boolean(),
  startedAt: z.string(),
  exitedAt: z.string().nullable(),
  lastTickAt: z.string().nullable(),
  nextTickAt: z.string().nullable(),
  consecutiveFailures: z.number().int(),
  lastPreflight: z.object({ ok: z.boolean(), reason: z.string().nullable() }).nullable(),
  lastPlan: z.array(z.string()).nullable(),
  current: CurrentSessionSchema.nullable(),
  stopping: z.object({ mode: StopModeSchema, at: z.string() }).nullable(),
  unfinished: CurrentSessionSchema.extend({ mode: StopModeSchema }).nullable(),
  board: BoardSchema.nullable().default(null),
  budget: BudgetReportSchema.nullable().default(null),
  /**
   * Live model override set from the page or `ctl model`; null means "use `model` from
   * foreman.json". Older state.json files predate this field; the default keeps them readable.
   */
  model: z.string().nullable().default(null),
  /**
   * Live daily-cap override set from the page or `ctl cap`; null means "use `maxSessionsPerDay`
   * from foreman.json". Read per tick, so raising it un-parks a capped daemon without a restart
   *. Older state.json files predate this field; the default keeps them readable.
   */
  maxSessionsPerDay: z.number().int().nullable().default(null),
  /**
   * The page's color theme, picked once when the daemon first starts and changed from the page.
   * Older state.json files predate this field; the default keeps them readable.
   */
  theme: ThemeSchema.nullable().default(null),
  /**
   * No session is dispatched before this time: a session found the Claude usage limit spent, and
   * this is its reset plus a margin. Survives a restart; `go` clears it. Older state.json files
   * predate both fields; the defaults keep them readable.
   */
  pausedUntil: z.string().nullable().default(null),
  /** Why dispatching is paused (`usage limit`); null when it is not. */
  pauseReason: z.string().nullable().default(null),
  /**
   * The last daemon-run `foreman doctor`: what it tested and what it found. Null until the
   * daemon has run one; older state.json files predate the field and the default keeps them readable.
   */
  doctor: DoctorStateSchema.nullable().default(null),
  /** Remembered across restarts; older state.json files predate it and read as null. */
  activePhase: ActivePhaseSchema.nullable().default(null),
  /**
   * Merged PRs the loop looked up for done tasks the snapshot and `merges.log` could not place:
   * issue number → PR, or null for "looked up, none". Each issue is looked up once.
   */
  prLookup: z.record(z.string(), z.number().int().nullable()).default({}),
  /** When the last merged-PR lookup failed; the next try waits an hour, not one tick. */
  prLookupFailedAt: z.string().nullable().default(null),
});
export type ForemanState = z.infer<typeof ForemanStateSchema>;

export function statePath(stateDir: string): string {
  return join(stateDir, "state.json");
}

export function initialState(o: {
  pid: number;
  host: string;
  configPath: string;
  dryRun: boolean;
  startedAt: string;
  /** Carried over from the previous state.json so a restart keeps the owner's model choice. */
  model?: string | null;
  /** Carried over from the previous state.json, like `model`, so a restart keeps the override. */
  maxSessionsPerDay?: number | null;
  /** Carried over from the previous state.json, or picked at first start; never reset. */
  theme?: ThemeName | null;
  /** Carried over, so a restart during a usage-limit pause does not dispatch into the limit. */
  pausedUntil?: string | null;
  pauseReason?: string | null;
  /** Carried over when the previous run finished, so a restart keeps the last result. */
  doctor?: DoctorState | null;
  /** Carried over, so a restart keeps the Board's active phase on top. */
  activePhase?: ActivePhase | null;
  prLookup?: Record<string, number | null>;
}): ForemanState {
  return {
    version: 1,
    ...o,
    // After the spread: an omitted override arrives as undefined, which the schema rejects.
    model: o.model ?? null,
    maxSessionsPerDay: o.maxSessionsPerDay ?? null,
    theme: o.theme ?? null,
    pausedUntil: o.pausedUntil ?? null,
    pauseReason: o.pauseReason ?? null,
    doctor: o.doctor ?? null,
    activePhase: o.activePhase ?? null,
    prLookup: o.prLookup ?? {},
    prLookupFailedAt: null,
    exitedAt: null,
    lastTickAt: null,
    nextTickAt: null,
    consecutiveFailures: 0,
    lastPreflight: null,
    lastPlan: null,
    current: null,
    stopping: null,
    unfinished: null,
    board: null,
    budget: null,
  };
}

/** Null when the file is missing, unparsable, or from another schema version. */
export function readState(stateDir: string): ForemanState | null {
  const p = statePath(stateDir);
  if (!existsSync(p)) return null;
  try {
    const parsed = ForemanStateSchema.safeParse(JSON.parse(readFileSync(p, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Write to a temp file then rename, so a reader never sees a partial file. */
export function writeState(stateDir: string, state: ForemanState): void {
  mkdirSync(stateDir, { recursive: true });
  const p = statePath(stateDir);
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, p);
}

export class StateStore {
  constructor(
    private readonly stateDir: string,
    private state: ForemanState,
  ) {
    writeState(stateDir, state);
  }
  get(): ForemanState {
    return this.state;
  }
  patch(p: Partial<ForemanState>): ForemanState {
    this.state = { ...this.state, ...p };
    writeState(this.stateDir, this.state);
    return this.state;
  }
}
