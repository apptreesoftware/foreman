import { describe, expect, it } from "vitest";
import { pr, snapshot } from "../test/helpers.ts";
import { issuePrs } from "./issue-prs.ts";
import type { MergeRecord } from "./sessions.ts";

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
  it("takes the newest merge when an issue was merged twice", () => {
    expect(issuePrs(snapshot(), [merge(7, 30), merge(7, 35), merge(7, 31)], {})["7"]?.pr).toBe(35);
  });
});
