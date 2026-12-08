import { describe, expect, it } from "vitest";
import { nextActivePhase } from "./active-phase.ts";
import type { Board, BoardGroup, BoardIssue } from "./state-file.ts";

const group = (epic: number): BoardGroup => ({
  key: `epic:${epic}`,
  kind: "epic",
  epic,
  phase: 1,
  title: `Epic ${epic}`,
  state: "building",
  paused: false,
  doneTasks: [],
});
const none: BoardGroup = {
  key: "none",
  kind: "none",
  epic: null,
  phase: null,
  title: "No phase",
  state: null,
  paused: false,
  doneTasks: [],
};
const task = (issue: number, groupKey: string): BoardIssue => ({
  issue,
  title: `Task ${issue}`,
  status: "In Progress",
  labels: [],
  group: groupKey,
  pr: null,
  dependsOn: [],
  openDependsOn: [],
  blocked: false,
  model: null,
  effort: null,
});
const board = (groups: BoardGroup[], issues: BoardIssue[]): Board => ({
  at: "now",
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
});

describe("nextActivePhase", () => {
  const b = board(
    [group(120), group(140), none],
    [task(121, "epic:120"), task(152, "epic:140"), task(300, "none")],
  );

  it("sets the running issue's epic", () => {
    expect(nextActivePhase(null, b, { issue: 152, startedAt: "T1" })).toEqual({
      epic: 140,
      issue: 152,
      at: "T1",
    });
  });

  it("replaces an earlier phase when a task of another phase runs", () => {
    const prev = { epic: 120, issue: 121, at: "T0" };
    expect(nextActivePhase(prev, b, { issue: 152, startedAt: "T1" })?.epic).toBe(140);
  });

  it("keeps the remembered phase with no session", () => {
    const prev = { epic: 140, issue: 152, at: "T1" };
    expect(nextActivePhase(prev, b, null)).toEqual(prev);
  });

  it("keeps the remembered phase when the running issue has no epic", () => {
    const prev = { epic: 140, issue: 152, at: "T1" };
    expect(nextActivePhase(prev, b, { issue: 300, startedAt: "T2" })).toEqual(prev);
  });

  it("clears it when the epic is no longer an open epic group", () => {
    const prev = { epic: 140, issue: 152, at: "T1" };
    expect(nextActivePhase(prev, board([group(120)], []), null)).toBeNull();
  });

  it("returns prev when there is no board", () => {
    const prev = { epic: 140, issue: 152, at: "T1" };
    expect(nextActivePhase(prev, null, { issue: 999, startedAt: "T3" })).toEqual(prev);
  });

  it("sets the epic itself when a planner or phase-closer session runs on it", () => {
    expect(nextActivePhase(null, b, { issue: 140, startedAt: "T4" })).toEqual({
      epic: 140,
      issue: 140,
      at: "T4",
    });
  });
});
