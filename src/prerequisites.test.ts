import { describe, expect, it } from "vitest";
import { comment, hoursAgo, issue } from "../test/helpers.ts";
import {
  checkFmt,
  heldEpics,
  lastCheckFailure,
  openPrerequisites,
  PREREQUISITE_LABEL,
  prerequisiteBody,
  prerequisiteFor,
} from "./prerequisites.ts";

const prereq = (number: number, epic: number, over: Parameters<typeof issue>[0] = {}) =>
  issue({
    number,
    title: `Prerequisite ${number}`,
    body: prerequisiteBody("Put the credentials file in the clone.", epic),
    labels: ["needs-owner", PREREQUISITE_LABEL],
    status: "Backlog",
    ...over,
  });

describe("prerequisite grammar", () => {
  it("writes and reads the Prerequisite for line", () => {
    const body = prerequisiteBody("Reserve the tunnel.\n", 12);
    expect(body).toBe("Reserve the tunnel.\n\nPrerequisite for: #12");
    expect(prerequisiteFor(body)).toBe(12);
  });
  it("reads no epic from a body without the line, or with it mid-sentence", () => {
    expect(prerequisiteFor("## Goal\nx\n\nParent epic: #12")).toBeNull();
    expect(prerequisiteFor("see Prerequisite for: #12 above")).toBeNull();
  });
});

describe("openPrerequisites and heldEpics", () => {
  const issues = [
    prereq(30, 12),
    prereq(31, 12, { state: "CLOSED" }),
    prereq(32, 13),
    // The label without the body line is not a prerequisite: the line is what ties it to an epic.
    issue({ number: 33, labels: [PREREQUISITE_LABEL] }),
    // The body line without the label is not one either: anyone can type a line into an issue.
    issue({ number: 34, body: prerequisiteBody("x", 14), labels: ["needs-owner"] }),
  ];
  it("lists open issues that carry both the label and the line", () => {
    expect(openPrerequisites(issues).map((i) => i.number)).toEqual([30, 32]);
    expect(openPrerequisites(issues, 12).map((i) => i.number)).toEqual([30]);
  });
  it("holds exactly the epics that have one open", () => {
    expect([...heldEpics(issues)].sort()).toEqual([12, 13]);
  });
});

describe("check comments", () => {
  it("formats a pass with the command and the time", () => {
    expect(checkFmt.passed("mac-a", "test -s a.yaml", "2026-12-08T10:00:00Z")).toBe(
      "prerequisite check passed on mac-a at 2026-12-08T10:00:00Z: `test -s a.yaml`",
    );
  });
  it("formats a failure with the exit code and the last output", () => {
    expect(checkFmt.failed("mac-a", 1, "no such file")).toBe(
      "prerequisite check failed on mac-a: exit 1\n\nno such file",
    );
    expect(checkFmt.failed("mac-a", 2, "")).toBe("prerequisite check failed on mac-a: exit 2");
  });
  it("reads the newest failure's first line, and nothing after a pass", () => {
    const failed = comment(checkFmt.failed("mac-a", 1, "old"), hoursAgo(3));
    const failedAgain = comment(checkFmt.failed("mac-a", 2, "new"), hoursAgo(1));
    expect(lastCheckFailure([failed, failedAgain])).toBe(
      "prerequisite check failed on mac-a: exit 2",
    );
    expect(lastCheckFailure([comment("unrelated")])).toBeNull();
  });
});
