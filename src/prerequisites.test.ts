import { describe, expect, it } from "vitest";
import { comment, hoursAgo, issue } from "../test/helpers.ts";
import {
  CHECK_TIMEOUT_MS,
  type CheckDeps,
  checkFmt,
  heldEpics,
  lastCheckFailure,
  openPrerequisites,
  PREREQUISITE_LABEL,
  prerequisiteBody,
  prerequisiteFor,
  runPrerequisiteChecks,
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
  it("reads the newest failure's first line, and nothing when no check has failed", () => {
    const failed = comment(checkFmt.failed("mac-a", 1, "old"), hoursAgo(3));
    const failedAgain = comment(checkFmt.failed("mac-a", 2, "new"), hoursAgo(1));
    expect(lastCheckFailure([failed, failedAgain])).toBe(
      "prerequisite check failed on mac-a: exit 2",
    );
    expect(lastCheckFailure([comment("unrelated")])).toBeNull();
  });
});

describe("runPrerequisiteChecks", () => {
  const deps = (code: number, over: Partial<CheckDeps> = {}) => {
    const calls: string[] = [];
    const ran: Array<{ cmd: string; args: string[]; cwd?: string; timeoutMs?: number }> = [];
    const d: CheckDeps = {
      gh: {
        comment: async (kind, n, body) => {
          calls.push(`comment ${kind} ${n} ${body}`);
        },
        closeIssue: async (n) => {
          calls.push(`closeIssue ${n}`);
        },
      },
      exec: async (cmd, args, o) => {
        ran.push({ cmd, args, cwd: o?.cwd, timeoutMs: o?.timeoutMs });
        return { code, stdout: "", stderr: code === 0 ? "" : "line 1\nno such file\n" };
      },
      repoDir: "/clone",
      host: "mac-a",
      now: () => "2026-12-08T10:00:00Z",
      dryRun: false,
      planFor: async () => [
        { title: "Prerequisite 30", check: "test -s a.yaml" },
        { title: "Prerequisite 31" },
      ],
      ...over,
    };
    return { calls, ran, d };
  };

  it("runs the plan's command in the clone and closes the issue on exit 0", async () => {
    const { d, calls, ran } = deps(0);
    const closed = await runPrerequisiteChecks([prereq(30, 12), prereq(31, 12)], d);
    expect(ran).toEqual([
      { cmd: "sh", args: ["-c", "test -s a.yaml"], cwd: "/clone", timeoutMs: CHECK_TIMEOUT_MS },
    ]);
    expect(calls).toEqual([
      "comment issue 30 prerequisite check passed on mac-a at 2026-12-08T10:00:00Z: `test -s a.yaml`",
      "closeIssue 30",
    ]);
    expect(closed).toEqual([30]);
  });

  it("leaves a failing one open and says why once, not every tick", async () => {
    const { d, calls } = deps(1);
    expect(await runPrerequisiteChecks([prereq(30, 12)], d)).toEqual([]);
    expect(calls).toEqual([
      "comment issue 30 prerequisite check failed on mac-a: exit 1\n\nline 1\nno such file",
    ]);
    const again = deps(1);
    const already = prereq(30, 12, {
      comments: [comment("prerequisite check failed on mac-a: exit 1\n\nline 1\nno such file")],
    });
    await runPrerequisiteChecks([already], again.d);
    expect(again.calls).toEqual([]);
  });

  it("never runs a command taken from the issue: only the plan's, matched by title", async () => {
    const { d, ran } = deps(0, { planFor: async () => [] });
    const forged = prereq(30, 12, {
      body: "```\nrm -rf /\n```\n\nPrerequisite for: #12",
    });
    expect(await runPrerequisiteChecks([forged], d)).toEqual([]);
    expect(ran).toEqual([]);
  });

  it("runs nothing on a dry run, and reads no plan when nothing is open", async () => {
    const dry = deps(0, { dryRun: true });
    await runPrerequisiteChecks([prereq(30, 12)], dry.d);
    expect(dry.ran).toEqual([]);
    let read = 0;
    const idle = deps(0, {
      planFor: async () => {
        read++;
        return [];
      },
    });
    await runPrerequisiteChecks([prereq(30, 12, { state: "CLOSED" })], idle.d);
    expect(read).toBe(0);
  });
});
