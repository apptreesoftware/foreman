import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { comment, epic, hoursAgo, issue, pr, snapshot } from "../test/helpers.ts";
import { parseConfig } from "./config.ts";
import type { Spawner } from "./dispatch.ts";
import { type Exec, realExec } from "./exec.ts";
import type { GitHubApi } from "./github.ts";
import { fmt, openClaim } from "./ledger.ts";
import {
  ACTIVITY_FLUSH_MS,
  buildSnapshot,
  type Ctx,
  effortFor,
  ensureLogin,
  execute,
  idleSeconds,
  MAX_BACKOFF_SECONDS,
  MAX_IDLE_SECONDS,
  modelFor,
  runForever,
  runOnce,
  snapshotFingerprint,
  type TickOutcome,
} from "./loop.ts";
import type { LabelledIssue, NotifyEvent, NotifyPort } from "./notify.ts";
import { defaultRepoConfig } from "./repo-config.ts";
import { plan } from "./state.ts";
import type { Board } from "./state-file.ts";
import type { ClosedDecision, Issue } from "./types.ts";

const cfg = parseConfig(
  JSON.stringify({
    repo: "o/r",
    project: 2,
    host: "mac-a",
    repoDir: "/repo",
    workDir: "/work",
    wallClockMinutes: 1,
  }),
);

function fakeGh(issues: Issue[], closedDecisions: ClosedDecision[] = []) {
  const calls: string[] = [];
  const rec =
    (name: string) =>
    async (...a: unknown[]) => {
      calls.push(`${name} ${a.map(String).join(" ")}`);
    };
  const gh: GitHubApi = {
    dryRun: false,
    listIssues: async () => issues,
    getIssue: async (n) => issues.find((i) => i.number === n) as Issue,
    listClosedDecisions: async (since: string) => {
      calls.push(`listClosedDecisions ${since}`);
      return closedDecisions;
    },
    listOpenPRs: async () => [],
    listMergedPRs: async () => {
      calls.push("listMergedPRs");
      return [];
    },
    subIssues: async () => [],
    branchLastCommitAt: async () => null,
    hasWriteAccess: async () => true,
    setStatus: rec("setStatus"),
    addToProject: async () => "PVTI_new",
    comment: rec("comment"),
    addLabels: rec("addLabels"),
    removeLabels: rec("removeLabels"),
    assign: rec("assign"),
    unassign: rec("unassign"),
    editBody: rec("editBody"),
    closeIssue: rec("closeIssue"),
    mergePR: rec("mergePR"),
    rerunFailedChecks: async (sha: string) => {
      calls.push(`rerunFailedChecks ${sha}`);
      return 99;
    },
    createIssue: async () => 999,
    addSubIssue: rec("addSubIssue"),
    viewerLogin: async () => "matthewtsmith",
    defaultBranch: async () => "main",
    tokenScopes: async () => ["project"],
    listLabels: async () => [],
    createLabel: rec("createLabel"),
    createProject: async () => 1,
    linkProject: rec("linkProject"),
    projectFields: async () => ({ projectId: "PVT_1", status: null }),
    setStatusOptions: rec("setStatusOptions"),
    fileOnDefaultBranch: async () => true,
    prRefs: async () => ({ baseRefName: "main", headRefName: "feat/1-x" }),
  };
  return { gh, calls };
}

/** Epic #200 plus #190, the task a half-finished earlier apply already created for it. */
const reusePlanIssues = () => [
  issue({
    number: 200,
    labels: ["epic", "phase:2", "plan-approved"],
    body: "## Spec\ndocs/superpowers/specs/2026-09-03-phase-02-x-design.md",
  }),
  issue({
    number: 190,
    title: "t2",
    body: "## Goal\n…\n\nParent epic: #200",
    labels: ["phase:2"],
    status: "Backlog",
  }),
];

const reusePlanCtx: Partial<Ctx> = {
  planFiles: async () => ["docs/superpowers/plans/2026-09-10-phase-02-plan.issues.json"],
  readPlanFile: async () =>
    JSON.stringify({
      epic: 200,
      tasks: [{ title: "t2", body: "b2", labels: ["phase:2", "size:M"] }],
    }),
};

const okSpawn =
  (outcome: object): Spawner =>
  async () => ({
    code: 0,
    timedOut: false,
    interrupted: false,
    stderr: "",
    stdout: JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 2,
      total_cost_usd: 0.5,
      duration_ms: 100,
      session_id: "s",
      result: "x",
      structured_output: outcome,
    }),
  });

function recordNotify() {
  const events: NotifyEvent[] = [];
  const parked: (string | null)[] = [];
  const decisions: number[][] = [];
  const port: NotifyPort = {
    send: async (e) => {
      events.push(e);
    },
    syncParked: async (r) => {
      parked.push(r);
    },
    syncDecisions: async (issues: LabelledIssue[]) => {
      decisions.push(issues.map((i) => i.number));
    },
  };
  const kinds = () => events.map((e) => e.kind);
  return { events, parked, decisions, port, kinds };
}

/** `runRole` writes the composed role prompt and settings here before every dispatch. */
const CTX_STATE_DIR = mkdtempSync(join(tmpdir(), "tt-loop-ctx-"));

function ctx(over: Partial<Ctx>): Ctx {
  const { gh } = fakeGh([]);
  return {
    cfg,
    gh,
    notify: recordNotify().port,
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    spawn: okSpawn({ outcome: "pr_opened", pr: 5, notes: "" }),
    dryRun: false,
    stateDir: CTX_STATE_DIR,
    readFile: () => null,
    planFiles: async () => [],
    readPlanFile: async () => null,
    login: "matthewtsmith",
    ensureWorktree: async () => "/work/1",
    removeWorktree: async () => {},
    transcriptExists: () => true,
    artifactsDir: join(CTX_STATE_DIR, "artifacts"),
    copyDir: async () => {},
    now: () => "2026-09-03T12:00:00Z",
    signal: new AbortController().signal,
    stopMode: () => null,
    state: null,
    repo: defaultRepoConfig(),
    targetBranch: "main",
    instance: "widgets",
    hookLog: () => {},
    ...over,
  };
}

function memState() {
  let s: Record<string, unknown> = {};
  return {
    patches: [] as Partial<Record<string, unknown>>[],
    store: {
      get: () => s as never,
      patch: (p: Record<string, unknown>) => {
        s = { ...s, ...p };
        return s as never;
      },
    },
    get: () => s,
  };
}

// A worktree holding `.validation-artifacts/<pr>/<name>` and an empty artifacts destination,
// both under one temp dir the caller removes.
async function artifactFixture(pr: number, name: string) {
  const tmp = await mkdtemp(join(tmpdir(), "tt-artifacts-"));
  const worktree = join(tmp, "wt");
  const artifactsDir = join(tmp, "artifacts");
  await mkdir(join(worktree, ".validation-artifacts", String(pr)), { recursive: true });
  await writeFile(join(worktree, ".validation-artifacts", String(pr), name), "png");
  return { tmp, worktree, artifactsDir };
}

describe("execute", () => {
  it("reuses the tick's snapshot instead of re-reading the issue", async () => {
    const i = issue({ number: 1, status: "In Review" });
    const { gh } = fakeGh([i]);
    let reads = 0;
    const counting = {
      ...gh,
      getIssue: async (n: number) => {
        reads += 1;
        return gh.getIssue(n);
      },
    };
    await execute(
      { type: "merge", pr: 9, issue: 1 },
      ctx({ gh: counting }),
      snapshot({ issues: [i] }),
    );
    expect(reads).toBe(0);
    // Without a snapshot it still works, at the cost of one single-issue read.
    await execute({ type: "merge", pr: 9, issue: 1 }, ctx({ gh: counting }));
    expect(reads).toBe(1);
  });
  it("ci_rerun: reruns the failed jobs and records the sha, starting no session", async () => {
    const sha = "1111111111111111111111111111111111111111";
    const i = issue({ number: 1, status: "In Review" });
    const { gh, calls } = fakeGh([i]);
    const r = await execute(
      { type: "ci_rerun", pr: 9, issue: 1, sha },
      ctx({ gh }),
      snapshot({ issues: [i] }),
    );
    // "noop": nothing spends a claude session here, and the checks stay pending for minutes, so
    // the tick must not treat the rerun as work worth an immediate re-tick.
    expect(r).toBe("noop");
    expect(calls).toEqual([
      `rerunFailedChecks ${sha}`,
      `comment issue 1 ${fmt.ciRerun("mac-a", sha)}`,
    ]);
  });
  it("ci_rerun: a run still in progress spends no budget and posts no ledger line", async () => {
    const sha = "1111111111111111111111111111111111111111";
    const i = issue({ number: 1, status: "In Review" });
    const { gh, calls } = fakeGh([i]);
    const running = {
      ...gh,
      rerunFailedChecks: async (s: string) => {
        calls.push(`rerunFailedChecks ${s}`);
        return "running" as const;
      },
    };
    const r = await execute(
      { type: "ci_rerun", pr: 9, issue: 1, sha },
      ctx({ gh: running }),
      snapshot({ issues: [i] }),
    );
    expect(r).toBe("noop");
    // No ledger line: the one rerun per head commit is still owed, so the next tick tries again
    // instead of escalating to a fix round or a block (#36).
    expect(calls).toEqual([`rerunFailedChecks ${sha}`]);
  });
  it("ci_rerun: nothing rerunnable still spends the budget, so red CI escalates", async () => {
    const sha = "1111111111111111111111111111111111111111";
    const i = issue({ number: 1, status: "In Review" });
    const { gh, calls } = fakeGh([i]);
    const none = {
      ...gh,
      rerunFailedChecks: async (s: string) => {
        calls.push(`rerunFailedChecks ${s}`);
        return null;
      },
    };
    await execute(
      { type: "ci_rerun", pr: 9, issue: 1, sha },
      ctx({ gh: none }),
      snapshot({ issues: [i] }),
    );
    expect(calls).toEqual([
      `rerunFailedChecks ${sha}`,
      `comment issue 1 ${fmt.ciRerun("mac-a", sha)}`,
    ]);
  });
  it("skip_validator: names the skip-list labels the issue actually carries", async () => {
    const i = issue({
      number: 1,
      status: "In Review",
      labels: ["area:db", "area:infra", "size:S"],
    });
    const { gh, calls } = fakeGh([i]);
    const repo = defaultRepoConfig();
    await execute(
      { type: "skip_validator", pr: 9, issue: 1 },
      ctx({
        gh,
        repo: { ...repo, validator: { skipLabels: ["area:db", "area:infra", "area:shared"] } },
      }),
      snapshot({ issues: [i] }),
    );
    expect(calls).toContain("addLabels pr 9 validator:skipped");
    expect(calls).toContain(
      "comment pr 9 validator skipped by foreman@mac-a: issue carries only area:db, area:infra",
    );
  });
  it("merge: merges, comments, closes, marks Done, removes worktree", async () => {
    const i = issue({ number: 1, status: "In Review" });
    const { gh, calls } = fakeGh([i]);
    let removed = false;
    const r = await execute(
      { type: "merge", pr: 9, issue: 1 },
      ctx({
        gh,
        removeWorktree: async () => {
          removed = true;
        },
      }),
    );
    expect(r).toBe("continue");
    expect(calls).toEqual(
      expect.arrayContaining([
        "mergePR 9",
        `comment issue 1 ${fmt.merged("mac-a")}`,
        "closeIssue 1",
        "setStatus PVTI_1 Done",
      ]),
    );
    expect(removed).toBe(true);
  });
  it("merge: records the claim→merge span in merges.log", async () => {
    const i = issue({
      number: 1,
      status: "In Review",
      comments: [
        comment(
          "claimed by mac-a at 2026-09-03T10:00:00Z role=builder round=1",
          "2026-09-03T10:00:00Z",
        ),
      ],
    });
    const { gh } = fakeGh([i]);
    const dir = mkdtempSync(join(tmpdir(), "tt-loop-"));
    await execute(
      { type: "merge", pr: 9, issue: 1 },
      ctx({ gh, stateDir: dir }),
      snapshot({ issues: [i] }),
    );
    expect(JSON.parse(readFileSync(join(dir, "merges.log"), "utf8").trim())).toEqual({
      issue: 1,
      pr: 9,
      host: "mac-a",
      claimedAt: "2026-09-03T10:00:00Z",
      mergedAt: "2026-09-03T12:00:00Z",
    });
  });
  it("claim: a rebase round keeps the issue In Review and hands the builder the rebase notes", async () => {
    const i = issue({ number: 1, status: "In Review" });
    const { gh, calls } = fakeGh([i]);
    const inputs: string[] = [];
    const spawn: Spawner = async (_cmd, _args, opts) => {
      inputs.push(opts.input);
      return okSpawn({ outcome: "pr_opened", pr: 9, notes: "" })("", [], opts);
    };
    const r = await execute(
      { type: "claim", issue: 1, role: "builder", pr: 9, round: 2, rebase: true },
      ctx({ gh, spawn }),
    );
    expect(r).toBe("stop");
    expect(calls[0]).toMatch(/^comment issue 1 claimed by mac-a at \S+ role=builder round=2$/);
    expect(calls).not.toContain("setStatus PVTI_1 In Progress");
    expect(inputs[0]).toContain("rebase round");
    expect(inputs[0]).not.toContain("fix round");
  });
  it("claim: a PR aimed at another branch never lends its branch, and the prompt names the target", async () => {
    const i = issue({ number: 1, title: "Thing", status: "In Review" });
    const { gh } = fakeGh([i]);
    gh.listOpenPRs = async () => [
      pr({ number: 9, issue: 1, baseRefName: "main", headRefName: "someone-elses-branch" }),
    ];
    const branches: string[] = [];
    const inputs: string[] = [];
    const spawn: Spawner = async (_cmd, _args, opts) => {
      inputs.push(opts.input);
      return okSpawn({ outcome: "approved", pr: 9, notes: "" })("", [], opts);
    };
    await execute(
      { type: "claim", issue: 1, role: "reviewer", pr: 9, round: 1 },
      ctx({
        gh,
        spawn,
        targetBranch: "v2",
        ensureWorktree: async (_c, _i, branch) => {
          branches.push(branch);
          return "/work/1";
        },
      }),
    );
    expect(branches).toEqual(["feat/1-thing"]);
    expect(inputs[0]).toContain("Never touch v2.");
  });
  it("claim: a PR whose head is a protected branch never lends it to the worktree", async () => {
    const i = issue({ number: 1, title: "Thing", status: "In Review" });
    const { gh } = fakeGh([i]);
    gh.listOpenPRs = async () => [
      pr({ number: 9, issue: 1, baseRefName: "v2", headRefName: "main" }),
    ];
    const branches: string[] = [];
    await execute(
      { type: "claim", issue: 1, role: "builder", pr: 9, round: 2 },
      ctx({
        gh,
        targetBranch: "v2",
        ensureWorktree: async (_c, _i, branch) => {
          branches.push(branch);
          return "/work/1";
        },
      }),
    );
    expect(branches).toEqual(["feat/1-thing"]);
  });
  it("pr_opened on a PR aimed at another branch blocks the task instead of moving it to In Review", async () => {
    const i = issue({ number: 1, title: "Thing" });
    const { gh, calls } = fakeGh([i]);
    const asked: number[] = [];
    gh.prRefs = async (n) => {
      asked.push(n);
      return { baseRefName: "main", headRefName: "feat/1-thing" };
    };
    const n = recordNotify();
    await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({ gh, notify: n.port, targetBranch: "v2" }),
    );
    const reason =
      "PR #5 targets main, not v2; re-aim it (gh pr edit 5 --base v2), or drop the task from its body, and press Unblock";
    expect(asked).toEqual([5]);
    expect(calls).not.toContain("setStatus PVTI_1 In Review");
    expect(calls).toContain("addLabels issue 1 blocked");
    expect(calls).toContain(`comment issue 1 blocked by foreman@mac-a: ${reason}`);
    expect(calls).toContain("unassign 1 matthewtsmith");
    expect(n.events).toEqual([{ kind: "blocked", issue: 1, title: "Thing", reason }]);
  });
  it("pr_opened on a PR from a protected branch blocks the task, even aimed at the target", async () => {
    const i = issue({ number: 1, title: "Thing" });
    const { gh, calls } = fakeGh([i]);
    gh.prRefs = async () => ({ baseRefName: "v2", headRefName: "main" });
    await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({ gh, targetBranch: "v2" }),
    );
    expect(calls).not.toContain("setStatus PVTI_1 In Review");
    expect(calls).toContain("addLabels issue 1 blocked");
    expect(
      calls.some((c) =>
        c.startsWith("comment issue 1 blocked by foreman@mac-a: PR #5 comes from main"),
      ),
    ).toBe(true);
  });
  it("pr_opened on a PR aimed at the target moves the task to In Review as before", async () => {
    const i = issue({ number: 1, title: "Thing" });
    const { gh, calls } = fakeGh([i]);
    gh.prRefs = async () => ({ baseRefName: "v2", headRefName: "feat/1-thing" });
    await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({ gh, targetBranch: "v2" }),
    );
    expect(calls).toContain("setStatus PVTI_1 In Review");
    expect(calls).not.toContain("addLabels issue 1 blocked");
  });
  it("pr_opened still moves to In Review when the PR's base cannot be read", async () => {
    const i = issue({ number: 1, title: "Thing" });
    const { gh, calls } = fakeGh([i]);
    gh.prRefs = async () => {
      throw new Error("gh: rate limited");
    };
    await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({ gh, targetBranch: "v2" }),
    );
    // The snapshot's off-target rule blocks it on the next tick if the base was wrong after all.
    expect(calls).toContain("setStatus PVTI_1 In Review");
  });
  it("claim: comments, assigns, sets In Progress, dispatches, applies pr_opened", async () => {
    const i = issue({ number: 1 });
    const { gh, calls } = fakeGh([i]);
    const r = await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({ gh }),
    );
    expect(r).toBe("stop");
    expect(calls[0]).toMatch(/^comment issue 1 claimed by mac-a at \S+ role=builder round=1$/);
    expect(calls).toContain("assign 1 matthewtsmith");
    expect(calls).toContain("setStatus PVTI_1 In Progress");
    expect(
      calls.some((c) =>
        /^comment issue 1 session [0-9a-f-]{36} on mac-a role=builder attempt=1$/.test(c),
      ),
    ).toBe(true);
    expect(
      calls.some((c) =>
        c.startsWith("comment issue 1 session s finished on mac-a: outcome=pr_opened"),
      ),
    ).toBe(true);
    expect(calls).toContain("setStatus PVTI_1 In Review");
  });
  it("runs the served repo's session hooks around the session, wiring env and prompt lines into the dispatch", async () => {
    const fixtureRepo = join(import.meta.dirname, "../test/fixtures/repo");
    const wt = mkdtempSync(join(tmpdir(), "tt-hooks-wt-"));
    const seen: { env?: NodeJS.ProcessEnv; input?: string } = {};
    const spawn: Spawner = async (_c, _a, opts) => {
      seen.env = opts.env;
      seen.input = opts.input;
      return {
        code: 0,
        timedOut: false,
        interrupted: false,
        stderr: "",
        stdout: JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          num_turns: 2,
          total_cost_usd: 0.5,
          duration_ms: 100,
          session_id: "s",
          result: "x",
          structured_output: { outcome: "pr_opened", pr: 9, notes: "" },
        }),
      };
    };
    const i = issue({ number: 1 });
    const { gh } = fakeGh([i]);
    await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({
        gh,
        cfg: { ...cfg, repoDir: fixtureRepo },
        // Real exec so the fixture hooks actually run; the spawn double stands in for `claude`.
        exec: realExec,
        spawn,
        ensureWorktree: async () => wt,
      }),
    );
    expect(existsSync(join(wt, ".before-ran"))).toBe(true);
    expect(existsSync(join(wt, ".after-ran"))).toBe(true);
    expect(seen.env?.APP_PORT).toBe("8182");
    expect(seen.input).toContain("Local URLs");
  });
  it("still runs after-session when the dispatch itself throws", async () => {
    const fixtureRepo = join(import.meta.dirname, "../test/fixtures/repo");
    const wt = mkdtempSync(join(tmpdir(), "tt-hooks-throw-"));
    const spawn: Spawner = async () => {
      throw new Error("boom: claude never started");
    };
    const i = issue({ number: 1 });
    const { gh } = fakeGh([i]);
    await expect(
      execute(
        { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
        ctx({
          gh,
          cfg: { ...cfg, repoDir: fixtureRepo },
          exec: realExec,
          spawn,
          ensureWorktree: async () => wt,
        }),
      ),
    ).rejects.toThrow("boom: claude never started");
    expect(existsSync(join(wt, ".before-ran"))).toBe(true);
    expect(existsSync(join(wt, ".after-ran"))).toBe(true);
  });
  it("a failing before-session hook blocks the issue instead of wedging the tick", async () => {
    const fixtureRepo = join(import.meta.dirname, "../test/fixtures/repo-failing-hook");
    const wt = mkdtempSync(join(tmpdir(), "tt-hook-fail-wt-"));
    const i = issue({ number: 1 });
    const { gh, calls } = fakeGh([i]);
    const notify = recordNotify();
    let spawned = false;
    const r = await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({
        gh,
        notify: notify.port,
        cfg: { ...cfg, repoDir: fixtureRepo },
        exec: realExec,
        spawn: async () => {
          spawned = true;
          throw new Error("claude must never be spawned here");
        },
        ensureWorktree: async () => wt,
      }),
    );
    expect(r).toBe("stop");
    expect(spawned).toBe(false);
    // after-session still ran, so whatever a half-finished before-session left is undone.
    expect(existsSync(join(wt, ".after-ran"))).toBe(true);
    expect(
      calls.some((c) => c.startsWith("comment issue 1 released by mac-a: setup failed:")),
    ).toBe(true);
    expect(calls).toContain("unassign 1 matthewtsmith");
    expect(calls).toContain("addLabels issue 1 blocked");
    const blocked = calls.find((c) => c.startsWith("comment issue 1 blocked by foreman@mac-a:"));
    expect(blocked).toContain("the stack is not up");
    expect(notify.kinds()).toEqual(["blocked"]);
  });
  it("a worktree that cannot be created blocks the issue too", async () => {
    const i = issue({ number: 1 });
    const { gh, calls } = fakeGh([i]);
    const notify = recordNotify();
    let spawned = false;
    const r = await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({
        gh,
        notify: notify.port,
        spawn: async () => {
          spawned = true;
          throw new Error("claude must never be spawned here");
        },
        ensureWorktree: async () => {
          throw new Error("setup command failed in /work/1: no lockfile");
        },
      }),
    );
    expect(r).toBe("stop");
    expect(spawned).toBe(false);
    expect(
      calls.some((c) =>
        c.startsWith("comment issue 1 released by mac-a: setup failed: setup command failed"),
      ),
    ).toBe(true);
    expect(calls).toContain("addLabels issue 1 blocked");
    expect(calls).toContain("unassign 1 matthewtsmith");
    expect(notify.kinds()).toEqual(["blocked"]);
  });
  it("a setup failure clears state.current so the page does not show a session that never ran", async () => {
    const i = issue({ number: 1 });
    const { gh } = fakeGh([i]);
    const st = memState();
    await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({
        gh,
        state: st.store,
        ensureWorktree: async () => {
          throw new Error("boom");
        },
      }),
    );
    expect(st.get().current).toBeNull();
  });
  it("claim: releases on conflict with an alphabetically earlier host", async () => {
    const i = issue({
      number: 1,
      comments: [comment(fmt.claimed("mac-0", hoursAgo(0), "builder", 1))],
    });
    const { gh, calls } = fakeGh([i]);
    let spawned = false;
    await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({
        gh,
        spawn: async () => {
          spawned = true;
          return { code: 1, stdout: "", stderr: "", timedOut: false, interrupted: false };
        },
      }),
    );
    expect(spawned).toBe(false);
    expect(calls).toContain(`comment issue 1 ${fmt.released("mac-a", "conflict")}`);
    expect(calls).toContain("unassign 1 matthewtsmith");
  });
  it("outcomes map to labels", async () => {
    const cases: Array<[object, string[]]> = [
      [{ outcome: "approved", pr: 9, notes: "" }, ["addLabels pr 9 reviewer:approved"]],
      [{ outcome: "changes_requested", pr: 9, notes: "" }, ["addLabels pr 9 reviewer:changes"]],
      [{ outcome: "passed", pr: 9, notes: "" }, ["addLabels pr 9 validator:passed"]],
      [{ outcome: "failed", pr: 9, notes: "" }, ["addLabels pr 9 validator:failed"]],
      [
        { outcome: "blocked", pr: null, notes: "why" },
        ["addLabels issue 1 blocked", "unassign 1 matthewtsmith"],
      ],
    ];
    for (const [outcome, expected] of cases) {
      const { gh, calls } = fakeGh([issue({ number: 1, status: "In Review" })]);
      await execute(
        { type: "claim", issue: 1, role: "reviewer", pr: 9, round: 1 },
        ctx({ gh, spawn: okSpawn(outcome) }),
      );
      for (const e of expected) expect(calls, JSON.stringify(outcome)).toContain(e);
    }
  });
  it("copies the validator's worktree artifacts to the artifacts dir on passed and failed", async () => {
    for (const outcome of ["passed", "failed"] as const) {
      const { tmp, worktree, artifactsDir } = await artifactFixture(9, "01-health.png");
      const { gh, calls } = fakeGh([issue({ number: 1, status: "In Review" })]);
      await execute(
        { type: "claim", issue: 1, role: "validator", pr: 9, round: 1 },
        ctx({
          gh,
          spawn: okSpawn({ outcome, pr: 9, notes: "" }),
          ensureWorktree: async () => worktree,
          artifactsDir,
          copyDir: async (src, dest) => {
            await cp(src, dest, { recursive: true, force: true });
          },
        }),
      );
      expect(existsSync(join(artifactsDir, "9", "01-health.png")), outcome).toBe(true);
      expect(calls, outcome).toContain(`addLabels pr 9 validator:${outcome}`);
      await rm(tmp, { recursive: true, force: true });
    }
  });
  it("skips the artifact copy when the validator left no artifacts directory", async () => {
    const { gh } = fakeGh([issue({ number: 1, status: "In Review" })]);
    let copied = 0;
    await execute(
      { type: "claim", issue: 1, role: "validator", pr: 9, round: 1 },
      ctx({
        gh,
        spawn: okSpawn({ outcome: "passed", pr: 9, notes: "" }),
        ensureWorktree: async () => join(tmpdir(), "tt-does-not-exist"),
        copyDir: async () => {
          copied += 1;
        },
      }),
    );
    expect(copied).toBe(0);
  });
  it("fix round clears the request labels before dispatch", async () => {
    const { gh, calls } = fakeGh([issue({ number: 1, status: "In Review" })]);
    await execute({ type: "claim", issue: 1, role: "builder", pr: 9, round: 2 }, ctx({ gh }));
    expect(calls).toContain("removeLabels pr 9 reviewer:changes,validator:failed");
  });
  it("exhausted retries block the issue with a log excerpt", async () => {
    const { gh, calls } = fakeGh([issue({ number: 1 })]);
    const spawn: Spawner = async () => ({
      code: 1,
      stdout: "",
      stderr: "boom",
      timedOut: true,
      interrupted: false,
    });
    await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({ gh, spawn }),
    );
    expect(calls).toContain("addLabels issue 1 blocked");
    expect(
      calls.some(
        (c) => c.startsWith("comment issue 1 blocked by foreman@mac-a") && c.includes("boom"),
      ),
    ).toBe(true);
  });
  it("resume uses the old session id when the transcript exists, else a new one", async () => {
    const seen: string[][] = [];
    const spawn: Spawner = async (_c, args) => {
      seen.push(args);
      return okSpawn({ outcome: "pr_opened", pr: 5, notes: "" })("claude", args, {
        cwd: "",
        env: {},
        input: "",
        timeoutMs: 1,
      });
    };
    const sid = "44444444-4444-4444-4444-444444444444";
    const { gh } = fakeGh([issue({ number: 1, status: "In Progress" })]);
    await execute(
      { type: "resume", issue: 1, role: "builder", sessionId: sid, pr: null },
      ctx({ gh, spawn, transcriptExists: () => true }),
    );
    expect(seen[0]?.join(" ")).toContain(`--resume ${sid}`);
    await execute(
      { type: "resume", issue: 1, role: "builder", sessionId: sid, pr: null },
      ctx({ gh, spawn, transcriptExists: () => false }),
    );
    expect(seen[1]?.join(" ")).not.toContain("--resume");
    expect(seen[1]?.join(" ")).toContain("--session-id");
  });
  it("plan claims the epic visibly: assign, In Progress, then hand it back to the owner", async () => {
    const { gh, calls } = fakeGh([
      issue({ number: 200, labels: ["epic", "phase:2", "agent-ready"], status: "Backlog" }),
    ]);
    await execute(
      { type: "plan", epic: 200 },
      ctx({ gh, spawn: okSpawn({ outcome: "plan_drafted", pr: 7, notes: "" }) }),
    );
    expect(calls).toContain("assign 200 matthewtsmith");
    expect(calls).toContain("setStatus PVTI_200 In Progress");
    expect(calls).toContain("setStatus PVTI_200 In Review");
    expect(calls).toContain("addLabels issue 200 needs-owner");
    expect(calls).toContain("removeLabels issue 200 agent-ready");
    expect(calls).toContain("unassign 200 matthewtsmith");
  });
  describe("two-stage planner", () => {
    // Replies with `outcome` under the session id the foreman gave it (as the real CLI does),
    // and keeps the prompt and the id.
    const spawnAs = (outcome: object, prompts: string[], ids: string[] = []): Spawner => {
      const inner = okSpawn(outcome);
      return async (c, a, o) => {
        prompts.push(o.input);
        const sid = a[a.indexOf("--session-id") + 1] as string;
        ids.push(sid);
        const r = await inner(c, a, o);
        return { ...r, stdout: r.stdout.replace('"session_id":"s"', `"session_id":"${sid}"`) };
      };
    };
    const epicIssue = (comments: Issue["comments"] = []) =>
      issue({
        number: 200,
        title: "Phase 2",
        labels: ["epic", "phase:2", "agent-ready"],
        comments,
      });
    // A gh whose comments land on the issue, so the next dispatch reads what the last one wrote.
    const ledgerGh = (comments: Issue["comments"] = []) => {
      const iss = epicIssue(comments);
      const { gh, calls } = fakeGh([iss]);
      const post = gh.comment;
      gh.comment = async (kind, n, body) => {
        await post(kind, n, body);
        if (kind === "issue" && n === 200)
          iss.comments.push({ author: "x", body, createdAt: "2026-09-03T12:00:00Z" });
      };
      return { gh, calls, iss };
    };
    const planAction = { type: "plan", epic: 200 } as const;

    it("tells a fresh epic's planner it is in the research stage", async () => {
      const prompts: string[] = [];
      const ids: string[] = [];
      const { gh } = ledgerGh();
      await execute(
        planAction,
        ctx({ gh, spawn: spawnAs({ outcome: "researched", pr: null, notes: "f" }, prompts, ids) }),
      );
      expect(prompts[0]).toContain("Stage: research.");
      expect(prompts[0]).not.toContain("Stage: draft.");
    });
    it("researched in the research stage adds no label, no notice, and keeps the epic", async () => {
      const n = recordNotify();
      const { gh, calls } = ledgerGh();
      await execute(
        planAction,
        ctx({
          gh,
          notify: n.port,
          spawn: spawnAs({ outcome: "researched", pr: null, notes: "f" }, []),
        }),
      );
      expect(calls.filter((c) => c.startsWith("addLabels"))).toEqual([]);
      expect(calls).not.toContain("unassign 200 matthewtsmith");
      expect(calls).not.toContain("setStatus PVTI_200 In Review");
      expect(n.events).toEqual([]);
    });
    it("the next session after researched is told the draft stage and the session id", async () => {
      const prompts: string[] = [];
      const ids: string[] = [];
      const { gh, iss } = ledgerGh();
      await execute(
        planAction,
        ctx({ gh, spawn: spawnAs({ outcome: "researched", pr: null, notes: "f" }, prompts, ids) }),
      );
      await execute(
        planAction,
        ctx({ gh, spawn: spawnAs({ outcome: "plan_drafted", pr: 7, notes: "" }, prompts, ids) }),
      );
      expect(prompts[1]).toContain("Stage: draft.");
      expect(prompts[1]).toContain(ids[0]);
      expect(prompts[1]).toContain("docs/superpowers/plans/*-phase-02-research.md");
      expect(iss.comments.some((c) => c.body.includes(`session ${ids[1]} finished`))).toBe(true);
    });
    it("a draft session that is blocked leaves the next one in the draft stage", async () => {
      const prompts: string[] = [];
      const ids: string[] = [];
      const { gh } = ledgerGh();
      const run = (o: object) => execute(planAction, ctx({ gh, spawn: spawnAs(o, prompts, ids) }));
      await run({ outcome: "researched", pr: null, notes: "f" });
      await run({ outcome: "blocked", pr: null, notes: "stuck" });
      await run({ outcome: "plan_drafted", pr: 7, notes: "" });
      expect(prompts.map((p) => /Stage: (\w+)\./.exec(p)?.[1])).toEqual([
        "research",
        "draft",
        "draft",
      ]);
    });
    describe("a resumed planner session", () => {
      const sid = "55555555-5555-4555-8555-555555555555";
      const resumeAction = {
        type: "resume",
        issue: 200,
        role: "planner",
        sessionId: sid,
        pr: null,
      } as const;
      const at = "2026-09-03T12:00:00Z";
      const started = {
        author: "x",
        body: `session ${sid} on mac-a role=planner attempt=1`,
        createdAt: at,
      };
      it("is told the draft stage when the ledger shows research done", async () => {
        const prior = "66666666-6666-4666-8666-666666666666";
        const { gh } = ledgerGh([
          { author: "x", body: `session ${prior} on mac-a role=planner attempt=1`, createdAt: at },
          {
            author: "x",
            body: `session ${prior} finished on mac-a: outcome=researched turns=3 cost=$0.10 duration=1m`,
            createdAt: "2026-09-03T12:05:00Z",
          },
          { ...started, createdAt: "2026-09-03T12:10:00Z" },
        ]);
        const prompts: string[] = [];
        await execute(
          resumeAction,
          ctx({
            gh,
            transcriptExists: () => false,
            spawn: spawnAs({ outcome: "plan_drafted", pr: 7, notes: "" }, prompts),
          }),
        );
        expect(prompts[0]).toContain("Stage: draft.");
        expect(prompts[0]).not.toContain("Stage: research.");
      });
      it("is told the research stage when the ledger shows no research yet", async () => {
        const { gh } = ledgerGh([started]);
        const prompts: string[] = [];
        await execute(
          resumeAction,
          ctx({
            gh,
            transcriptExists: () => false,
            spawn: spawnAs({ outcome: "researched", pr: null, notes: "f" }, prompts),
          }),
        );
        expect(prompts[0]).toContain("Stage: research.");
        expect(prompts[0]).not.toContain("Stage: draft.");
      });
    });
    it("researched in the draft stage blocks the epic", async () => {
      const { gh, calls } = ledgerGh();
      const prompts: string[] = [];
      const ids: string[] = [];
      await execute(
        planAction,
        ctx({ gh, spawn: spawnAs({ outcome: "researched", pr: null, notes: "f" }, prompts, ids) }),
      );
      await execute(
        planAction,
        ctx({ gh, spawn: spawnAs({ outcome: "researched", pr: null, notes: "g" }, prompts, ids) }),
      );
      expect(calls).toContain("addLabels issue 200 blocked");
      expect(calls.some((c) => c.includes("returned researched outside the research stage"))).toBe(
        true,
      );
      expect(calls).toContain("unassign 200 matthewtsmith");
    });
    it("researched from a role other than the planner blocks the task", async () => {
      const { gh, calls } = fakeGh([issue({ number: 1, status: "In Progress" })]);
      await execute(
        { type: "resume", issue: 1, role: "builder", sessionId: "x", pr: null },
        ctx({ gh, spawn: okSpawn({ outcome: "researched", pr: null, notes: "" }) }),
      );
      expect(calls).toContain("addLabels issue 1 blocked");
    });
    it("an old planner prompt still works: plan_drafted in the research stage is accepted", async () => {
      const prompts: string[] = [];
      const ids: string[] = [];
      const n = recordNotify();
      const { gh, calls } = ledgerGh();
      await execute(
        planAction,
        ctx({
          gh,
          notify: n.port,
          spawn: spawnAs({ outcome: "plan_drafted", pr: 7, notes: "" }, prompts, ids),
        }),
      );
      expect(prompts[0]).toContain("Stage: research.");
      expect(calls).toContain("addLabels issue 200 needs-owner");
      expect(calls).toContain("removeLabels issue 200 agent-ready");
      expect(calls).toContain("setStatus PVTI_200 In Review");
      expect(calls).not.toContain("addLabels issue 200 blocked");
      expect(n.events).toEqual([{ kind: "plan_drafted", epic: 200, title: "Phase 2", pr: 7 }]);
    });
    it("phase_close is told no stage", async () => {
      const prompts: string[] = [];
      const ids: string[] = [];
      const { gh } = fakeGh([
        issue({ number: 200, labels: ["epic", "phase:2", "plan-approved"], status: "In Progress" }),
      ]);
      await execute(
        { type: "phase_close", epic: 200 },
        ctx({
          gh,
          spawn: spawnAs({ outcome: "phase_closed", pr: null, notes: "" }, prompts, ids),
        }),
      );
      expect(prompts[0]).not.toContain("Stage:");
    });
  });
  it("phase_close does not move the epic to In Progress", async () => {
    const { gh, calls } = fakeGh([
      issue({ number: 200, labels: ["epic", "phase:2", "plan-approved"], status: "In Progress" }),
    ]);
    await execute(
      { type: "phase_close", epic: 200 },
      ctx({ gh, spawn: okSpawn({ outcome: "phase_closed", pr: null, notes: "" }) }),
    );
    expect(calls).not.toContain("setStatus PVTI_200 In Progress");
    expect(calls).toContain("setStatus PVTI_200 In Review");
    expect(calls).toContain("addLabels issue 200 needs-owner");
  });
  it("phase_close hands the phase-closer an index of the artifacts archived during the phase", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "tt-index-"));
    const artifactsDir = join(tmp, "artifacts");
    await mkdir(join(artifactsDir, "652"), { recursive: true });
    await writeFile(join(artifactsDir, "652", "01-card.png"), "png");
    const { gh } = fakeGh([
      issue({
        number: 200,
        labels: ["epic", "phase:2", "plan-approved"],
        comments: [comment("plan applied by foreman@mac-a", hoursAgo(5))],
      }),
    ]);
    const prompts: string[] = [];
    const inner = okSpawn({ outcome: "phase_closed", pr: null, notes: "review issue #55" });
    const spawn: Spawner = (cmd, args, opts) => {
      prompts.push(opts.input);
      return inner(cmd, args, opts);
    };
    await execute({ type: "phase_close", epic: 200 }, { ...ctx({ gh, spawn }), artifactsDir });
    await rm(tmp, { recursive: true, force: true });
    const prompt = prompts.join("\n");
    expect(prompt).toContain("- #652: 01-card.png");
    expect(prompt).toContain(`${artifactsDir}/<pr>/<file>`);
  });
  it("merge_plan squash-merges the plan PR and goes on to apply it in the same tick", async () => {
    const { gh, calls } = fakeGh([
      issue({ number: 200, labels: ["epic", "phase:2", "plan-approved"] }),
    ]);
    const r = await execute({ type: "merge_plan", epic: 200, pr: 279 }, ctx({ gh }));
    expect(r).toBe("continue");
    expect(calls).toEqual(["mergePR 279"]);
  });
  it("plan_pr_stuck tells the owner on the epic why the plan PR cannot merge", async () => {
    const { gh, calls } = fakeGh([
      issue({ number: 200, labels: ["epic", "phase:2", "plan-approved"] }),
    ]);
    const sha = "0123456789abcdef0123456789abcdef01234567";
    await execute(
      { type: "plan_pr_stuck", epic: 200, pr: 279, sha, reason: "checks failed" },
      ctx({ gh }),
    );
    expect(calls).toEqual([
      `comment issue 200 ${fmt.planPrStuck("mac-a", 279, sha, "checks failed")}`,
    ]);
  });
  it("apply_plan leaves the epic alone when the plan is not on origin/main yet", async () => {
    const { gh, calls } = fakeGh([
      issue({ number: 200, labels: ["epic", "phase:2", "plan-approved"] }),
    ]);
    const r = await execute(
      { type: "apply_plan", epic: 200 },
      ctx({ gh, planFiles: async () => [], readPlanFile: async () => null }),
    );
    // "noop": nothing was written, so the tick must not count this as work and re-tick at once.
    expect(r).toBe("noop");
    // No `plan applied` comment: planApplied() would read it as done and the epic would never
    // get its tasks. The next tick retries instead.
    expect(calls).toEqual([]);
  });
  it("apply_plan fetches origin before reading the plan", async () => {
    const gitCalls: string[][] = [];
    const { gh } = fakeGh([
      issue({
        number: 200,
        labels: ["epic", "phase:2", "plan-approved"],
        body: "## Spec\ndocs/superpowers/specs/2026-09-03-phase-02-x-design.md",
      }),
    ]);
    await execute(
      { type: "apply_plan", epic: 200 },
      ctx({
        gh,
        exec: async (_c, args) => {
          gitCalls.push(args);
          return { code: 0, stdout: "", stderr: "" };
        },
        planFiles: async () => [],
        readPlanFile: async () => null,
      }),
    );
    expect(gitCalls[0]).toEqual(["-C", "/repo", "fetch", "origin", "--prune"]);
  });
  it("apply_plan creates and updates tasks then labels them agent-ready", async () => {
    const existing = issue({ number: 201, labels: ["phase:2"], status: "Backlog" });
    const { gh, calls } = fakeGh([
      issue({
        number: 200,
        labels: ["epic", "phase:2", "plan-approved"],
        body: "## Spec\ndocs/superpowers/specs/2026-09-03-phase-02-x-design.md",
      }),
      existing,
    ]);
    const file = JSON.stringify({
      epic: 200,
      tasks: [
        { number: 201, title: "t1", body: "b1", labels: ["phase:2", "size:S"] },
        { title: "t2", body: "b2", labels: ["phase:2", "size:M"] },
      ],
    });
    await execute(
      { type: "apply_plan", epic: 200 },
      ctx({
        gh,
        planFiles: async () => ["docs/superpowers/plans/2026-09-10-phase-02-plan.issues.json"],
        readPlanFile: async (p) => (p.endsWith("plan.issues.json") ? file : null),
      }),
    );
    expect(calls).toContain("editBody 201 b1");
    expect(calls).toContain("addLabels issue 201 phase:2,size:S,agent-ready");
    expect(calls).toContain("addSubIssue 200 999");
    expect(calls).toContain("addLabels issue 999 phase:2,size:M,agent-ready");
    expect(calls).toContain("setStatus PVTI_201 Ready");
    expect(calls).toContain(`comment issue 200 ${fmt.planApplied("mac-a")}`);
    expect(calls).toContain("removeLabels issue 200 needs-owner");
    expect(calls).toContain("setStatus PVTI_200 In Progress");
  });
  const planWithPrerequisites = JSON.stringify({
    epic: 200,
    tasks: [{ title: "t1", body: "b1\n\nParent epic: #200", labels: ["phase:2", "size:S"] }],
    prerequisites: [
      { title: "Credentials file", body: "Put it in the clone." },
      { title: "Limited-rights test user", body: "Ask the administrators." },
    ],
  });
  const epic200 = () =>
    issue({
      number: 200,
      labels: ["epic", "phase:2", "plan-approved"],
      body: "## Spec\ndocs/superpowers/specs/2026-09-03-phase-02-x-design.md",
    });
  const planCtx = (gh: GitHubApi, file: string) =>
    ctx({
      gh,
      planFiles: async () => ["docs/superpowers/plans/2026-09-10-phase-02-plan.issues.json"],
      readPlanFile: async (p) => (p.endsWith("plan.issues.json") ? file : null),
    });

  it("apply_plan files each prerequisite as a needs-owner issue at Backlog", async () => {
    const { gh, calls } = fakeGh([epic200()]);
    const created: Array<{ title: string; body: string; labels: string[] }> = [];
    let next = 900;
    gh.createIssue = async (input) => {
      created.push(input);
      return next++;
    };
    gh.addToProject = async (n) => `PVTI_${n}`;
    // The fake records createLabel's argument as "[object Object]"; record the name instead.
    gh.createLabel = async (l) => {
      calls.push(`createLabel ${l.name}`);
    };
    await execute({ type: "apply_plan", epic: 200 }, planCtx(gh, planWithPrerequisites));
    expect(created.slice(0, 2)).toEqual([
      {
        title: "Credentials file",
        body: "Put it in the clone.\n\nPrerequisite for: #200",
        labels: ["needs-owner", "prerequisite"],
      },
      {
        title: "Limited-rights test user",
        body: "Ask the administrators.\n\nPrerequisite for: #200",
        labels: ["needs-owner", "prerequisite"],
      },
    ]);
    // The task is still created, after the prerequisites.
    expect(created).toHaveLength(3);
    expect(created[2]?.title).toBe("t1");
    expect(calls).toContain("setStatus PVTI_900 Backlog");
    expect(calls).toContain("setStatus PVTI_901 Backlog");
    // A prerequisite is not a task of the phase: the phase must be able to close without it
    // being walked as one.
    expect(calls).not.toContain("addSubIssue 200 900");
    expect(calls.some((c) => c.startsWith("createLabel") && c.includes("prerequisite"))).toBe(true);
  });

  it("apply_plan files every prerequisite before any task is armed", async () => {
    const { gh } = fakeGh([epic200()]);
    const order: string[] = [];
    let next = 900;
    gh.createIssue = async (input) => {
      order.push(`create ${input.labels.includes("prerequisite") ? "prerequisite" : "task"}`);
      return next++;
    };
    gh.addToProject = async (n) => `PVTI_${n}`;
    const addLabels = gh.addLabels;
    gh.addLabels = async (kind, n, labels) => {
      if (labels.includes("agent-ready")) order.push("arm task");
      return addLabels(kind, n, labels);
    };
    await execute({ type: "apply_plan", epic: 200 }, planCtx(gh, planWithPrerequisites));
    expect(order.filter((o) => o === "create prerequisite")).toHaveLength(2);
    expect(order.lastIndexOf("create prerequisite")).toBeLessThan(order.indexOf("arm task"));
    expect(order.indexOf("arm task")).toBeGreaterThan(-1);
  });

  it("apply_plan does not file a prerequisite a retry already filed", async () => {
    const already = issue({
      number: 850,
      title: "Credentials file",
      body: "Put it in the clone.\n\nPrerequisite for: #200",
      labels: ["needs-owner", "prerequisite"],
      status: "Backlog",
    });
    const { gh } = fakeGh([epic200(), already]);
    const created: string[] = [];
    gh.createIssue = async (input) => {
      created.push(input.title);
      return 999;
    };
    await execute({ type: "apply_plan", epic: 200 }, planCtx(gh, planWithPrerequisites));
    expect(created).toEqual(["Limited-rights test user", "t1"]);
  });
  describe("a prerequisite a retry already filed", () => {
    const filed = (over: Partial<Issue>) =>
      issue({
        number: 850,
        title: "Credentials file",
        body: "Put it in the clone.\n\nPrerequisite for: #200",
        labels: ["needs-owner", "prerequisite"],
        status: "Backlog",
        ...over,
      });
    const run = async (already: Issue) => {
      const { gh, calls } = fakeGh([epic200(), already]);
      gh.addToProject = async (n) => {
        calls.push(`addToProject ${n}`);
        return `PVTI_${n}`;
      };
      await execute({ type: "apply_plan", epic: 200 }, planCtx(gh, planWithPrerequisites));
      return calls;
    };

    it("is added to the board when the first attempt never got it there", async () => {
      const calls = await run(filed({ itemId: null, status: null }));
      expect(calls).toContain("addToProject 850");
      expect(calls).toContain("setStatus PVTI_850 Backlog");
    });
    it("is left alone when it is already on the board", async () => {
      const calls = await run(filed({ itemId: "PVTI_850" }));
      expect(calls).not.toContain("addToProject 850");
      expect(calls.some((c) => c.startsWith("setStatus PVTI_850"))).toBe(false);
    });
    it("is left alone when it is closed", async () => {
      const calls = await run(filed({ itemId: null, status: null, state: "CLOSED" }));
      expect(calls).not.toContain("addToProject 850");
    });
  });

  it("apply_plan fills each task's placeholders with the numbers its issues got", async () => {
    // Two PRs opened between the draft and the apply: the tasks land on #282 and #283, not on
    // whatever the planner would have predicted.
    const { gh: base, calls } = fakeGh([
      issue({
        number: 200,
        labels: ["epic", "phase:2", "plan-approved"],
        body: "## Spec\ndocs/superpowers/specs/2026-09-03-phase-02-x-design.md",
      }),
      issue({ number: 201, labels: ["phase:2"], status: "Backlog" }),
    ]);
    let next = 282;
    const gh: GitHubApi = { ...base, createIssue: async () => next++ };
    const file = JSON.stringify({
      epic: 200,
      tasks: [
        { title: "t1", body: "## Depends on\nNone", labels: ["phase:2"] },
        { title: "t2", body: "e2e/{{issue}}-a.spec.ts\n## Depends on\n#{{task:1}}", labels: [] },
        { number: 201, title: "t3", body: "## Depends on\n#{{task:2}}, #{{task:1}}", labels: [] },
      ],
    });
    await execute(
      { type: "apply_plan", epic: 200 },
      ctx({
        gh,
        planFiles: async () => ["docs/superpowers/plans/2026-09-10-phase-02-plan.issues.json"],
        readPlanFile: async () => file,
      }),
    );
    expect(calls).toContain("editBody 283 e2e/283-a.spec.ts\n## Depends on\n#282");
    expect(calls).toContain("editBody 201 ## Depends on\n#283, #282");
    // A created task with nothing to fill is not edited a second time.
    expect(calls.filter((c) => c.startsWith("editBody 282"))).toEqual([]);
    // A task is armed only once its own body is filled.
    for (const n of [283, 201]) {
      const edit = calls.findIndex((c) => c.startsWith(`editBody ${n} `));
      const arm = calls.findIndex((c) => c.startsWith(`addLabels issue ${n} `));
      expect(edit).toBeGreaterThanOrEqual(0);
      expect(edit).toBeLessThan(arm);
    }
  });
  it("apply_plan refuses a plan whose {{task:K}} names no task, before writing anything", async () => {
    const { gh, calls } = fakeGh([
      issue({
        number: 200,
        labels: ["epic", "phase:2", "plan-approved"],
        body: "## Spec\ndocs/superpowers/specs/2026-09-03-phase-02-x-design.md",
      }),
    ]);
    const file = JSON.stringify({
      epic: 200,
      tasks: [{ title: "t1", body: "## Depends on\n#{{task:2}}", labels: ["phase:2"] }],
    });
    await expect(
      execute(
        { type: "apply_plan", epic: 200 },
        ctx({
          gh,
          planFiles: async () => ["docs/superpowers/plans/2026-09-10-phase-02-plan.issues.json"],
          readPlanFile: async () => file,
        }),
      ),
    ).rejects.toThrow(
      'docs/superpowers/plans/2026-09-10-phase-02-plan.issues.json: task 1 ("t1") names {{task:2}}; the plan has 1 tasks',
    );
    expect(calls).toEqual([]);
  });
  it("apply_plan reads the board once, not once per task", async () => {
    const { gh } = fakeGh([
      issue({
        number: 200,
        labels: ["epic", "phase:2", "plan-approved"],
        body: "## Spec\ndocs/superpowers/specs/2026-09-03-phase-02-x-design.md",
      }),
      issue({ number: 201, labels: ["phase:2"] }),
      issue({ number: 202, labels: ["phase:2"] }),
      issue({ number: 203, labels: ["phase:2"] }),
    ]);
    let listCalls = 0;
    const counting = {
      ...gh,
      listIssues: async (...a: Parameters<typeof gh.listIssues>) => {
        listCalls += 1;
        return gh.listIssues(...a);
      },
    };
    const file = JSON.stringify({
      epic: 200,
      tasks: [201, 202, 203].map((n) => ({
        number: n,
        title: `t${n}`,
        body: `b${n}`,
        labels: ["phase:2"],
      })),
    });
    await execute(
      { type: "apply_plan", epic: 200 },
      ctx({
        gh: counting,
        planFiles: async () => ["docs/superpowers/plans/2026-09-10-phase-02-plan.issues.json"],
        readPlanFile: async () => file,
      }),
    );
    expect(listCalls).toBe(1);
  });
  it("dry-run writes nothing and does not spawn", async () => {
    const { gh, calls } = fakeGh([issue({ number: 1 })]);
    let spawned = false;
    await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({
        gh,
        dryRun: true,
        spawn: async () => {
          spawned = true;
          return { code: 0, stdout: "", stderr: "", timedOut: false, interrupted: false };
        },
      }),
    );
    expect(spawned).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe("ensureLogin", () => {
  it("leaves login empty on failure, sets it on a later success, and never re-fetches once set", async () => {
    let calls = 0;
    const gh: GitHubApi = {
      ...fakeGh([]).gh,
      viewerLogin: async () => {
        calls++;
        if (calls === 1) throw new Error("not authenticated");
        return "matthewtsmith";
      },
    };
    const c = ctx({ gh, login: "" });

    await ensureLogin(c);
    expect(c.login).toBe("");
    expect(calls).toBe(1);

    await ensureLogin(c);
    expect(c.login).toBe("matthewtsmith");
    expect(calls).toBe(2);

    await ensureLogin(c);
    expect(c.login).toBe("matthewtsmith");
    expect(calls).toBe(2);
  });
});

describe("runForever backoff", () => {
  // Drives runForever with an injected sleep that records each delay and aborts the
  // otherwise-infinite loop once the iteration outcomes under test are exhausted.
  async function delaysFor(outcomes: ("ok" | "fail")[]): Promise<number[]> {
    const seconds: number[] = [];
    let n = 0;
    const stop = new Error("stop");
    await expect(
      runForever(ctx({}), {
        iterate: async () => {
          if (outcomes[n++] === "fail") throw new Error("gh: API rate limit exceeded");
          return { didWork: false, action: null };
        },
        sleep: async (ms) => {
          seconds.push(ms / 1000);
          if (n >= outcomes.length) throw stop;
        },
      }),
    ).rejects.toThrow("stop");
    return seconds;
  }

  it("sleeps one poll interval between successful iterations", async () => {
    expect(await delaysFor(["ok", "ok"])).toEqual([300, 300]);
  });

  it("doubles the delay while iterations keep failing", async () => {
    expect(await delaysFor(["fail", "fail", "fail"])).toEqual([600, 900, 900]);
  });

  it("caps the backoff so a rate-limited foreman still retries within the hour", async () => {
    const d = await delaysFor(["fail", "fail", "fail", "fail", "fail", "fail"]);
    expect(d.slice(-3)).toEqual([MAX_BACKOFF_SECONDS, MAX_BACKOFF_SECONDS, MAX_BACKOFF_SECONDS]);
    // A GitHub lockout clears within the hour, so the cap must leave several attempts inside one.
    expect(MAX_BACKOFF_SECONDS).toBeLessThanOrEqual(3600 / 4);
  });

  it("returns to the poll interval after a success", async () => {
    expect(await delaysFor(["fail", "fail", "ok"])).toEqual([600, 900, 300]);
  });
});

describe("idle backoff", () => {
  // Drives runForever with a scripted sequence of outcomes, recording the sleep before each.
  async function delaysFor(outcomes: Array<TickOutcome | "fail">): Promise<number[]> {
    const seconds: number[] = [];
    let n = 0;
    const stop = new Error("stop");
    await expect(
      runForever(ctx({}), {
        iterate: async () => {
          const o = outcomes[n++];
          if (o === "fail") throw new Error("gh: boom");
          return o as TickOutcome;
        },
        sleep: async (ms) => {
          seconds.push(ms / 1000);
          if (n >= outcomes.length) throw stop;
        },
      }),
    ).rejects.toThrow("stop");
    return seconds;
  }
  const quiet = (fingerprint: string): TickOutcome => ({
    didWork: false,
    action: null,
    fingerprint,
  });

  it("doubles the wait while nothing on GitHub has moved", async () => {
    expect(await delaysFor([quiet("a"), quiet("a"), quiet("a"), quiet("a")])).toEqual(
      [300, 600, 1200, 2400].map((s) => Math.min(s, MAX_IDLE_SECONDS)),
    );
  });

  it("caps the wait so work that arrives is still picked up the same half hour", async () => {
    const d = await delaysFor(Array.from({ length: 8 }, () => quiet("a")));
    expect(d.at(-1)).toBe(MAX_IDLE_SECONDS);
    expect(MAX_IDLE_SECONDS).toBeLessThanOrEqual(1800);
  });

  it("returns to the poll interval as soon as GitHub changes", async () => {
    expect(await delaysFor([quiet("a"), quiet("a"), quiet("b"), quiet("b")])).toEqual([
      300, 600, 300, 600,
    ]);
  });

  it("ticks again at once after work, and restarts the streak rather than resuming it", async () => {
    const worked: TickOutcome = { didWork: true, action: "merge", fingerprint: "b" };
    // The fourth delay is 600 (streak restarted at one), not the 1200 it had reached before.
    expect(await delaysFor([quiet("a"), quiet("a"), worked, quiet("b")])).toEqual([
      300, 600, 0, 600,
    ]);
  });

  it("leaves the failure backoff in charge, and restarts the streak after it", async () => {
    expect(await delaysFor([quiet("a"), quiet("a"), "fail", quiet("a")])).toEqual([
      300, 600, 600, 600,
    ]);
  });

  it("keeps polling at the plain interval while parked, so un-parking is noticed", async () => {
    // preflight failure returns before a snapshot exists, so there is no fingerprint to compare.
    const parked: TickOutcome = { didWork: false, action: null };
    expect(await delaysFor([parked, parked, parked])).toEqual([300, 300, 300]);
  });

  it("idleSeconds doubles from the poll interval and stops at the cap", () => {
    expect(idleSeconds(300, 0)).toBe(300);
    expect(idleSeconds(300, 1)).toBe(600);
    expect(idleSeconds(300, 3)).toBe(1800);
    expect(idleSeconds(300, 99)).toBe(MAX_IDLE_SECONDS);
  });
});

describe("snapshotFingerprint", () => {
  it("is stable when nothing changed", () => {
    const s = snapshot({ issues: [issue({ number: 1 })], prs: [pr({ number: 9, issue: 1 })] });
    expect(snapshotFingerprint(s)).toBe(snapshotFingerprint(snapshot({ ...s })));
  });
  it("moves when an issue is touched", () => {
    const a = snapshot({ issues: [issue({ number: 1 })] });
    const b = snapshot({ issues: [issue({ number: 1, updatedAt: "2026-09-09T00:00:00Z" })] });
    expect(snapshotFingerprint(a)).not.toBe(snapshotFingerprint(b));
  });
  it("moves when only the board Status changed, which does not touch updatedAt", () => {
    const a = snapshot({ issues: [issue({ number: 1, status: "Backlog" })] });
    const b = snapshot({ issues: [issue({ number: 1, status: "Ready" })] });
    expect(snapshotFingerprint(a)).not.toBe(snapshotFingerprint(b));
  });
  it("moves when a PR's checks go green", () => {
    const a = snapshot({ prs: [pr({ number: 9, issue: 1, checks: "pending" })] });
    const b = snapshot({ prs: [pr({ number: 9, issue: 1, checks: "success" })] });
    expect(snapshotFingerprint(a)).not.toBe(snapshotFingerprint(b));
  });
  it("moves when a reviewer's label lands", () => {
    const a = snapshot({ prs: [pr({ number: 9, issue: 1, labels: [] })] });
    const b = snapshot({ prs: [pr({ number: 9, issue: 1, labels: ["reviewer:approved"] })] });
    expect(snapshotFingerprint(a)).not.toBe(snapshotFingerprint(b));
  });
  it("ignores the clock, so a tick is not made noisy by its own timestamp", () => {
    const a = snapshot({ issues: [issue({ number: 1 })], now: "2026-09-08T00:00:00Z" });
    const b = snapshot({ issues: [issue({ number: 1 })], now: "2026-09-08T09:00:00Z" });
    expect(snapshotFingerprint(a)).toBe(snapshotFingerprint(b));
  });
});

describe("model", () => {
  // Captures the argv the dispatcher hands `claude`, then answers like a healthy session.
  function capturingSpawn(seen: string[][]): Spawner {
    const ok = okSpawn({ outcome: "pr_opened", pr: 5, notes: "" });
    return async (...a) => {
      seen.push(a[1]);
      return ok(...a);
    };
  }
  async function dispatchWith(model: string | null): Promise<string> {
    const seen: string[][] = [];
    const st = memState();
    st.store.patch({ model });
    const { gh } = fakeGh([issue({ number: 1, status: "In Progress" })]);
    await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({
        gh,
        state: st.store,
        stateDir: mkdtempSync(join(tmpdir(), "tt-loop-model-")),
        spawn: capturingSpawn(seen),
      }),
    );
    return (seen[0] ?? []).join(" ");
  }

  it("dispatches with the config model when no override is set", async () => {
    expect(await dispatchWith(null)).toContain("--model opus");
  });

  it("dispatches with the live override the owner set, without a daemon restart", async () => {
    const argv = await dispatchWith("sonnet");
    expect(argv).toContain("--model sonnet");
    expect(argv).not.toContain("--model opus");
  });
});

describe("effort", () => {
  async function dispatchWith(labels: string[]): Promise<string> {
    const seen: string[][] = [];
    const ok = okSpawn({ outcome: "pr_opened", pr: 5, notes: "" });
    const st = memState();
    const { gh } = fakeGh([issue({ number: 1, status: "In Progress", labels })]);
    await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({
        gh,
        state: st.store,
        stateDir: mkdtempSync(join(tmpdir(), "tt-loop-effort-")),
        spawn: async (...a) => {
          seen.push(a[1]);
          return ok(...a);
        },
      }),
    );
    return (seen[0] ?? []).join(" ");
  }

  it("runs at high effort when the issue has no effort label", async () => {
    expect(await dispatchWith([])).toContain("--effort high");
  });

  it("runs at the issue's effort:<level> label instead", async () => {
    const argv = await dispatchWith(["phase:1", "effort:max"]);
    expect(argv).toContain("--effort max");
    expect(argv).not.toContain("--effort high");
  });
});

describe("daily cap override", () => {
  // preflight only needs exec to succeed; this stdout keeps `claude auth status` happy.
  const okExec: Exec = async () => ({
    code: 0,
    stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\nToken scopes: \'project\', \'repo\'\n',
    stderr: "",
  });
  // A sessions.log already at the configured cap of 20 for the day the tick runs on.
  function stateDirAtCap(): string {
    const dir = mkdtempSync(join(tmpdir(), "tt-loop-cap-"));
    const t = new Date().toISOString();
    writeFileSync(
      join(dir, "sessions.log"),
      Array.from(
        { length: 20 },
        (_, i) =>
          `${JSON.stringify({ t, host: "mac-a", role: "builder", issue: i, sessionId: `s-${i}`, attempt: 1, costUsd: 1, outcome: "pr_opened" })}\n`,
      ).join(""),
    );
    return dir;
  }
  async function preflightReason(override: number | null): Promise<string | null> {
    const st = memState();
    st.store.patch({ maxSessionsPerDay: override });
    const { gh } = fakeGh([]);
    await runOnce(ctx({ gh, exec: okExec, stateDir: stateDirAtCap(), state: st.store }));
    const p = st.get().lastPreflight as { ok: boolean; reason: string | null } | undefined;
    return p?.ok ? null : (p?.reason ?? "no preflight recorded");
  }

  it("parks at the configured cap when no override is set", async () => {
    expect(await preflightReason(null)).toBe("daily session cap reached (20/20)");
  });

  it("un-parks on the next tick when the owner raises the cap, with no restart", async () => {
    expect(await preflightReason(50)).toBeNull();
  });
});

describe("runForever after a session", () => {
  // Same driver as the backoff suite, but each iteration also reports whether it dispatched.
  async function delaysFor(outcomes: ("dispatched" | "quiet" | "fail")[]): Promise<number[]> {
    const seconds: number[] = [];
    let n = 0;
    const stop = new Error("stop");
    await expect(
      runForever(ctx({}), {
        iterate: async () => {
          const o = outcomes[n++];
          if (o === "fail") throw new Error("gh: API rate limit exceeded");
          return o === "dispatched"
            ? { didWork: true, action: "claim" }
            : { didWork: false, action: null };
        },
        sleep: async (ms) => {
          seconds.push(ms / 1000);
          if (n >= outcomes.length) throw stop;
        },
      }),
    ).rejects.toThrow("stop");
    return seconds;
  }

  it("ticks again immediately after an iteration that started a session", async () => {
    expect(await delaysFor(["dispatched", "quiet"])).toEqual([0, 300]);
  });

  it("still sleeps the poll interval when nothing was eligible", async () => {
    expect(await delaysFor(["quiet", "quiet"])).toEqual([300, 300]);
  });

  it("keeps the failure backoff when an iteration after a dispatch throws", async () => {
    expect(await delaysFor(["dispatched", "fail"])).toEqual([0, 600]);
  });

  it("records the shortened wait in nextTickAt", async () => {
    const st = memState();
    const ac = new AbortController();
    await runForever(ctx({ signal: ac.signal, state: st.store }), {
      iterate: async () => {
        ac.abort();
        return { didWork: true, action: "claim" };
      },
      sleep: async () => {
        throw new Error("should not sleep");
      },
    });
    expect(Date.parse(st.get().nextTickAt as string)).toBe(
      Date.parse(st.get().lastTickAt as string),
    );
  });
});

describe("operator interrupt", () => {
  const interruptedSpawn: Spawner = async () => ({
    code: 143,
    stdout: "",
    stderr: "",
    timedOut: false,
    interrupted: true,
  });
  it("stop: posts the interrupted comment, no blocked label, no retry, clears current", async () => {
    const i = issue({ number: 1, status: "In Progress" });
    const { gh, calls } = fakeGh([i]);
    const ac = new AbortController();
    ac.abort();
    const st = memState();
    let spawns = 0;
    await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({
        gh,
        signal: ac.signal,
        stopMode: () => "stop",
        state: st.store,
        stateDir: mkdtempSync(join(tmpdir(), "tt-loop-")),
        spawn: async (...a) => {
          spawns++;
          return interruptedSpawn(...a);
        },
      }),
    );
    expect(spawns).toBe(1);
    expect(calls.some((c) => c.includes("interrupted on mac-a"))).toBe(true);
    expect(calls.some((c) => c.includes("blocked"))).toBe(false);
    expect(calls.some((c) => c.startsWith("unassign"))).toBe(false);
    expect(st.get().current).toBeNull();
    expect(st.get().unfinished).toBeNull();
  });
  it("abort: releases, unassigns, resets Ready; sessions.log records aborted", async () => {
    const i = issue({ number: 1, title: "feat: a grid", status: "In Progress" });
    const { gh, calls } = fakeGh([i]);
    const ac = new AbortController();
    ac.abort();
    const dir = mkdtempSync(join(tmpdir(), "tt-loop-"));
    await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({
        gh,
        signal: ac.signal,
        stopMode: () => "abort",
        stateDir: dir,
        spawn: interruptedSpawn,
      }),
    );
    expect(calls).toContain(`comment issue 1 ${fmt.aborted("mac-a")}`);
    expect(calls).toContain("unassign 1 matthewtsmith");
    expect(calls).toContain("setStatus PVTI_1 Ready");
    const line = readFileSync(join(dir, "sessions.log"), "utf8").trim();
    expect(JSON.parse(line)).toMatchObject({
      title: "feat: a grid",
      outcome: "aborted",
      // Recorded on an interrupt too, so an aborted session's spend is still comparable.
      model: "opus",
      turns: 0,
      subtype: "interrupted",
    });
  });
  it("sessions.log records the model, turns, duration, denials and subtype", async () => {
    const i = issue({ number: 1, title: "feat: a grid" });
    const { gh } = fakeGh([i]);
    const dir = mkdtempSync(join(tmpdir(), "tt-loop-"));
    await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({
        gh,
        stateDir: dir,
        spawn: async (...a) => {
          const r = await okSpawn({ outcome: "pr_opened", pr: 5, notes: "" })(...a);
          return {
            ...r,
            stdout: r.stdout.replace('"duration_ms":100', '"duration_ms":222000'),
          };
        },
      }),
    );
    // No stream events reach the fake spawner, so `model` falls back to the dispatched name.
    expect(JSON.parse(readFileSync(join(dir, "sessions.log"), "utf8").trim())).toMatchObject({
      title: "feat: a grid",
      model: "opus",
      turns: 2,
      durationMinutes: 3.7,
      denials: 0,
      subtype: "success",
    });
  });
  it("records unfinished when the ledger write fails", async () => {
    const i = issue({ number: 1, status: "In Progress" });
    const { gh } = fakeGh([i]);
    // Only the ledger-interrupt write (the 3rd comment: claimed, session-started, then the
    // interrupt bookkeeping) fails — the earlier claim comments must still go through.
    let commentCalls = 0;
    gh.comment = async () => {
      commentCalls++;
      if (commentCalls > 2) throw new Error("gh: 502");
    };
    const ac = new AbortController();
    ac.abort();
    const st = memState();
    await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({
        gh,
        signal: ac.signal,
        stopMode: () => "stop",
        state: st.store,
        stateDir: mkdtempSync(join(tmpdir(), "tt-loop-")),
        spawn: interruptedSpawn,
      }),
    );
    expect(st.get().current).toBeNull();
    expect((st.get().unfinished as { mode: string; issue: number }).mode).toBe("stop");
    expect((st.get().unfinished as { mode: string; issue: number }).issue).toBe(1);
  });
  it("runRole records current with the child pid while the session runs", async () => {
    const { gh } = fakeGh([issue({ number: 1 })]);
    const st = memState();
    let seenCurrent: unknown = null;
    await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({
        gh,
        state: st.store,
        stateDir: mkdtempSync(join(tmpdir(), "tt-loop-")),
        spawn: async (_c, _a, opts) => {
          opts.onSpawn?.(4242);
          seenCurrent = st.get().current;
          return okSpawn({ outcome: "pr_opened", pr: 5, notes: "" })(_c, _a, opts);
        },
      }),
    );
    expect(seenCurrent).toMatchObject({ issue: 1, role: "builder", childPid: 4242, attempt: 1 });
    expect(st.get().current).toBeNull();
  });
});

describe("runForever stop", () => {
  it("exits without sleeping once the signal is aborted", async () => {
    const ac = new AbortController();
    let iterations = 0;
    const st = memState();
    await runForever(ctx({ signal: ac.signal, state: st.store }), {
      iterate: async () => {
        iterations++;
        ac.abort();
        return { didWork: false, action: null };
      },
      sleep: async () => {
        throw new Error("should not sleep");
      },
    });
    expect(iterations).toBe(1);
    expect(st.get().lastTickAt).toBeTruthy();
    expect(st.get().consecutiveFailures).toBe(0);
  });
  it("runs iterations through the lock when one is given", async () => {
    const ac = new AbortController();
    let locked = 0;
    await runForever(ctx({ signal: ac.signal }), {
      iterate: async () => {
        ac.abort();
        return { didWork: false, action: null };
      },
      sleep: async () => {},
      lock: async (fn) => {
        locked++;
        return fn();
      },
    });
    expect(locked).toBe(1);
  });
});

describe("buildSnapshot", () => {
  it("buildSnapshot keeps open draft PRs as draftPRs, out of prs", async () => {
    const { gh } = fakeGh([]);
    gh.listOpenPRs = async () => [
      pr({ number: 10, issue: 1 }),
      pr({ number: 12, issue: 2, isDraft: true }),
    ];
    const s = await buildSnapshot(ctx({ gh }));
    expect(s.prs.map((p) => p.number)).toEqual([10]);
    expect(s.draftPRs?.map((p) => p.number)).toEqual([12]);
  });
  it("keeps only the PRs aimed at the target branch, and records the target", async () => {
    const { gh } = fakeGh([]);
    gh.listOpenPRs = async () => [
      pr({ number: 10, issue: 1, baseRefName: "v2" }),
      pr({ number: 11, issue: 1, baseRefName: "main" }),
      pr({ number: 12, issue: 1, baseRefName: "v2", isDraft: true }),
    ];
    const s = await buildSnapshot(ctx({ gh, targetBranch: "v2" }));
    expect(s.prs.map((p) => p.number)).toEqual([10]);
    expect(s.targetBranch).toBe("v2");
    const onMain = await buildSnapshot(ctx({ gh }));
    expect(onMain.prs.map((p) => p.number)).toEqual([11]);
    expect(onMain.targetBranch).toBe("main");
  });
  /**
   * A human "merge main into v2" PR has base v2 and head main. Paired with a task, a fix or
   * rebase round would build its worktree on main and push to it, and a merge would delete it.
   */
  it("drops a PR whose head is the target, main or master, and keeps a task branch", async () => {
    const { gh } = fakeGh([]);
    gh.listOpenPRs = async () => [
      pr({ number: 20, issue: 1, baseRefName: "v2", headRefName: "main" }),
      pr({ number: 21, issue: 1, baseRefName: "v2", headRefName: "v2" }),
      pr({ number: 22, issue: 1, baseRefName: "v2", headRefName: "master" }),
      pr({ number: 23, issue: 1, baseRefName: "v2", headRefName: "feat/1-thing" }),
      pr({ number: 24, issue: 1, baseRefName: "v2", headRefName: "human/sync-docs" }),
    ];
    const s = await buildSnapshot(ctx({ gh, targetBranch: "v2" }));
    expect(s.prs.map((p) => p.number)).toEqual([23, 24]);
  });
  it("keeps the dropped non-draft PRs as off-target, for the rules that say why", async () => {
    const { gh } = fakeGh([]);
    gh.listOpenPRs = async () => [
      pr({ number: 30, issue: 1, baseRefName: "v2" }),
      pr({ number: 31, issue: 2, baseRefName: "main" }),
      pr({ number: 32, issue: 3, baseRefName: "v2", headRefName: "main" }),
      pr({ number: 33, issue: 4, baseRefName: "main", isDraft: true }),
    ];
    const s = await buildSnapshot(ctx({ gh, targetBranch: "v2" }));
    expect(s.prs.map((p) => p.number)).toEqual([30]);
    expect(s.offTargetPRs?.map((p) => p.number)).toEqual([31, 32]);
  });
});

describe("runOnce with a target branch origin does not have", () => {
  it("parks with the branch named, before reading the board", async () => {
    const { gh, calls } = fakeGh([]);
    let listed = 0;
    gh.listIssues = async () => {
      listed++;
      return [];
    };
    const exec: Exec = async (cmd, args) =>
      cmd === "git" && args.includes("ls-remote")
        ? { code: 2, stdout: "", stderr: "" }
        : {
            code: 0,
            stdout:
              '{"loggedIn":true,"authMethod":"claude.ai"}\nToken scopes: \'project\', \'repo\'\n',
            stderr: "",
          };
    const n = recordNotify();
    const stateDir = mkdtempSync(join(tmpdir(), "tt-loop-target-"));
    const r = await runOnce(
      ctx({
        gh,
        exec,
        stateDir,
        notify: n.port,
        repo: { ...defaultRepoConfig(), targetBranch: "v2" },
        targetBranch: "v2",
      }),
    );
    expect(r).toEqual({ didWork: false, action: null });
    expect(n.parked).toEqual(["target branch v2 not found on origin"]);
    expect(listed).toBe(0);
    expect(calls).toEqual([]);
  });
});

describe("runOnce before the default branch is known", () => {
  const okExec: Exec = async () => ({
    code: 0,
    stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\nToken scopes: \'project\', \'repo\'\n',
    stderr: "",
  });
  it("parks, without reading the board, while the lookup keeps failing", async () => {
    const { gh } = fakeGh([]);
    let listed = 0;
    gh.listIssues = async () => {
      listed++;
      return [];
    };
    gh.defaultBranch = async () => {
      throw new Error("gh: rate limited");
    };
    const n = recordNotify();
    const c = ctx({
      gh,
      exec: okExec,
      notify: n.port,
      targetBranch: "",
      stateDir: mkdtempSync(join(tmpdir(), "tt-loop-unresolved-")),
    });
    expect(await runOnce(c)).toEqual({ didWork: false, action: null });
    expect(n.parked).toEqual(["could not resolve the default branch"]);
    expect(listed).toBe(0);
    expect(c.targetBranch).toBe("");
  });
  it("resolves it on the first tick the lookup succeeds, and then never asks again", async () => {
    const { gh } = fakeGh([]);
    let asked = 0;
    gh.defaultBranch = async () => {
      asked++;
      return "trunk";
    };
    gh.listOpenPRs = async () => [pr({ number: 30, issue: 1, baseRefName: "trunk" })];
    const n = recordNotify();
    const c = ctx({
      gh,
      exec: okExec,
      notify: n.port,
      targetBranch: "",
      stateDir: mkdtempSync(join(tmpdir(), "tt-loop-resolved-")),
    });
    await runOnce(c);
    expect(c.targetBranch).toBe("trunk");
    expect(n.parked).toEqual([null]);
    expect((await buildSnapshot(c)).prs.map((p) => p.number)).toEqual([30]);
    expect(asked).toBe(1);
  });
  it("a configured targetBranch is never looked up", async () => {
    const { gh } = fakeGh([]);
    let asked = 0;
    gh.defaultBranch = async () => {
      asked++;
      return "main";
    };
    const c = ctx({ gh, targetBranch: "v2", repo: { ...defaultRepoConfig(), targetBranch: "v2" } });
    await buildSnapshot(c);
    expect(asked).toBe(0);
  });
});

describe("runOnce abort mid-plan", () => {
  it("stops between actions once the signal aborts, so a second mergeable PR is never merged", async () => {
    const i1 = issue({ number: 1, status: "In Review" });
    const i2 = issue({ number: 2, status: "In Review" });
    const p1 = pr({ number: 10, issue: 1, labels: ["reviewer:approved", "validator:passed"] });
    const p2 = pr({ number: 11, issue: 2, labels: ["reviewer:approved", "validator:passed"] });
    const ac = new AbortController();
    const merged: number[] = [];
    const { gh: baseGh } = fakeGh([]);
    const gh: GitHubApi = {
      ...baseGh,
      listIssues: async () => [i1, i2],
      getIssue: async (n) => (n === 1 ? i1 : i2),
      listOpenPRs: async () => [p1, p2],
      mergePR: async (prNumber) => {
        merged.push(prNumber);
        // Abort lands while this first merge is still in flight.
        ac.abort();
      },
    };
    // preflight only needs exec to succeed; the exact stdout keeps `claude auth status` happy.
    const exec: Exec = async () => ({
      code: 0,
      stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\nToken scopes: \'project\', \'repo\'\n',
      stderr: "",
    });
    const stateDir = mkdtempSync(join(tmpdir(), "tt-loop-abort-"));
    await runOnce(ctx({ gh, exec, signal: ac.signal, stateDir }));
    expect(merged).toEqual([10]);
  });
});

describe("live activity", () => {
  const toolLine = (id: string, file: string) =>
    JSON.stringify({
      type: "assistant",
      message: {
        id,
        content: [{ type: "tool_use", id: `t_${id}`, name: "Read", input: { file_path: file } }],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
      parent_tool_use_id: null,
      timestamp: "2026-09-04T13:27:20.000Z",
    });
  const result = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 2,
    total_cost_usd: 0.5,
    duration_ms: 100,
    session_id: "s",
    result: "x",
    structured_output: { outcome: "pr_opened", pr: 5, notes: "" },
  });
  const streamingSpawn: Spawner = async (_c, _a, opts) => {
    for (let i = 0; i < 10; i++) opts.onStdoutLine?.(toolLine(`m${i}`, `/work/1/f${i}.ts`));
    opts.onStdoutLine?.(result);
    return { code: 0, stdout: result, stderr: "", timedOut: false, interrupted: false };
  };

  it("runRole makes the running task's epic the active phase when the session starts", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "tt-loop-"));
    const { gh } = fakeGh([issue({ number: 1, status: "Ready" })]);
    const m = memState();
    m.store.patch({
      activePhase: { epic: 20, issue: 21, at: "2026-09-03T10:00:00Z" },
      board: {
        issues: [{ issue: 1, group: "epic:10" }],
        groups: [
          { key: "epic:10", kind: "epic", epic: 10 },
          { key: "epic:20", kind: "epic", epic: 20 },
        ],
      },
    });
    await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({ gh, spawn: streamingSpawn, stateDir, state: m.store }),
    );
    expect(m.get().activePhase).toMatchObject({ epic: 10, issue: 1 });
  });

  it("runRole writes activity into current (throttled) and appends the feed", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "tt-loop-"));
    const issues = [issue({ number: 1, status: "Ready" })];
    const { gh } = fakeGh(issues);
    const m = memState();
    const activityPatches: number[] = [];
    const store = {
      get: m.store.get,
      patch: (p: Record<string, unknown>) => {
        const cur = p.current as { activity?: { turns: number } } | null | undefined;
        if (cur?.activity) activityPatches.push(cur.activity.turns);
        return m.store.patch(p);
      },
    };
    await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({ gh, spawn: streamingSpawn, stateDir, state: store as never }),
    );
    expect(activityPatches.length).toBeLessThanOrEqual(2); // end-of-session flush, not one per line
    expect(activityPatches.at(-1)).toBe(10);
    const dir = join(stateDir, "activity");
    expect(existsSync(dir)).toBe(true);
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    const lines = readFileSync(join(dir, files[0] as string), "utf8")
      .trim()
      .split("\n");
    expect(lines).toHaveLength(11); // 10 tool + 1 result
    expect(JSON.parse(lines[10] as string)).toMatchObject({ kind: "result", outcome: "pr_opened" });
    expect(ACTIVITY_FLUSH_MS).toBe(2000);
  });

  it("runOnce stores a board next to lastPlan", async () => {
    const issues = [issue({ number: 1, status: "In Review" })];
    const { gh } = fakeGh(issues);
    gh.listOpenPRs = async () => [pr({ number: 11, issue: 1, checks: "pending" })];
    const m = memState();
    // preflight only needs exec to succeed; this stdout keeps `claude auth status` happy.
    const exec: Exec = async () => ({
      code: 0,
      stderr: "",
      stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\nToken scopes: \'project\', \'repo\'\n',
    });
    await runOnce(
      ctx({ gh, exec, state: m.store, stateDir: mkdtempSync(join(tmpdir(), "tt-loop-")) }),
    );
    const board = m.get().board as { waiting: Array<{ kind: string }>; pipeline: unknown[] };
    expect(board.waiting.map((w) => w.kind)).toEqual(["ci"]);
    expect(board.pipeline).toHaveLength(1);
  });

  it("runOnce clears a remembered active phase whose epic is no longer open", async () => {
    const { gh } = fakeGh([issue({ number: 1, status: "In Review" })]);
    gh.listOpenPRs = async () => [pr({ number: 11, issue: 1, checks: "pending" })];
    const m = memState();
    m.store.patch({ activePhase: { epic: 99, issue: 98, at: "2026-09-03T10:00:00Z" } });
    const exec: Exec = async () => ({
      code: 0,
      stderr: "",
      stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\nToken scopes: \'project\', \'repo\'\n',
    });
    await runOnce(
      ctx({ gh, exec, state: m.store, stateDir: mkdtempSync(join(tmpdir(), "tt-loop-")) }),
    );
    expect(m.get().activePhase).toBeNull();
  });

  const ghAuthOk: Exec = async () => ({
    code: 0,
    stderr: "",
    stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\nToken scopes: \'project\', \'repo\'\n',
  });
  const logSession = (dir: string, n: number) =>
    writeFileSync(
      join(dir, "sessions.log"),
      `${JSON.stringify({ t: "2026-09-03T11:00:00Z", host: "mac-a", role: "builder", issue: n, sessionId: "s", attempt: 1, costUsd: 1, outcome: "pr_opened" })}\n`,
    );

  it("runOnce looks up a done task's merged PR once and remembers it", async () => {
    const { gh, calls } = fakeGh([issue({ number: 1, status: "Ready" })]);
    gh.listMergedPRs = async () => {
      calls.push("listMergedPRs");
      return [{ number: 44, body: "Closes #2", headRefName: "feat/2-x" }];
    };
    const m = memState();
    const dir = mkdtempSync(join(tmpdir(), "tt-loop-"));
    logSession(dir, 2);
    await runOnce(ctx({ gh, exec: ghAuthOk, state: m.store, stateDir: dir }));
    expect(m.get().prLookup).toEqual({ "2": 44 });
    expect((m.get().board as Board).issuePrs["2"]).toEqual({ pr: 44, draft: false, open: false });
    await runOnce(ctx({ gh, exec: ghAuthOk, state: m.store, stateDir: dir }));
    expect(calls.filter((c) => c === "listMergedPRs")).toHaveLength(1);
    expect((m.get().board as Board).issuePrs["2"]?.pr).toBe(44);
  });

  it("runOnce waits an hour before retrying a failed merged-PR read", async () => {
    const { gh, calls } = fakeGh([issue({ number: 1, status: "Ready" })]);
    gh.listMergedPRs = async () => {
      calls.push("listMergedPRs");
      throw new Error("rate limited");
    };
    const m = memState();
    const dir = mkdtempSync(join(tmpdir(), "tt-loop-"));
    logSession(dir, 2);
    let clock = Date.parse("2026-09-03T12:00:00Z");
    const now = () => new Date(clock).toISOString();
    await runOnce(ctx({ gh, exec: ghAuthOk, state: m.store, stateDir: dir, now }));
    clock += 30 * 60_000;
    await runOnce(ctx({ gh, exec: ghAuthOk, state: m.store, stateDir: dir, now }));
    expect(calls.filter((c) => c === "listMergedPRs")).toHaveLength(1);
    clock += 31 * 60_000;
    await runOnce(ctx({ gh, exec: ghAuthOk, state: m.store, stateDir: dir, now }));
    expect(calls.filter((c) => c === "listMergedPRs")).toHaveLength(2);
  });

  it("runOnce makes no merged-PR read when every shown issue's PR is known", async () => {
    const { gh, calls } = fakeGh([issue({ number: 1, status: "Ready" })]);
    const m = memState();
    const dir = mkdtempSync(join(tmpdir(), "tt-loop-"));
    logSession(dir, 1);
    await runOnce(ctx({ gh, exec: ghAuthOk, state: m.store, stateDir: dir }));
    expect(calls).not.toContain("listMergedPRs");
  });

  it("runOnce keeps going when the merged-PR read fails", async () => {
    const { gh } = fakeGh([issue({ number: 1, status: "Ready" })]);
    gh.listMergedPRs = async () => {
      throw new Error("rate limited");
    };
    const m = memState();
    const dir = mkdtempSync(join(tmpdir(), "tt-loop-"));
    logSession(dir, 2);
    await runOnce(ctx({ gh, exec: ghAuthOk, state: m.store, stateDir: dir }));
    expect(m.get().board).not.toBeNull();
    expect(m.get().prLookup).toEqual({});
  });

  it("runOnce stores phase progress computed from the snapshot and the local logs", async () => {
    const issues = [
      issue({ number: 10, title: "Phase 1", labels: ["epic", "phase:1", "plan-approved"] }),
      issue({ number: 1, status: "In Review", body: "## Goal\n\nParent epic: #10" }),
    ];
    const { gh } = fakeGh(issues);
    gh.listOpenPRs = async () => [pr({ number: 11, issue: 1, checks: "pending" })];
    const m = memState();
    const dir = mkdtempSync(join(tmpdir(), "tt-loop-"));
    writeFileSync(
      join(dir, "sessions.log"),
      `${JSON.stringify({ t: "2026-09-03T11:00:00Z", host: "mac-a", role: "builder", issue: 1, sessionId: "s", attempt: 1, costUsd: 2.5, outcome: "pr_opened" })}\n`,
    );
    const exec: Exec = async () => ({
      code: 0,
      stderr: "",
      stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\nToken scopes: \'project\', \'repo\'\n',
    });
    await runOnce(ctx({ gh, exec, state: m.store, stateDir: dir }));
    const board = m.get().board as { phases: Array<Record<string, unknown>> };
    expect(board.phases).toEqual([
      {
        epic: 10,
        phase: 1,
        title: "Phase 1",
        tasksDone: 0,
        tasksTotal: 1,
        spendUsd: 2.5,
        sessions: 1,
        medianMergeMinutes: null,
        mergedTasks: 0,
        tasks: [
          {
            issue: 1,
            title: "Task 1",
            status: "In Review",
            closed: false,
            model: null,
            effort: null,
          },
        ],
      },
    ]);
  });
});

describe("tick outcome", () => {
  // preflight only needs exec to succeed; this stdout keeps `claude auth status` happy.
  const okExec: Exec = async () => ({
    code: 0,
    stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\nToken scopes: \'project\', \'repo\'\n',
    stderr: "",
  });
  const stateDir = () => mkdtempSync(join(tmpdir(), "tt-loop-tick-"));

  function mergeableBoard() {
    const i1 = issue({ number: 1, status: "In Review" });
    const p1 = pr({ number: 10, issue: 1, labels: ["reviewer:approved", "validator:passed"] });
    const { gh: base, calls } = fakeGh([]);
    const gh: GitHubApi = {
      ...base,
      listIssues: async () => [i1],
      getIssue: async () => i1,
      listOpenPRs: async () => [p1],
    };
    return { gh, calls };
  }

  it("a tick that only merged reports work, naming the action", async () => {
    const { gh } = mergeableBoard();
    const out = await runOnce(ctx({ gh, exec: okExec, stateDir: stateDir() }));
    expect(out).toMatchObject({ didWork: true, action: "merge" });
  });

  it("a tick that merged and then dispatched a session names the session, not the merge", async () => {
    const i1 = issue({ number: 1, status: "In Review" });
    const i2 = issue({ number: 2 });
    const p1 = pr({ number: 10, issue: 1, labels: ["reviewer:approved", "validator:passed"] });
    const { gh: base, calls } = fakeGh([i1, i2]);
    const gh: GitHubApi = { ...base, listOpenPRs: async () => [p1] };
    const out = await runOnce(ctx({ gh, exec: okExec, stateDir: stateDir() }));
    expect(calls.filter((c) => c.startsWith("mergePR"))).toEqual(["mergePR 10"]);
    expect(out).toMatchObject({ didWork: true, action: "claim" });
  });

  it("a tick that found nothing eligible reports no work", async () => {
    const { gh } = fakeGh([]);
    const out = await runOnce(ctx({ gh, exec: okExec, stateDir: stateDir() }));
    expect(out).toMatchObject({ didWork: false, action: null });
  });

  it("a dry-run merge tick reports no work, so dry-run never hot-loops", async () => {
    const { gh, calls } = mergeableBoard();
    const out = await runOnce(ctx({ gh, exec: okExec, stateDir: stateDir(), dryRun: true }));
    expect(calls.filter((c) => c.startsWith("mergePR"))).toEqual([]);
    expect(out).toMatchObject({ didWork: false, action: null });
  });

  it("an apply_plan tick whose plan is not on origin/main yet reports no work", async () => {
    const { gh } = fakeGh([
      issue({
        number: 200,
        labels: ["epic", "phase:2", "plan-approved"],
        body: "## Spec\ndocs/superpowers/specs/2026-09-03-phase-02-x-design.md",
      }),
    ]);
    const out = await runOnce(
      ctx({ gh, exec: okExec, stateDir: stateDir(), planFiles: async () => [] }),
    );
    expect(out).toMatchObject({ didWork: false, action: null });
  });

  it("an apply_plan tick that applied the plan reports work", async () => {
    const { gh } = fakeGh([
      issue({
        number: 200,
        labels: ["epic", "phase:2", "plan-approved"],
        body: "## Spec\ndocs/superpowers/specs/2026-09-03-phase-02-x-design.md",
      }),
    ]);
    const file = JSON.stringify({
      epic: 200,
      tasks: [{ title: "t2", body: "b2", labels: ["phase:2", "size:M"] }],
    });
    const out = await runOnce(
      ctx({
        gh,
        exec: okExec,
        stateDir: stateDir(),
        planFiles: async () => ["docs/superpowers/plans/2026-09-10-phase-02-plan.issues.json"],
        readPlanFile: async () => file,
      }),
    );
    expect(out).toMatchObject({ didWork: true, action: "apply_plan" });
  });

  it("runForever ticks again immediately after a tick that did work, and says which action", async () => {
    const seconds: number[] = [];
    const lines: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((s: string) => {
      lines.push(String(s));
      return true;
    }) as typeof process.stdout.write;
    let n = 0;
    const stop = new Error("stop");
    try {
      await expect(
        runForever(ctx({}), {
          iterate: async () =>
            n++ === 0 ? { didWork: true, action: "merge" } : { didWork: false, action: null },
          sleep: async (ms) => {
            seconds.push(ms / 1000);
            if (n >= 2) throw stop;
          },
        }),
      ).rejects.toThrow("stop");
    } finally {
      process.stdout.write = orig;
    }
    expect(seconds).toEqual([0, 300]);
    const line = lines.map((l) => JSON.parse(l)).find((j) => j.msg === "ticking again immediately");
    expect(line).toMatchObject({ action: "merge" });
  });

  it("apply_plan reuses an open issue with the task's title under the epic instead of creating a second one", async () => {
    const { gh: base, calls } = fakeGh(reusePlanIssues());
    let created = 0;
    const gh: GitHubApi = {
      ...base,
      createIssue: async () => {
        created += 1;
        return 999;
      },
    };
    await execute({ type: "apply_plan", epic: 200 }, ctx({ ...reusePlanCtx, gh }));
    expect(created).toBe(0);
    expect(calls).toContain("editBody 190 b2");
    expect(calls).toContain("addLabels issue 190 phase:2,size:M,agent-ready");
    expect(calls).toContain("setStatus PVTI_190 Ready");
    expect(calls).not.toContain("addSubIssue 200 999");
  });

  it("apply_plan links a reused issue that the failed attempt never made a sub-issue of the epic", async () => {
    // The attempt that created #190 died between createIssue and addSubIssue, so the epic has
    // no sub-issues: phaseComplete would never see #190 and would close the phase around it.
    const { gh, calls } = fakeGh(reusePlanIssues());
    await execute(
      { type: "apply_plan", epic: 200 },
      ctx({ ...reusePlanCtx, gh: { ...gh, subIssues: async () => [] } }),
    );
    expect(calls).toContain("addSubIssue 200 190");
  });

  it("apply_plan leaves a reused issue the board has already moved on alone, but still links it", async () => {
    // The slow retry: #190 was created by the partial apply hours ago and is now In Review with
    // an approved PR. Re-arming it (agent-ready + Ready) would make mergeDecision reject that PR
    // forever and buildCandidates dispatch a second builder round on finished work.
    const issues = reusePlanIssues().map((i) =>
      i.number === 190 ? { ...i, status: "In Review" as const } : i,
    );
    const { gh, calls } = fakeGh(issues);
    await execute(
      { type: "apply_plan", epic: 200 },
      ctx({ ...reusePlanCtx, gh: { ...gh, subIssues: async () => [] } }),
    );
    expect(calls).toContain("addSubIssue 200 190");
    expect(calls).toContain("editBody 190 b2");
    expect(calls.filter((c) => c.startsWith("addLabels issue 190"))).toEqual([]);
    expect(calls).not.toContain("setStatus PVTI_190 Ready");
  });

  it("apply_plan does not re-link a reused issue that is already a sub-issue of the epic", async () => {
    // addSubIssue on an issue the epic already owns is a 422, which would fail the whole tick.
    const { gh, calls } = fakeGh(reusePlanIssues());
    await execute(
      { type: "apply_plan", epic: 200 },
      ctx({ ...reusePlanCtx, gh: { ...gh, subIssues: async () => [{ number: 190, title: "t" }] } }),
    );
    expect(calls).toContain("editBody 190 b2");
    expect(calls).not.toContain("addSubIssue 200 190");
  });

  it("apply_plan reads the epic's sub-issues from the snapshot rather than asking GitHub again", async () => {
    const issues = reusePlanIssues();
    const { gh, calls } = fakeGh(issues);
    let subIssueReads = 0;
    await execute(
      { type: "apply_plan", epic: 200 },
      ctx({
        ...reusePlanCtx,
        gh: {
          ...gh,
          subIssues: async () => {
            subIssueReads += 1;
            return [];
          },
        },
      }),
      snapshot({ issues, epics: [epic({ number: 200, taskNumbers: [190] })] }),
    );
    expect(subIssueReads).toBe(0);
    expect(calls).not.toContain("addSubIssue 200 190");
  });
});

// Each notification fires exactly once for its trigger, and carries only numbers, titles and the
// foreman's own reason strings — never the stderr excerpt that goes into the GitHub comment.
describe("notifications", () => {
  // preflight only needs exec to succeed; this stdout keeps `claude auth status` happy.
  const okExec: Exec = async () => ({
    code: 0,
    stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\nToken scopes: \'project\', \'repo\'\n',
    stderr: "",
  });
  const tmp = () => mkdtempSync(join(tmpdir(), "tt-notify-loop-"));

  it("merge fires one merged event naming the PR, the issue and its title", async () => {
    const i = issue({ number: 1, title: "feat(db): lessons", status: "In Review" });
    const { gh } = fakeGh([i]);
    const n = recordNotify();
    await execute(
      { type: "merge", pr: 9, issue: 1 },
      ctx({ gh, notify: n.port }),
      snapshot({ issues: [i] }),
    );
    expect(n.events).toEqual([{ kind: "merged", pr: 9, issue: 1, title: "feat(db): lessons" }]);
  });

  it("a block action fires one blocked event with the foreman's reason", async () => {
    const i = issue({ number: 1, title: "feat(db): lessons" });
    const { gh } = fakeGh([i]);
    const n = recordNotify();
    await execute(
      { type: "block", issue: 1, reason: "3 fix rounds without an approval" },
      ctx({ gh, notify: n.port }),
      snapshot({ issues: [i] }),
    );
    expect(n.events).toEqual([
      {
        kind: "blocked",
        issue: 1,
        title: "feat(db): lessons",
        reason: "3 fix rounds without an approval",
      },
    ]);
  });

  it("a blocked outcome fires one blocked event carrying the role's notes", async () => {
    const { gh } = fakeGh([issue({ number: 1, title: "feat(db): lessons" })]);
    const n = recordNotify();
    await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({
        gh,
        notify: n.port,
        stateDir: tmp(),
        spawn: okSpawn({ outcome: "blocked", pr: null, notes: "opened decision #99" }),
      }),
    );
    expect(n.events).toEqual([
      { kind: "blocked", issue: 1, title: "feat(db): lessons", reason: "opened decision #99" },
    ]);
  });

  it("exhausted retries fire one blocked event without the stderr excerpt", async () => {
    const { gh, calls } = fakeGh([issue({ number: 1, title: "feat(db): lessons" })]);
    const n = recordNotify();
    const spawn: Spawner = async () => ({
      code: 1,
      stdout: "",
      stderr: "boom /Users/matthew/.foreman/widgets/foreman.json",
      timedOut: true,
      interrupted: false,
    });
    await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({ gh, notify: n.port, spawn, stateDir: tmp() }),
    );
    expect(n.events).toEqual([
      { kind: "blocked", issue: 1, title: "feat(db): lessons", reason: "timed out after retries" },
    ]);
    // The excerpt still reaches GitHub, where it belongs; it must not reach a phone.
    expect(calls.some((c) => c.includes("boom"))).toBe(true);
  });

  it("phase_closed fires once and links the review issue named in the notes", async () => {
    const { gh } = fakeGh([
      issue({ number: 200, title: "Phase 1", labels: ["epic", "phase:1", "plan-approved"] }),
    ]);
    const n = recordNotify();
    await execute(
      { type: "phase_close", epic: 200 },
      ctx({
        gh,
        notify: n.port,
        stateDir: tmp(),
        spawn: okSpawn({ outcome: "phase_closed", pr: null, notes: "review issue #55; DM sent" }),
      }),
    );
    expect(n.events).toEqual([{ kind: "phase_closed", epic: 200, title: "Phase 1", review: 55 }]);
  });

  it("phase_closed with no issue number in the notes falls back to the epic", async () => {
    const { gh } = fakeGh([
      issue({ number: 200, title: "Phase 1", labels: ["epic", "phase:1", "plan-approved"] }),
    ]);
    const n = recordNotify();
    await execute(
      { type: "phase_close", epic: 200 },
      ctx({
        gh,
        notify: n.port,
        stateDir: tmp(),
        spawn: okSpawn({ outcome: "phase_closed", pr: null, notes: "DM sent" }),
      }),
    );
    expect(n.events).toEqual([{ kind: "phase_closed", epic: 200, title: "Phase 1", review: null }]);
  });

  it("plan_drafted fires once with the plan PR", async () => {
    const { gh } = fakeGh([
      issue({ number: 200, title: "Phase 2", labels: ["epic", "phase:2", "agent-ready"] }),
    ]);
    const n = recordNotify();
    await execute(
      { type: "plan", epic: 200 },
      ctx({
        gh,
        notify: n.port,
        stateDir: tmp(),
        spawn: okSpawn({ outcome: "plan_drafted", pr: 7, notes: "" }),
      }),
    );
    expect(n.events).toEqual([{ kind: "plan_drafted", epic: 200, title: "Phase 2", pr: 7 }]);
  });

  it("a pr_opened outcome says nothing: the owner has nothing to do about it", async () => {
    const { gh } = fakeGh([issue({ number: 1 })]);
    const n = recordNotify();
    await execute(
      { type: "claim", issue: 1, role: "builder", pr: null, round: 1 },
      ctx({ gh, notify: n.port, stateDir: tmp() }),
    );
    expect(n.events).toEqual([]);
  });

  it("runOnce hands the tick's issues to syncDecisions and reports a healthy preflight", async () => {
    const issues = [issue({ number: 1 }), issue({ number: 40, labels: ["decision", "phase:1"] })];
    const { gh } = fakeGh(issues);
    const n = recordNotify();
    await runOnce(ctx({ gh, exec: okExec, notify: n.port, stateDir: tmp() }));
    expect(n.decisions).toEqual([[1, 40]]);
    expect(n.parked).toEqual([null]);
  });

  const settledFixture = () => {
    const task = issue({
      number: 5,
      labels: ["phase:1", "blocked"],
      comments: [comment("blocked by builder: see #40", hoursAgo(4))],
    });
    return fakeGh(
      [task],
      [
        {
          number: 40,
          author: "acme",
          body: "Blocks: #5",
          stateReason: "COMPLETED",
          createdAt: hoursAgo(5),
          closedAt: hoursAgo(1),
          comments: [comment("Settled: B — Use REST", hoursAgo(1))],
        },
      ],
    );
  };

  it("runOnce resumes a task whose decision was settled, and counts it as work", async () => {
    const { gh, calls } = settledFixture();
    const out = await runOnce(
      ctx({ gh, exec: okExec, notify: recordNotify().port, stateDir: tmp() }),
    );
    // Work resets the idle backoff, so the claim follows on the next poll.
    expect(out.didWork).toBe(true);
    expect(calls).toContain("removeLabels issue 5 blocked");
    expect(calls).toContain("setStatus PVTI_5 Ready");
    expect(calls).toContain(
      "comment issue 5 decision #40 settled: B — Use REST — unblocked by decision via foreman@mac-a",
    );
  });

  it("a dry-run decision resume is not work", async () => {
    const { gh } = settledFixture();
    const out = await runOnce(
      ctx({ gh, exec: okExec, notify: recordNotify().port, stateDir: tmp(), dryRun: true }),
    );
    expect(out.didWork).toBe(false);
  });

  it("runOnce survives a failed decision read", async () => {
    const task = issue({ number: 5, labels: ["phase:1", "blocked"] });
    const { gh } = fakeGh([task]);
    gh.listClosedDecisions = async () => {
      throw new Error("gh issue list failed (1): HTTP 502");
    };
    await expect(
      runOnce(ctx({ gh, exec: okExec, notify: recordNotify().port, stateDir: tmp() })),
    ).resolves.toBeDefined();
  });

  it("a failed preflight parks with its reason and skips the decision sync", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "STOP"), "");
    const { gh } = fakeGh([]);
    const n = recordNotify();
    await runOnce(ctx({ gh, exec: okExec, notify: n.port, stateDir: dir }));
    expect(n.parked).toEqual(["STOP file present"]);
    expect(n.decisions).toEqual([]);
  });
});

describe("effortFor", () => {
  it("is the issue's effort label, else high", () => {
    expect(effortFor([])).toBe("high");
    expect(effortFor(["phase:1", "effort:low"])).toBe("low");
    // A label that is not a Claude Code level is no label.
    expect(effortFor(["effort:ultra"])).toBe("high");
  });
});

describe("modelFor", () => {
  it("prefers the issue's model label to the live override, and the override to foreman.json", () => {
    const st = memState();
    expect(modelFor(ctx({ state: null }), [])).toBe(cfg.model);
    st.store.patch({ model: "sonnet" });
    expect(modelFor(ctx({ state: st.store }), [])).toBe("sonnet");
    expect(modelFor(ctx({ state: st.store }), ["phase:1", "model:haiku"])).toBe("haiku");
    // A malformed label is no label: the override still applies.
    expect(modelFor(ctx({ state: st.store }), ["model:--flag"])).toBe("sonnet");
  });
});

describe("API refusals", () => {
  const fixture = (name: string) =>
    readFileSync(join(import.meta.dirname, `../test/fixtures/${name}.jsonl`), "utf8");
  /** Plays a recorded session through the stream callback, as `realSpawn` does. */
  const replaySpawn =
    (name: string, counter: { n: number } = { n: 0 }): Spawner =>
    async (_cmd, _args, opts) => {
      counter.n++;
      const text = fixture(name);
      for (const l of text.split("\n").filter((x) => x.length > 0)) opts.onStdoutLine?.(l);
      return { code: 0, stdout: text, stderr: "", timedOut: false, interrupted: false };
    };
  /** The bodies posted on one issue, in order, as the ledger would read them back. */
  const posted = (calls: string[], n: number) =>
    calls
      .filter((c) => c.startsWith(`comment issue ${n} `))
      .map((c, k) => comment(c.slice(`comment issue ${n} `.length), `2026-09-03T12:00:0${k}Z`));

  it("a usage limit pauses the daemon, keeps the claim open for a resume, and blocks nothing", async () => {
    const i = issue({ number: 794, title: "feat: tokyo bounds", status: "In Progress" });
    const { gh, calls } = fakeGh([i]);
    const n = recordNotify();
    const st = memState();
    const dir = mkdtempSync(join(tmpdir(), "tt-loop-"));
    const spawns = { n: 0 };
    await execute(
      { type: "claim", issue: 794, role: "builder", pr: null, round: 1 },
      ctx({
        gh,
        notify: n.port,
        state: st.store,
        stateDir: dir,
        spawn: replaySpawn("refusal-usage-limit", spawns),
      }),
    );
    expect(spawns.n).toBe(1);
    expect(calls.some((c) => c.includes("blocked"))).toBe(false);
    expect(calls.some((c) => c.startsWith("unassign"))).toBe(false);
    expect(n.kinds()).toEqual([]);
    expect(st.get().pausedUntil).toBe("2026-11-09T22:52:00.000Z");
    expect(st.get().pauseReason).toBe("usage limit");
    expect(st.get().current).toBeNull();
    // One short note, and the claim still open with this session: the next tick after the reset
    // resumes it rather than starting over, and nothing counts against `limits.attempts`.
    const bodies = posted(calls, 794);
    const notes = bodies.filter((c) => c.body.includes("usage limit"));
    expect(notes).toHaveLength(1);
    expect(notes[0]?.body).toContain("2026-11-09 22:52Z");
    const issueAfter = { ...i, comments: bodies };
    expect(openClaim(bodies)?.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(plan(snapshot({ issues: [issueAfter] }))[0]?.type).toBe("resume");
    const line = JSON.parse(readFileSync(join(dir, "sessions.log"), "utf8").trim());
    expect(line.outcome).toBe("usage_limit");
  });

  it("a safeguard flag on the fresh retry blocks with the cause, never 'success after retries'", async () => {
    const i = issue({ number: 795, title: "feat: report" });
    const { gh, calls } = fakeGh([i]);
    const n = recordNotify();
    const spawns = { n: 0 };
    await execute(
      { type: "claim", issue: 795, role: "builder", pr: null, round: 1 },
      ctx({
        gh,
        notify: n.port,
        stateDir: mkdtempSync(join(tmpdir(), "tt-loop-")),
        spawn: replaySpawn("refusal-safeguard", spawns),
      }),
    );
    expect(spawns.n).toBe(2);
    const reason =
      "safeguard flag on 2 sessions (req_011Cgt4qVTW9B5dwTGegArfo, req_011Cgt4qVTW9B5dwTGegArfo)";
    expect(calls).toContain("addLabels issue 795 blocked");
    expect(
      calls.some((c) => c.startsWith(`comment issue 795 blocked by foreman@mac-a: ${reason}`)),
    ).toBe(true);
    expect(calls.some((c) => c.includes("success after retries"))).toBe(false);
    expect(n.events).toEqual([{ kind: "blocked", issue: 795, title: "feat: report", reason }]);
  });

  it("a session that finished as its window ran out still pauses the next one", async () => {
    const i = issue({ number: 796 });
    const { gh } = fakeGh([i]);
    const st = memState();
    const spent = fixture("refusal-usage-limit")
      .split("\n")
      .find((l) => l.includes("rate_limit_event")) as string;
    const done = okSpawn({ outcome: "pr_opened", pr: 5, notes: "" });
    await execute(
      { type: "claim", issue: 796, role: "builder", pr: null, round: 1 },
      ctx({
        gh,
        state: st.store,
        stateDir: mkdtempSync(join(tmpdir(), "tt-loop-")),
        spawn: async (cmd, args, opts) => {
          opts.onStdoutLine?.(spent);
          return done(cmd, args, opts);
        },
      }),
    );
    expect(st.get().pausedUntil).toBe("2026-11-09T22:52:00.000Z");
  });

  it("runForever sleeps until pausedUntil instead of the poll interval", async () => {
    const st = memState();
    st.store.patch({ pausedUntil: "2026-09-03T13:00:00.000Z", pauseReason: "usage limit" });
    const seconds: number[] = [];
    const stop = new Error("stop");
    await expect(
      runForever(ctx({ state: st.store }), {
        // The tick that hit the limit did work, which would otherwise mean "tick again at once".
        iterate: async () => ({ didWork: true, action: "claim" }),
        sleep: async (ms) => {
          seconds.push(ms / 1000);
          throw stop;
        },
      }),
    ).rejects.toThrow("stop");
    expect(seconds).toEqual([3600]);
    expect(st.get().nextTickAt).toBe("2026-09-03T13:00:00.000Z");
  });

  it("runForever ignores a pause that has already ended", async () => {
    const st = memState();
    st.store.patch({ pausedUntil: "2026-09-03T11:00:00.000Z", pauseReason: "usage limit" });
    const seconds: number[] = [];
    const stop = new Error("stop");
    await expect(
      runForever(ctx({ state: st.store }), {
        iterate: async () => ({ didWork: false, action: null }),
        sleep: async (ms) => {
          seconds.push(ms / 1000);
          throw stop;
        },
      }),
    ).rejects.toThrow("stop");
    expect(seconds).toEqual([300]);
  });

  it("runOnce refuses to dispatch while paused, naming the reset", async () => {
    const st = memState();
    // Preflight runs on the real clock, like the daily cap it sits beside.
    const until = new Date(Date.now() + 3600_000).toISOString();
    st.store.patch({ pausedUntil: until, pauseReason: "usage limit" });
    const n = recordNotify();
    let spawned = false;
    const r = await runOnce(
      ctx({
        state: st.store,
        notify: n.port,
        spawn: async () => {
          spawned = true;
          throw new Error("no session while paused");
        },
      }),
    );
    expect(r.didWork).toBe(false);
    expect(spawned).toBe(false);
    expect(st.get().lastPreflight).toEqual({
      ok: false,
      reason: `paused: usage limit until ${until.slice(11, 16)}Z`,
    });
    expect(n.parked).toEqual([`paused: usage limit until ${until.slice(11, 16)}Z`]);
  });
});

describe("runOnce doctor", () => {
  // Same doubles as "tick outcome": preflight passes on this exec.
  const okExec: Exec = async () => ({
    code: 0,
    stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\nToken scopes: \'project\', \'repo\'\n',
    stderr: "",
  });
  const stateDir = () => mkdtempSync(join(tmpdir(), "tt-loop-doctor-"));

  it("runs the doctor once per settings hash, in the background, and only with a state store", async () => {
    const { gh } = fakeGh([]);
    const mem = memState();
    let runs = 0;
    const doctor = async () => {
      runs++;
      return {
        sessionId: "s",
        durationMinutes: 0,
        costUsd: 0,
        results: [],
        rejected: [],
        unexpected: [],
        error: null,
        interrupted: false,
        passes: 1,
        allow: [],
        deny: [],
      };
    };
    const c = ctx({
      gh,
      exec: okExec,
      stateDir: stateDir(),
      planFiles: async () => [],
      state: mem.store,
      doctor,
    });
    await runOnce(c);
    await runOnce(c);
    expect(runs).toBe(1);
    expect((mem.get().doctor as { hash: string }).hash).toMatch(/^[0-9a-f]{64}$/);
    await new Promise((r) => setTimeout(r, 0));
    const saved = JSON.parse(readFileSync(join(c.stateDir, "doctor", "report.json"), "utf8"));
    expect(saved).toMatchObject({
      hash: (mem.get().doctor as { hash: string }).hash,
      report: { passes: 1 },
    });
    // The settings file changing is a new hash.
    const c2 = ctx({
      ...c,
      readFile: (p) => (p.endsWith("/.foreman/settings.json") ? '{"allow":["Bash(x *)"]}' : null),
    });
    await runOnce(c2);
    expect(runs).toBe(2);
    // No store (--once, tests): never runs.
    await runOnce(
      ctx({
        gh,
        exec: okExec,
        stateDir: stateDir(),
        planFiles: async () => [],
        state: null,
        doctor,
      }),
    );
    expect(runs).toBe(2);
  });
  it("never starts a doctor under dry run", async () => {
    const { gh } = fakeGh([]);
    const mem = memState();
    let runs = 0;
    const doctor = async () => {
      runs++;
      return {
        sessionId: "s",
        durationMinutes: 0,
        costUsd: 0,
        results: [],
        rejected: [],
        unexpected: [],
        error: null,
        interrupted: false,
        passes: 1,
        allow: [],
        deny: [],
      };
    };
    await runOnce(
      ctx({
        gh,
        exec: okExec,
        stateDir: stateDir(),
        planFiles: async () => [],
        state: mem.store,
        doctor,
        dryRun: true,
      }),
    );
    expect(runs).toBe(0);
    expect(mem.get().doctor ?? null).toBeNull();
  });
});

describe("runOnce and a live session process (issue #22)", () => {
  const okExec: Exec = async () => ({
    code: 0,
    stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\nToken scopes: \'project\', \'repo\'\n',
    stderr: "",
  });
  const SID = "11111111-1111-4111-8111-111111111111";
  const claimed = () =>
    issue({
      number: 11,
      status: "In Progress",
      comments: [
        comment(fmt.claimed("mac-a", hoursAgo(1), "builder", 1)),
        comment(fmt.session(SID, "mac-a", "builder", 1)),
      ],
    });
  const run = async (live: number[], issues = [claimed()]) => {
    const spawned: string[][] = [];
    const asked: string[][] = [];
    const state = memState();
    const { gh, calls } = fakeGh(issues);
    const out = await runOnce(
      ctx({
        gh,
        exec: okExec,
        state: state.store,
        spawn: async (cmd, args, opts) => {
          spawned.push([cmd, ...args]);
          return okSpawn({ outcome: "pr_opened", pr: 5, notes: "" })(cmd, args, opts);
        },
        liveSessions: async (ids) => {
          asked.push(ids);
          return ids.includes(SID) ? live : [];
        },
      }),
    );
    const board = state.get().board as Board | undefined;
    return { spawned, asked, out, calls, waiting: board?.waiting ?? [] };
  };
  const resumedSid = (spawned: string[][]) => spawned.some((a) => a.includes(SID));

  it("starts nothing on the held issue, does not count as work, and says why on the board", async () => {
    const { spawned, asked, out, waiting } = await run([4242]);
    expect(asked[0]).toEqual([SID]);
    expect(spawned).toEqual([]);
    expect(out.didWork).toBe(false);
    // Like the endpoint wait: nothing on GitHub moves when the process exits, so no backoff.
    expect(out.fingerprint).toBeUndefined();
    expect(waiting.filter((w) => w.kind === "live_session")).toEqual([
      {
        kind: "live_session",
        subject: "#11",
        detail:
          "a session for #11 is still running (pid 4242); nothing new starts on it until it exits",
        since: null,
      },
    ]);
  });

  it("claims another issue ready to build in the same tick", async () => {
    const { spawned, calls, out } = await run([4242], [claimed(), issue({ number: 12 })]);
    expect(calls.some((c) => c.startsWith("comment issue 12 claimed by"))).toBe(true);
    expect(calls.some((c) => c.startsWith("comment issue 11"))).toBe(false);
    expect(resumedSid(spawned)).toBe(false);
    expect(spawned.length).toBeGreaterThan(0);
    expect(out.didWork).toBe(true);
  });

  it("resumes as usual when no such process is alive", async () => {
    const { spawned, asked, waiting } = await run([]);
    expect(asked[0]).toEqual([SID]);
    expect(resumedSid(spawned)).toBe(true);
    expect(waiting.some((w) => w.kind === "live_session")).toBe(false);
  });
});

describe("execute and the live-session backstop (issue #22)", () => {
  it("returns noop, not stop, when runRole skips a resume for a live session", async () => {
    const SID = "22222222-2222-4222-8222-222222222222";
    const claimed = issue({
      number: 11,
      status: "In Progress",
      comments: [
        comment(fmt.claimed("mac-a", hoursAgo(1), "builder", 1)),
        comment(fmt.session(SID, "mac-a", "builder", 1)),
      ],
    });
    const spawned: string[][] = [];
    const r = await execute(
      { type: "resume", issue: 11, role: "builder", sessionId: SID, pr: null },
      ctx({
        gh: fakeGh([claimed]).gh,
        spawn: async (cmd, args, opts) => {
          spawned.push([cmd, ...args]);
          return okSpawn({ outcome: "pr_opened", pr: 5, notes: "" })(cmd, args, opts);
        },
        liveSessions: async () => [4242],
      }),
      snapshot({ issues: [claimed] }),
    );
    expect(r).toBe("noop");
    expect(spawned).toEqual([]);
  });
});

describe("runOnce and the endpoint", () => {
  const repoWithEndpoint = {
    ...defaultRepoConfig(),
    endpoint: {
      url: "https://app.example.dev",
      port: 3101,
      roles: ["builder" as const, "validator" as const],
    },
  };
  // Preflight needs `gh`/`claude` to answer; this stdout keeps `claude auth status` happy.
  const okExec: Exec = async () => ({
    code: 0,
    stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\nToken scopes: \'project\', \'repo\'\n',
    stderr: "",
  });
  const ready = () => fakeGh([issue({ number: 10 })]);

  it("starts no builder while the endpoint is unreachable, and says why on the board", async () => {
    const { gh, calls } = ready();
    const state = memState();
    let checks = 0;
    const out = await runOnce(
      ctx({
        gh,
        exec: okExec,
        repo: repoWithEndpoint,
        state: state.store,
        checkEndpoint: async () => {
          checks++;
          return "tunnel offline: https://app.example.dev (timed out)";
        },
      }),
    );
    expect(checks).toBe(1);
    expect(calls.some((c) => c.startsWith("comment issue 10 claimed by"))).toBe(false);
    expect(out.didWork).toBe(false);
    const board = state.get().board as Board | undefined;
    const waiting = board?.waiting ?? [];
    expect(waiting.filter((w) => w.kind === "endpoint").map((w) => w.detail)).toEqual([
      "tunnel offline: https://app.example.dev (timed out)",
    ]);
  });

  it("starts the builder when the endpoint is reachable", async () => {
    const { gh, calls } = ready();
    await runOnce(
      ctx({ gh, exec: okExec, repo: repoWithEndpoint, checkEndpoint: async () => null }),
    );
    expect(calls.some((c) => c.startsWith("comment issue 10 claimed by"))).toBe(true);
  });

  it("gives the idle backoff nothing to compare while roles wait, so the next check comes at the normal interval", async () => {
    const waiting = await runOnce(
      ctx({
        gh: ready().gh,
        exec: okExec,
        repo: repoWithEndpoint,
        checkEndpoint: async () => "tunnel offline: https://app.example.dev (timed out)",
      }),
    );
    expect(waiting.didWork).toBe(false);
    expect(waiting.fingerprint).toBeUndefined();
    expect("fingerprint" in waiting).toBe(false);
    const reachable = await runOnce(
      ctx({
        gh: ready().gh,
        exec: okExec,
        repo: repoWithEndpoint,
        checkEndpoint: async () => null,
      }),
    );
    expect(reachable.fingerprint).toEqual(expect.any(String));
  });

  it("does not check on a tick that would start no session needing it, or with no endpoint declared", async () => {
    let checks = 0;
    const check = async () => {
      checks++;
      return null;
    };
    await runOnce(
      ctx({ gh: fakeGh([]).gh, exec: okExec, repo: repoWithEndpoint, checkEndpoint: check }),
    );
    await runOnce(ctx({ gh: ready().gh, exec: okExec, checkEndpoint: check }));
    expect(checks).toBe(0);
  });

  it("checks nothing on a dry run, which starts no session", async () => {
    let checks = 0;
    await runOnce(
      ctx({
        gh: ready().gh,
        exec: okExec,
        repo: repoWithEndpoint,
        dryRun: true,
        checkEndpoint: async () => {
          checks++;
          return null;
        },
      }),
    );
    expect(checks).toBe(0);
  });

  it("holds the resume of an open builder session while the endpoint is unreachable", async () => {
    const claimed = issue({
      number: 11,
      status: "In Progress",
      comments: [comment(fmt.claimed("mac-a", hoursAgo(1), "builder", 1))],
    });
    // Without the hold this snapshot plans exactly one action: the resume.
    expect(plan(snapshot({ issues: [claimed] }), repoWithEndpoint).map((a) => a.type)).toEqual([
      "resume",
    ]);
    const { gh } = fakeGh([claimed]);
    const state = memState();
    const spawned: string[][] = [];
    let checks = 0;
    const out = await runOnce(
      ctx({
        gh,
        exec: okExec,
        repo: repoWithEndpoint,
        state: state.store,
        spawn: async (cmd, args, opts) => {
          spawned.push([cmd, ...args]);
          return okSpawn({ outcome: "pr_opened", pr: 5, notes: "" })(cmd, args, opts);
        },
        checkEndpoint: async () => {
          checks++;
          return "port 3101 held by pid 977 (/Users/someone/other)";
        },
      }),
    );
    expect(checks).toBe(1);
    expect(spawned).toEqual([]);
    expect(out.didWork).toBe(false);
    const board = state.get().board as Board | undefined;
    expect((board?.waiting ?? []).filter((w) => w.kind === "endpoint")).toEqual([
      {
        kind: "endpoint",
        subject: "endpoint",
        detail: "port 3101 held by pid 977 (/Users/someone/other)",
        since: null,
      },
    ]);
  });

  it("tells a session of a role that needs the endpoint its URL and port, and no other role's", async () => {
    const line = "Endpoint: https://app.example.dev reaches local port 3101 on this machine.";
    const recording = (outcome: object) => {
      const inputs: string[] = [];
      const spawn: Spawner = async (cmd, args, opts) => {
        inputs.push(opts.input);
        return okSpawn(outcome)(cmd, args, opts);
      };
      return { inputs, spawn };
    };
    let checks = 0;
    const check = async () => {
      checks++;
      return null;
    };

    const builder = recording({ outcome: "pr_opened", pr: 5, notes: "" });
    const built = ready();
    await runOnce(
      ctx({
        gh: built.gh,
        exec: okExec,
        repo: repoWithEndpoint,
        spawn: builder.spawn,
        checkEndpoint: check,
      }),
    );
    expect(
      built.calls.some(
        (c) => c.startsWith("comment issue 10 claimed by mac-a") && c.includes("role=builder"),
      ),
    ).toBe(true);
    expect(builder.inputs).toHaveLength(1);
    expect(builder.inputs[0]).toContain(line);
    expect(checks).toBe(1);

    // The reviewer is not in the endpoint's roles: its session starts unchecked and is not told.
    const reviewer = recording({ outcome: "approved", pr: 9, notes: "" });
    const reviewed = fakeGh([issue({ number: 13, status: "In Review" })]);
    reviewed.gh.listOpenPRs = async () => [pr({ issue: 13, number: 9 })];
    await runOnce(
      ctx({
        gh: reviewed.gh,
        exec: okExec,
        repo: repoWithEndpoint,
        spawn: reviewer.spawn,
        checkEndpoint: check,
      }),
    );
    expect(
      reviewed.calls.some(
        (c) => c.startsWith("comment issue 13 claimed by mac-a") && c.includes("role=reviewer"),
      ),
    ).toBe(true);
    expect(reviewer.inputs).toHaveLength(1);
    expect(reviewer.inputs[0]).not.toContain("Endpoint:");
    expect(checks).toBe(1);
  });

  it("treats a check that throws as unreachable rather than starting blind", async () => {
    const { gh, calls } = ready();
    await runOnce(
      ctx({
        gh,
        exec: okExec,
        repo: repoWithEndpoint,
        checkEndpoint: async () => {
          throw new Error("lsof: not found");
        },
      }),
    );
    expect(calls.some((c) => c.startsWith("comment issue 10 claimed by"))).toBe(false);
  });
});
