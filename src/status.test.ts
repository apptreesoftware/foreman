import { describe, expect, it } from "vitest";
import type { SessionLogEntry } from "./sessions.ts";
import { BoardSchema, CAP_CHOICES, initialState, MODEL_CHOICES } from "./state-file.ts";
import { describeStatus, formatStatus, type StatusInput } from "./status.ts";
import { emptyActivity } from "./stream.ts";
import { pickTheme, THEMES } from "./theme.ts";

const now = "2026-09-04T05:10:00.000Z";
const session = (over: Partial<SessionLogEntry> = {}): SessionLogEntry => ({
  t: now,
  host: "mac-a",
  role: "builder",
  issue: 1,
  sessionId: "s",
  attempt: 1,
  costUsd: 1,
  outcome: "pr_opened",
  model: "claude-opus-5",
  turns: 30,
  durationMinutes: 12,
  denials: 0,
  subtype: "success",
  ...over,
});
const state = () =>
  initialState({
    pid: 100,
    host: "mac-a",
    configPath: "/c",
    dryRun: false,
    startedAt: "2026-09-04T04:00:00.000Z",
  });
const current = {
  issue: 146,
  title: "[P0] Follow-up polish",
  role: "builder",
  pr: 175,
  round: 1,
  attempt: 1,
  sessionId: "4b05b405-bc8c-4212-8f22-f5749af9c07b",
  resume: false,
  worktree: "/w/146",
  branch: "feat/146-x",
  childPid: 200,
  startedAt: "2026-09-04T04:58:00.000Z",
  deadlineAt: "2026-09-04T06:28:00.000Z",
  activity: null,
};
function input(over: Partial<StatusInput> = {}): StatusInput {
  return {
    state: state(),
    now,
    pidAlive: (pid) => pid === 100,
    stopPresent: false,
    launchdInstalled: false,
    sessions: [],
    maxSessionsPerDay: 20,
    wallClockMinutes: 90,
    host: "mac-a",
    stallMinutes: 5,
    repo: "o/r",
    configModel: "opus",
    modelChoices: MODEL_CHOICES,
    ...over,
  };
}

describe("describeStatus activePhase", () => {
  it("serves the remembered active phase, null when there is none", () => {
    const activePhase = { epic: 140, issue: 152, at: "2026-09-04T04:58:00.000Z" };
    expect(describeStatus(input({ state: { ...state(), activePhase } })).activePhase).toEqual(
      activePhase,
    );
    expect(describeStatus(input()).activePhase).toBeNull();
  });
});

describe("describeStatus issuePrs", () => {
  it("passes issuePrs through to the page", () => {
    const issuePrs = { "1": { pr: 10, draft: false, open: true } };
    const board = BoardSchema.parse({
      at: now,
      waiting: [],
      pipeline: [],
      explain: [],
      prs: [],
      issuePrs,
    });
    expect(describeStatus(input({ state: { ...state(), board } })).board?.issuePrs).toEqual(
      issuePrs,
    );
  });
});

describe("describeStatus theme", () => {
  it("echoes the instance and the saved theme", () => {
    const r = describeStatus(
      input({ instance: "widgets", state: { ...state(), theme: "violet" } }),
    );
    expect(r.instance).toBe("widgets");
    expect(r.theme).toEqual({ current: "violet", choices: THEMES });
  });
  it("derives a stable theme when there is no state to read one from", () => {
    const r = describeStatus(input({ instance: "widgets", state: null }));
    expect(r.theme.current).toBe(pickTheme("widgets", []));
  });
});

describe("describeStatus", () => {
  it("RUNNING with uptime and a current session", () => {
    const r = describeStatus(input({ state: { ...state(), current } }));
    expect(r.daemon).toBe("RUNNING");
    expect(r.uptimeMinutes).toBe(70);
    expect(r.current?.elapsedMinutes).toBe(12);
    expect(r.current?.limitMinutes).toBe(90);
    expect(r.orphan).toBeNull();
  });
  it("reports the config model, and the live override when one is set", () => {
    const fromConfig = describeStatus(input());
    expect(fromConfig.model).toEqual({
      current: "opus",
      configured: "opus",
      source: "config",
      choices: MODEL_CHOICES,
    });
    const overridden = describeStatus(input({ state: { ...state(), model: "sonnet" } }));
    expect(overridden.model.current).toBe("sonnet");
    expect(overridden.model.source).toBe("override");
    expect(formatStatus(overridden)).toContain("model  sonnet (override; foreman.json says opus)");
    expect(formatStatus(fromConfig)).toContain("model  opus");
  });
  it("reports the fixed default effort and the levels a task may pick", () => {
    const r = describeStatus(input());
    expect(r.effort).toEqual({
      default: "high",
      levels: ["low", "medium", "high", "xhigh", "max"],
    });
    expect(formatStatus(r)).toContain("effort high (a task's effort:<level> label overrides)");
  });
  it("reports nowPhase: session, between_ticks, ticking, idle", () => {
    const sleeping = {
      ...state(),
      lastTickAt: "2026-09-04T05:09:00.000Z",
      nextTickAt: "2026-09-04T05:14:00.000Z",
      lastPlan: ["claim#143"],
    };
    expect(describeStatus(input({ state: { ...sleeping, current } })).nowPhase).toBe("session");
    expect(describeStatus(input({ state: sleeping })).nowPhase).toBe("between_ticks");
    // The next tick is due, so the daemon is inside an iteration rather than asleep.
    expect(
      describeStatus(input({ state: { ...sleeping, nextTickAt: "2026-09-04T05:09:30.000Z" } }))
        .nowPhase,
    ).toBe("ticking");
    expect(
      describeStatus(input({ state: { ...sleeping, lastPlan: ["idle(nothing eligible)"] } }))
        .nowPhase,
    ).toBe("idle");
    // A daemon that is not running has no tick coming, whatever the last plan said.
    expect(describeStatus(input({ state: sleeping, pidAlive: () => false })).nowPhase).toBe("idle");
  });
  it("is parked, with the reason, when the last preflight failed", () => {
    const capped = {
      ...state(),
      lastTickAt: "2026-09-04T05:09:00.000Z",
      nextTickAt: "2026-09-04T05:14:00.000Z",
      lastPlan: ["claim#143"],
      lastPreflight: { ok: false, reason: "daily session cap reached (20/20)" },
    };
    const r = describeStatus(input({ state: capped }));
    expect(r.nowPhase).toBe("parked");
    expect(formatStatus(r)).toContain("now    parked · daily session cap reached (20/20)");
    // A running session still outranks it: the tick that started it had a healthy preflight.
    expect(describeStatus(input({ state: { ...capped, current } })).nowPhase).toBe("session");
  });
  it("names a usage-limit pause and when it ends, in the report and the text", () => {
    const paused = {
      ...state(),
      lastTickAt: "2026-09-04T05:09:00.000Z",
      nextTickAt: "2026-09-04T07:52:00.000Z",
      lastPlan: ["claim#143"],
      lastPreflight: { ok: false, reason: "paused: usage limit until 07:52Z" },
      pausedUntil: "2026-09-04T07:52:00.000Z",
      pauseReason: "usage limit",
    };
    const r = describeStatus(input({ state: paused }));
    expect(r.pause).toEqual({
      until: "2026-09-04T07:52:00.000Z",
      reason: "usage limit",
      label: "paused: usage limit until 07:52Z",
    });
    const text = formatStatus(r);
    expect(text).toContain("paused: usage limit until 07:52Z");
    expect(text).toContain("now    paused · usage limit until 07:52Z   (ctl go resumes now)");
    expect(text).not.toContain("retrying every tick");
    // Once the pause has ended it is not reported, whatever state.json still holds.
    const over = describeStatus(input({ state: paused, now: "2026-09-04T08:00:00.000Z" }));
    expect(over.pause).toBeNull();
  });
  it("reports the config cap, and the live override when one is set", () => {
    const fromConfig = describeStatus(input());
    expect(fromConfig.cap).toEqual({
      current: 20,
      configured: 20,
      source: "config",
      choices: CAP_CHOICES,
    });
    expect(fromConfig.today.cap).toBe(20);
    const raised = describeStatus(input({ state: { ...state(), maxSessionsPerDay: 50 } }));
    expect(raised.cap.current).toBe(50);
    expect(raised.cap.source).toBe("override");
    expect(raised.today.cap).toBe(50);
    expect(formatStatus(raised)).toContain("of 50 sessions");
  });
  it("counts the cap wait against the override, not the configured cap", () => {
    const sessions = Array.from({ length: 20 }, (_, i) =>
      session({
        t: `2026-09-04T0${i < 10 ? 0 : 1}:0${i % 10}:00.000Z`,
        issue: i,
        sessionId: `s-${i}`,
      }),
    );
    // At the configured cap of 20 the daemon is capped; raising it to 50 must clear that wait.
    const atCap = describeStatus(input({ sessions }));
    expect((atCap.board?.waiting ?? []).some((w) => w.kind === "cap")).toBe(true);
    const raised = describeStatus(
      input({ sessions, state: { ...state(), maxSessionsPerDay: 50 } }),
    );
    expect((raised.board?.waiting ?? []).some((w) => w.kind === "cap")).toBe(false);
  });
  it("STOPPED when exitedAt is set and the pid is dead", () => {
    const r = describeStatus(
      input({ state: { ...state(), exitedAt: now }, pidAlive: () => false }),
    );
    expect(r.daemon).toBe("STOPPED");
    expect(r.uptimeMinutes).toBeNull();
  });
  it("CRASHED plus ORPHAN when the daemon died but the child lives", () => {
    const r = describeStatus(
      input({ state: { ...state(), current }, pidAlive: (pid) => pid === 200 }),
    );
    expect(r.daemon).toBe("CRASHED");
    expect(r.orphan).toEqual({ pid: 200, issue: 146 });
  });
  it("UNKNOWN without a state file", () => {
    const r = describeStatus(input({ state: null }));
    expect(r.daemon).toBe("UNKNOWN");
    expect(r.pid).toBeNull();
  });
  it("today's count and spend come from the session log", () => {
    const e = (t: string, costUsd: number) => session({ t, role: "reviewer", costUsd });
    const r = describeStatus(
      input({ sessions: [e("2026-09-04T01:00:00.000Z", 1), e("2026-09-04T02:00:00.000Z", 2)] }),
    );
    expect(r.today).toEqual({ count: 2, cap: 20, spendUsd: 3 });
    expect(r.recent).toHaveLength(2);
    expect(r.recent[0]?.t).toBe("2026-09-04T02:00:00.000Z"); // newest first
  });
});

describe("formatStatus", () => {
  it("prints the headline, the session and the orphan warning", () => {
    const text = formatStatus(
      describeStatus(
        input({
          state: { ...state(), current, lastPlan: ["plan#10"] },
          pidAlive: (pid) => pid === 200,
          stopPresent: true,
        }),
      ),
    );
    expect(text).toContain("foreman mac-a   CRASHED");
    expect(text).toContain("STOP: present");
    expect(text).toContain("builder #146 round 1 attempt 1");
    expect(text).toContain("12m of 90m");
    expect(text).toContain("ORPHAN child 200 still running for #146");
    expect(text).toContain("next   plan#10");
  });
  it("says between ticks, with the next tick time, while asleep with work planned", () => {
    const text = formatStatus(
      describeStatus(
        input({
          state: {
            ...state(),
            lastTickAt: "2026-09-04T05:09:00.000Z",
            nextTickAt: "2026-09-04T05:14:00.000Z",
            lastPlan: ["claim#143"],
          },
        }),
      ),
    );
    expect(text).toContain("now    between ticks · next 05:14:00Z");
    expect(text).not.toContain("now    idle");
  });
  it("says idle only when the last plan found nothing eligible", () => {
    const text = formatStatus(
      describeStatus(
        input({
          state: {
            ...state(),
            lastTickAt: "2026-09-04T05:09:00.000Z",
            nextTickAt: "2026-09-04T05:14:00.000Z",
            lastPlan: ["idle(nothing eligible)"],
          },
        }),
      ),
    );
    expect(text).toContain("now    idle");
  });
  it("hints when there is no state file", () => {
    const text = formatStatus(describeStatus(input({ state: null })));
    expect(text).toContain("predates this feature");
  });
});

describe("live activity and board", () => {
  const activity = {
    ...emptyActivity(),
    turns: 23,
    lastEventAt: "2026-09-04T05:09:48.000Z",
    lastTool: {
      name: "Edit",
      summary: "docs/plan.md",
      at: "2026-09-04T05:09:48.000Z",
      subagent: false,
    },
    lastText: { text: "Now I'll write the plan.", at: "2026-09-04T05:09:00.000Z" },
    tokens: { input: 41_200, output: 6_100, cacheRead: 0, cacheWrite: 0 },
  };
  it("computes silentMinutes from lastEventAt and flags a stall at the threshold", () => {
    const fresh = describeStatus(
      input({ state: { ...state(), current: { ...current, activity } } }),
    );
    expect(fresh.current?.silentMinutes).toBe(0);
    expect(fresh.current?.stalled).toBe(false);
    const quiet = describeStatus(
      input({
        state: {
          ...state(),
          current: {
            ...current,
            activity: { ...activity, lastEventAt: "2026-09-04T05:05:00.000Z" },
          },
        },
      }),
    );
    expect(quiet.current?.silentMinutes).toBe(5);
    expect(quiet.current?.stalled).toBe(true);
    const none = describeStatus(input({ state: { ...state(), current } }));
    expect(none.current?.silentMinutes).toBe(12); // falls back to startedAt
  });
  it("never shows STALLED for an older daemon with no activity, even past the threshold", () => {
    const r = describeStatus(input({ state: { ...state(), current } }));
    expect(r.current?.activity).toBeNull();
    expect(r.current?.silentMinutes).toBe(12); // >= stallMinutes (5)
    expect(r.current?.stalled).toBe(false);
  });
  it("marks the tick as blocked by the session", () => {
    expect(describeStatus(input({ state: { ...state(), current } })).tick?.blockedBySession).toBe(
      true,
    );
    expect(describeStatus(input()).tick?.blockedBySession).toBe(false);
  });
  it("carries the stored board's issues and groups into the report", () => {
    const groups = [
      {
        key: "none",
        kind: "none" as const,
        epic: null,
        phase: null,
        title: "No phase",
        state: null,
        paused: false,
        doneTasks: [],
      },
    ];
    const issues = [
      {
        issue: 7,
        title: "t",
        status: null,
        labels: [],
        group: "none",
        pr: null,
        dependsOn: [],
        openDependsOn: [],
        blocked: false,
        model: null,
        effort: null,
      },
    ];
    const board = {
      at: now,
      waiting: [],
      pipeline: [],
      owner: [],
      needsYou: [],
      phases: [],
      issues,
      groups,
      issuePrs: {},
      explain: [],
      prs: [],
    };
    const r = describeStatus(input({ state: { ...state(), board } }));
    expect(r.board?.issues).toEqual(issues);
    expect(r.board?.groups).toEqual(groups);
  });
  it("layers live STOP/preflight/cap waits over the stored board", () => {
    const board = {
      at: now,
      waiting: [
        { kind: "ci" as const, subject: "PR #1", detail: "PR #1 checks pending", since: null },
      ],
      pipeline: [],
      owner: [],
      needsYou: [],
      phases: [],
      issues: [],
      groups: [],
      issuePrs: {},
      explain: [],
      prs: [],
    };
    const r = describeStatus(input({ state: { ...state(), board }, stopPresent: true }));
    expect(r.board?.waiting.map((w) => w.kind)).toEqual(["stop", "ci"]);
    // The page's banners and Waiting on rows come from the same merged board.
    expect(r.attention.banners.map((w) => w.kind)).toEqual(["stop"]);
    expect(r.attention.waitRows.map((w) => w.kind)).toEqual(["ci"]);
    expect(r.attention.waiting).toBe(1);
    const noBoard = describeStatus(input({ stopPresent: true }));
    expect(noBoard.board?.waiting.map((w) => w.kind)).toEqual(["stop"]);
    expect(describeStatus(input({ state: null })).attention.needsYou).toBe(0);
    const capped = describeStatus(
      input({
        state: {
          ...state(),
          board,
          lastPreflight: { ok: false, reason: "daily session cap reached (20/20)" },
        },
        sessions: Array.from({ length: 20 }, (_, i) => session({ issue: i })),
      }),
    );
    expect(capped.board?.waiting.map((w) => w.kind)).toEqual(["cap", "ci"]);
  });
  it("overlays the running session onto the board (own-session visibility)", () => {
    const board = {
      at: now,
      waiting: [
        {
          kind: "review_cycle" as const,
          subject: "PR #175",
          detail: "PR #175 fix round 2 queued",
          since: null,
        },
      ],
      pipeline: [],
      owner: [],
      needsYou: [],
      phases: [],
      issues: [],
      groups: [],
      issuePrs: {},
      explain: [],
      prs: [],
    };
    const r = describeStatus(input({ state: { ...state(), board, current } }));
    expect(r.board?.pipeline[0]).toMatchObject({
      issue: 146,
      pr: 175,
      claim: { host: "mac-a", role: "builder", round: 1, at: current.startedAt },
      stages: { build: "active" },
    });
    expect(r.board?.waiting).toEqual([]);
  });
  it("formatStatus prints doing, stalled and waiting lines", () => {
    const board = {
      at: now,
      waiting: [
        {
          kind: "human" as const,
          subject: "epic #10",
          detail: "epic #10 awaits plan-approved",
          since: null,
        },
      ],
      pipeline: [],
      owner: [],
      needsYou: [],
      phases: [],
      issues: [],
      groups: [],
      issuePrs: {},
      explain: [],
      prs: [],
    };
    const text = formatStatus(
      describeStatus(
        input({
          state: {
            ...state(),
            board,
            current: {
              ...current,
              activity: { ...activity, lastEventAt: "2026-09-04T05:03:00.000Z" },
            },
          },
        }),
      ),
    );
    expect(text).toContain(
      "doing  Edit docs/plan.md  (7m ago)  turns 23  tokens 41.2k in / 6.1k out",
    );
    expect(text).toContain('       "Now I\'ll write the plan."');
    expect(text).toContain("STALLED  no output for 7m (limit 90m; ctl stop to interrupt)");
    expect(text).toContain("waiting  epic #10 awaits plan-approved");
  });
  it("formatStatus prints the needs-you list, and says nothing when it is empty", () => {
    const board = {
      at: now,
      waiting: [],
      pipeline: [],
      owner: [],
      needsYou: [
        {
          issue: 165,
          title: "Decision: who owns .claude/**",
          labels: ["decision", "needs-owner"],
          // A week old: the case the card exists for, and the one a bare clock time cannot say.
          since: "2026-08-28T05:03:00.000Z",
          itemId: "PVTI_165",
          reviewOf: null,
          phaseReview: false,
        },
        {
          issue: 5,
          title: "Task 5",
          labels: ["blocked"],
          since: "2026-09-04T04:00:00.000Z",
          itemId: null,
          reviewOf: null,
          phaseReview: false,
        },
      ],
      phases: [],
      issues: [],
      groups: [],
      issuePrs: {},
      explain: [],
      prs: [],
    };
    const text = formatStatus(describeStatus(input({ state: { ...state(), board } })));
    expect(text).toContain(
      "needs you  #165 decision,needs-owner Decision: who owns .claude/** (waiting 168h07m) · #5 blocked Task 5 (waiting 1h10m)",
    );
    expect(formatStatus(describeStatus(input()))).toContain("needs you  nothing");
  });
  it("formatStatus prints a phase line per approved phase, and says so when there is none", () => {
    const board = {
      at: now,
      waiting: [],
      pipeline: [],
      owner: [],
      needsYou: [],
      phases: [
        {
          epic: 10,
          phase: 1,
          title: "Phase 1 — lessons",
          tasksDone: 7,
          tasksTotal: 12,
          spendUsd: 42.5,
          sessions: 23,
          medianMergeMinutes: 95,
          mergedTasks: 7,
          tasks: [],
        },
      ],
      issues: [],
      groups: [],
      issuePrs: {},
      explain: [],
      prs: [],
    };
    const text = formatStatus(describeStatus(input({ state: { ...state(), board } })));
    expect(text).toContain(
      "phase  #10 phase 1 Phase 1 — lessons   7/12 tasks   $42.50 over 23 sessions   median 1h35m claim→merge (7 merged)",
    );
    expect(formatStatus(describeStatus(input()))).toContain("phase  no approved phase in flight");
  });
});

describe("describeStatus doctor", () => {
  const doctor = {
    hash: "h",
    ranAt: "2026-09-04T04:30:00.000Z",
    denied: 3,
    allowed: 5,
    untested: 1,
    rejected: 0,
    sessionId: "7f1c0000",
    error: null,
  };
  it("passes state.doctor through and prints one line when there is something to fix", () => {
    const r = describeStatus(input({ instance: "mc", state: { ...state(), doctor } }));
    expect(r.doctor).toEqual(doctor);
    expect(formatStatus(r)).toContain("doctor: 3 denied, 1 untested  (run: foreman -p mc doctor)");
  });
  it("prints nothing for a clean run or no run", () => {
    const clean = { ...doctor, denied: 0, untested: 0 };
    expect(
      formatStatus(describeStatus(input({ state: { ...state(), doctor: clean } }))),
    ).not.toContain("doctor");
    expect(describeStatus(input()).doctor).toBeNull();
  });
});
