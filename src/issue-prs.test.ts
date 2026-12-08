import { describe, expect, it } from "vitest";
import { issue, pr, snapshot } from "../test/helpers.ts";
import { issuePrs, prLookupWanted, resolveLookup } from "./issue-prs.ts";
import type { MergeRecord, SessionLogEntry } from "./sessions.ts";
import { BoardSchema } from "./state-file.ts";

const merge = (issue: number, n: number): MergeRecord => ({
  issue,
  pr: n,
  host: "mac",
  claimedAt: null,
  mergedAt: "2026-12-01T00:00:00Z",
});

describe("issuePrs", () => {
  it("maps an open PR to the issue it closes", () => {
    const s = snapshot({ prs: [pr({ number: 10, issue: 1 })] });
    expect(issuePrs(s, [], {})).toEqual({ "1": { pr: 10, draft: false, open: true } });
  });
  it("includes draft and off-target PRs", () => {
    const s = snapshot({
      draftPRs: [pr({ number: 11, issue: 2, isDraft: true })],
      offTargetPRs: [pr({ number: 12, issue: 3 })],
    });
    expect(issuePrs(s, [], {})).toEqual({
      "2": { pr: 11, draft: true, open: true },
      "3": { pr: 12, draft: false, open: true },
    });
  });
  it("falls back to merges.log, then to remembered lookups", () => {
    const out = issuePrs(snapshot(), [merge(4, 20)], { "5": 21, "6": null });
    expect(out).toEqual({
      "4": { pr: 20, draft: false, open: false },
      "5": { pr: 21, draft: false, open: false },
    });
  });
  it("prefers the open PR over a merged record", () => {
    const s = snapshot({ prs: [pr({ number: 10, issue: 1 })] });
    expect(issuePrs(s, [merge(1, 3)], { "1": 2 })["1"]).toEqual({
      pr: 10,
      draft: false,
      open: true,
    });
  });
  it("keeps the worked PR over a draft or off-target one, and the newest of several", () => {
    const s = snapshot({
      prs: [pr({ number: 14, issue: 4 }), pr({ number: 12, issue: 4 })],
      offTargetPRs: [pr({ number: 16, issue: 4 })],
      draftPRs: [
        pr({ number: 15, issue: 4, isDraft: true }),
        pr({ number: 17, issue: 6, isDraft: true }),
      ],
    });
    const out = issuePrs(s, [], {});
    expect(out["4"]).toEqual({ pr: 14, draft: false, open: true });
    expect(out["6"]).toEqual({ pr: 17, draft: true, open: true });
  });
  it("takes the newest merge when an issue was merged twice", () => {
    expect(issuePrs(snapshot(), [merge(7, 30), merge(7, 35), merge(7, 31)], {})["7"]?.pr).toBe(35);
  });
});

const session = (n: number) => ({ issue: n }) as SessionLogEntry;

describe("prLookupWanted", () => {
  it("asks only about shown closed issues with no known PR", () => {
    const board = BoardSchema.parse({
      at: "2026-12-01T00:00:00Z",
      waiting: [],
      pipeline: [],
      explain: [],
      prs: [],
      phases: [
        {
          epic: 9,
          phase: 1,
          title: "P",
          tasksDone: 1,
          tasksTotal: 2,
          spendUsd: 0,
          sessions: 0,
          medianMergeMinutes: null,
          mergedTasks: 0,
          tasks: [
            { issue: 2, title: "a", status: null, closed: true, model: null },
            { issue: 1, title: "b", status: "Ready", closed: false, model: null },
          ],
        },
      ],
      groups: [
        {
          key: "epic:9",
          kind: "epic",
          epic: 9,
          phase: 1,
          title: "P",
          state: "building",
          paused: false,
          doneTasks: [2, 3, 4],
        },
      ],
      issuePrs: { "3": { pr: 30, draft: false, open: false } },
    });
    const s = snapshot({ issues: [issue({ number: 1 })] });
    expect(prLookupWanted(board, s, [session(1), session(5), session(5)], { "4": null })).toEqual([
      2, 5,
    ]);
  });
});

describe("resolveLookup", () => {
  it("maps by Closes, then by branch, newest first, null otherwise", () => {
    const merged = [
      { number: 40, body: "Closes #2", headRefName: "feat/2-a" },
      { number: 44, body: "Fixes #2", headRefName: "feat/2-b" },
      { number: 41, body: "", headRefName: "feat/5-x" },
      { number: 42, body: "Closes #77", headRefName: "feat/77-z" },
    ];
    expect(resolveLookup([2, 5, 8], merged)).toEqual({ "2": 44, "5": 41, "8": null });
  });
});
