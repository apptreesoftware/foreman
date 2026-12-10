import { describe, expect, it } from "vitest";
import { comment, epic, hoursAgo, issue, pr, snapshot } from "../test/helpers.ts";
import { fmt } from "./ledger.ts";
import { defaultRepoConfig } from "./repo-config.ts";
import { plan } from "./state.ts";

describe("plan", () => {
  it("claims the next candidate of another role when the best one's role is waiting", () => {
    const s = snapshot({ issues: [issue({ number: 10 })] });
    expect(plan(s).filter((a) => a.type === "claim")).toEqual([
      { type: "claim", issue: 10, role: "builder", pr: null, round: 1 },
    ]);
    expect(plan(s, undefined, new Set(["builder"])).filter((a) => a.type === "claim")).toEqual([]);
  });
  it("does not resume a session whose role is waiting, and plans the rest of the tick", () => {
    const claimed = issue({
      number: 11,
      status: "In Progress",
      comments: [comment(fmt.claimed("mac-a", hoursAgo(1), "builder", 1))],
    });
    const inReview = issue({ number: 13, status: "In Review" });
    const s = snapshot({ issues: [claimed, inReview], prs: [pr({ issue: 13 })] });
    expect(plan(s).map((a) => a.type)).toEqual(["resume"]);
    const waiting = plan(s, undefined, new Set(["builder"]));
    expect(waiting.some((a) => a.type === "resume")).toBe(false);
    // The rest of the tick is planned: the unwaiting reviewer role is still claimed.
    expect(waiting.filter((a) => a.type === "claim")).toEqual([
      { type: "claim", issue: 13, role: "reviewer", pr: expect.any(Number), round: 1 },
    ]);
  });
  it("does not resume a held issue, and plans the rest of the tick (issue #22)", () => {
    const claimed = issue({
      number: 11,
      status: "In Progress",
      comments: [comment(fmt.claimed("mac-a", hoursAgo(1), "builder", 1))],
    });
    const s = snapshot({ issues: [claimed, issue({ number: 12 })] });
    expect(plan(s).map((a) => a.type)).toEqual(["resume"]);
    expect(plan(s, defaultRepoConfig(), new Set())).toEqual(plan(s));
    expect(plan(s, defaultRepoConfig(), new Set(), new Set())).toEqual(plan(s));
    const held = plan(s, defaultRepoConfig(), new Set(), new Set([11]));
    expect(held.some((a) => a.type === "resume")).toBe(false);
    expect(held.filter((a) => a.type === "claim")).toEqual([
      { type: "claim", issue: 12, role: "builder", pr: null, round: 1 },
    ]);
  });
  it("resumes the next open claim on this host when the first is held", () => {
    const mk = (n: number) =>
      issue({
        number: n,
        status: "In Progress",
        comments: [comment(fmt.claimed("mac-a", hoursAgo(1), "builder", 1))],
      });
    const s = snapshot({ issues: [mk(11), mk(12)] });
    expect(plan(s)).toMatchObject([{ type: "resume", issue: 11 }]);
    expect(plan(s, defaultRepoConfig(), new Set(), new Set([11]))).toMatchObject([
      { type: "resume", issue: 12 },
    ]);
  });
  it("does not claim a held issue, and claims the next candidate instead", () => {
    const s = snapshot({ issues: [issue({ number: 10 }), issue({ number: 12 })] });
    const first = plan(s).find((a) => a.type === "claim");
    expect(first).toMatchObject({ type: "claim", issue: 10 });
    expect(
      plan(s, defaultRepoConfig(), new Set(), new Set([10])).filter((a) => a.type === "claim"),
    ).toEqual([{ type: "claim", issue: 12, role: "builder", pr: null, round: 1 }]);
  });
  it("resume wins over everything", () => {
    const busy = issue({
      number: 1,
      status: "In Progress",
      comments: [comment(fmt.claimed("mac-a", hoursAgo(1), "builder", 1))],
    });
    const actions = plan(
      snapshot({
        issues: [busy, issue({ number: 2 })],
        prs: [pr({ issue: 3, labels: ["reviewer:approved", "validator:passed"] })],
      }),
    );
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe("resume");
  });
  it("applies an approved plan before claiming a session, not after", () => {
    // Applying costs no session, so it must not wait behind a review that runs for 20 minutes.
    const approved = epic({
      number: 200,
      phase: 2,
      labels: ["epic", "phase:2", "plan-approved", "needs-owner"],
      status: "In Review",
    });
    const actions = plan(
      snapshot({
        epics: [approved],
        issues: [
          issue({ number: 200, labels: ["epic", "phase:2", "plan-approved"] }),
          issue({ number: 2 }),
        ],
      }),
    );
    expect(actions.map((a) => a.type)).toEqual(["apply_plan", "claim"]);
  });
  it("emits one claim for the best candidate", () => {
    const actions = plan(
      snapshot({
        issues: [
          issue({ number: 2, labels: ["phase:1", "agent-ready", "size:L"] }),
          issue({ number: 3, labels: ["phase:1", "agent-ready", "size:S"] }),
        ],
      }),
    );
    expect(actions.filter((a) => a.type === "claim")).toEqual([
      { type: "claim", issue: 3, role: "builder", pr: null, round: 1 },
    ]);
  });
  it("claims a rebase for an approved PR that conflicts with main, flagged for the prompt", () => {
    const actions = plan(
      snapshot({
        issues: [issue({ number: 3, status: "In Review", labels: ["phase:1", "area:infra"] })],
        prs: [
          pr({
            number: 30,
            issue: 3,
            labels: ["reviewer:approved", "validator:skipped"],
            mergeable: "CONFLICTING",
          }),
        ],
      }),
    );
    expect(actions.filter((a) => a.type === "merge")).toEqual([]);
    expect(actions.filter((a) => a.type === "claim")).toEqual([
      { type: "claim", issue: 3, role: "builder", pr: 30, round: 1, rebase: true },
    ]);
  });
  it("idles when nothing is eligible", () => {
    expect(plan(snapshot())).toEqual([{ type: "idle", reason: "nothing eligible" }]);
  });
});

describe("plan with an approved infra-only PR", () => {
  it("skips the validator and does not claim a validate job in the same iteration, when the repo's skip list names infra", () => {
    const infra = issue({ number: 40, status: "In Review", labels: ["phase:1", "area:infra"] });
    const actions = plan(
      snapshot({
        issues: [infra],
        prs: [pr({ number: 9, issue: 40, labels: ["reviewer:approved"] })],
      }),
      {
        ...defaultRepoConfig(),
        validator: { skipLabels: ["area:infra", "area:db", "area:shared"] },
      },
    );
    expect(actions).toContainEqual({ type: "skip_validator", pr: 9, issue: 40 });
    expect(actions.some((a) => a.type === "claim")).toBe(false);
  });
  it("with the default empty skip list, an infra-only PR still gets a validate claim", () => {
    const infra = issue({ number: 40, status: "In Review", labels: ["phase:1", "area:infra"] });
    const actions = plan(
      snapshot({
        issues: [infra],
        prs: [pr({ number: 9, issue: 40, labels: ["reviewer:approved"] })],
      }),
    );
    expect(actions.some((a) => a.type === "skip_validator")).toBe(false);
    expect(actions.some((a) => a.type === "claim" && a.role === "validator")).toBe(true);
  });
});
