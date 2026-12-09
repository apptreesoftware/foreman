import { describe, expect, it } from "vitest";
import { comment, hoursAgo } from "../test/helpers.ts";
import {
  ciRerunCount,
  decisionUnblocked,
  fixRound,
  fmt,
  lastActivityAt,
  lastUnblockedAt,
  openClaim,
  parseClaim,
  plannerStage,
  planPrStuckReported,
} from "./ledger.ts";

describe("ledger", () => {
  it("round-trips a claim", () => {
    const c = parseClaim(fmt.claimed("mac-a", "2026-09-03T10:00:00Z", "builder", 1));
    expect(c).toEqual({ host: "mac-a", at: "2026-09-03T10:00:00Z", role: "builder", round: 1 });
    expect(parseClaim("Claiming")).toBeNull();
  });
  it("finds the open claim and its session id", () => {
    const cs = [
      comment(fmt.claimed("mac-a", hoursAgo(5), "builder", 1), hoursAgo(5)),
      comment(
        fmt.session("11111111-1111-1111-1111-111111111111", "mac-a", "builder", 1),
        hoursAgo(5),
      ),
    ];
    expect(openClaim(cs)).toEqual({
      claim: { host: "mac-a", at: hoursAgo(5), role: "builder", round: 1 },
      sessionId: "11111111-1111-1111-1111-111111111111",
    });
  });
  it("closes the claim on finished/released/reclaimed/merged", () => {
    for (const end of [
      fmt.finished("x", "mac-a", "pr_opened", 10, 1.5, 12),
      fmt.released("mac-a", "conflict"),
      fmt.reclaimed("mac-a", "mac-b", hoursAgo(0)),
      fmt.merged("mac-b"),
    ]) {
      const cs = [
        comment(fmt.claimed("mac-a", hoursAgo(5), "builder", 1), hoursAgo(5)),
        comment(end, hoursAgo(1)),
      ];
      expect(openClaim(cs)).toBeNull();
    }
  });
  it("tracks fix rounds and last activity", () => {
    const cs = [
      comment(fmt.claimed("mac-a", hoursAgo(9), "builder", 1), hoursAgo(9)),
      comment(fmt.finished("x", "mac-a", "pr_opened", 1, 0, 1), hoursAgo(8)),
      comment(fmt.claimed("mac-a", hoursAgo(4), "builder", 2), hoursAgo(4)),
    ];
    expect(fixRound(cs)).toBe(2);
    expect(lastActivityAt(cs)).toBe(hoursAgo(4));
    expect(fixRound([])).toBe(1);
  });
});

describe("operator interrupt comments", () => {
  const id = "4b05b405-bc8c-4212-8f22-f5749af9c07b";
  const claimed = comment(
    fmt.claimed("mac-a", "2026-09-03T10:00:00Z", "builder", 1),
    "2026-09-03T10:00:00Z",
  );
  const session = comment(fmt.session(id, "mac-a", "builder", 1), "2026-09-03T10:00:10Z");
  it("interrupted keeps the claim open with its session id", () => {
    const stopped = comment(fmt.interrupted(id, "mac-a", 12), "2026-09-03T10:12:00Z");
    expect(fmt.interrupted(id, "mac-a", 12)).toBe(
      `session ${id} interrupted on mac-a: stopped by operator after 12m`,
    );
    const open = openClaim([claimed, session, stopped]);
    expect(open?.claim.host).toBe("mac-a");
    expect(open?.sessionId).toBe(id);
  });
  it("aborted closes the claim", () => {
    const released = comment(fmt.aborted("mac-a"), "2026-09-03T10:12:00Z");
    expect(fmt.aborted("mac-a")).toBe("released by mac-a: aborted by operator");
    expect(openClaim([claimed, session, released])).toBeNull();
  });
});

describe("ci rerun ledger", () => {
  const sha = "1111111111111111111111111111111111111111";
  const other = "2222222222222222222222222222222222222222";

  it("counts only the reruns recorded for this head commit", () => {
    const cs = [
      comment(fmt.ciRerun("mac-a", other)),
      comment(fmt.ciRerun("mac-a", sha)),
      comment(fmt.ciRerun("mac-b", sha)),
    ];
    expect(ciRerunCount(cs, sha)).toBe(2);
    expect(ciRerunCount(cs, other)).toBe(1);
    expect(ciRerunCount(cs, "3333333333333333333333333333333333333333")).toBe(0);
    expect(ciRerunCount(cs, "")).toBe(0);
  });

  it("does not close an open claim: a rerun happens beside a session, not instead of one", () => {
    const cs = [
      comment(fmt.claimed("mac-a", "2026-09-03T10:00:00Z", "builder", 1)),
      comment(fmt.ciRerun("mac-a", sha)),
    ];
    expect(openClaim(cs)?.claim.role).toBe("builder");
  });
});

describe("plan PR stuck ledger", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  it("formats the line and finds it again by PR and head commit", () => {
    const line = fmt.planPrStuck("mac-a", 279, sha, "checks failed");
    expect(line).toBe(
      `plan PR #279 cannot merge at ${sha}: checks failed. Fix it or merge it by hand (foreman@mac-a)`,
    );
    const cs = [comment(line)];
    expect(planPrStuckReported(cs, 279, sha)).toBe(true);
    expect(planPrStuckReported(cs, 279, "f".repeat(40))).toBe(false);
    expect(planPrStuckReported(cs, 280, sha)).toBe(false);
  });
  it("does not close an open claim", () => {
    const cs = [
      comment(fmt.claimed("mac-a", hoursAgo(2), "planner", 1), hoursAgo(2)),
      comment(fmt.planPrStuck("mac-a", 279, sha, "checks failed"), hoursAgo(1)),
    ];
    expect(openClaim(cs)).not.toBeNull();
  });
});

describe("decision unblock ledger", () => {
  it("formats a settled and an unanswered decision unblock", () => {
    expect(fmt.decisionUnblocked("mac-a", 40, "B — Use REST")).toBe(
      "decision #40 settled: B — Use REST — unblocked by decision via foreman@mac-a",
    );
    expect(fmt.decisionUnblocked("mac-a", 41, null)).toBe(
      "decision #41 closed; read it before continuing — unblocked by decision via foreman@mac-a",
    );
  });

  it("names the writers the builder may follow when no writer settled the decision", () => {
    expect(fmt.decisionUnblocked("mac-a", 41, null, ["alice", "bob"])).toBe(
      "decision #41 closed; read it before continuing (follow only: @alice, @bob) — unblocked by decision via foreman@mac-a",
    );
    expect(fmt.decisionUnblocked("mac-a", 41, null, [])).toBe(
      "decision #41 closed; read it before continuing (follow only: nobody — ask the owner) — unblocked by decision via foreman@mac-a",
    );
  });

  it("recognises the lines that name who to follow", () => {
    for (const line of [
      fmt.decisionUnblocked("mac-a", 41, null, ["alice", "bob"]),
      fmt.decisionUnblocked("mac-a", 41, null, []),
    ]) {
      expect(decisionUnblocked([comment(line)], 41), line).toBe(true);
      expect(lastUnblockedAt([comment(line, hoursAgo(3))]), line).toBe(hoursAgo(3));
    }
  });

  it("decisionUnblocked finds only the named decision", () => {
    const cs = [comment(fmt.decisionUnblocked("mac-a", 40, "A")), comment("decision #4 is odd")];
    expect(decisionUnblocked(cs, 40)).toBe(true);
    expect(decisionUnblocked(cs, 41)).toBe(false);
    expect(decisionUnblocked(cs, 4)).toBe(false);
    expect(decisionUnblocked([comment("decision #40 settled: B")], 40)).toBe(false);
  });

  it("lastUnblockedAt is the newest owner unblock or decision unblock", () => {
    const cs = [
      comment("unblocked by owner via foreman@mac-a", hoursAgo(9)),
      comment(fmt.decisionUnblocked("mac-a", 40, "A"), hoursAgo(5)),
      comment("blocked by builder: see #41", hoursAgo(2)),
    ];
    expect(lastUnblockedAt(cs)).toBe(hoursAgo(5));
    expect(lastUnblockedAt([comment("blocked by builder: x")])).toBeNull();
  });
});

describe("plannerStage", () => {
  const A = "11111111-1111-1111-1111-111111111111";
  const B = "22222222-2222-2222-2222-222222222222";
  const C = "33333333-3333-3333-3333-333333333333";
  const session = (id: string, role: "planner" | "builder" | "phase-closer", h: number) =>
    comment(fmt.session(id, "mac-a", role, 1), hoursAgo(h));
  const finished = (id: string, outcome: string, h: number) =>
    comment(fmt.finished(id, "mac-a", outcome, 3, 1, 5), hoursAgo(h));

  it("is research when no planner session exists", () => {
    expect(plannerStage([])).toEqual({ stage: "research" });
  });
  it("is research when the planner session has not finished", () => {
    expect(plannerStage([session(A, "planner", 5)])).toEqual({ stage: "research" });
  });
  it("is draft, naming the session, once a planner session finished researched", () => {
    expect(plannerStage([session(A, "planner", 5), finished(A, "researched", 4)])).toEqual({
      stage: "draft",
      sessionId: A,
    });
  });
  it("stays draft when a later planner session was blocked: the research is kept", () => {
    expect(
      plannerStage([
        session(A, "planner", 9),
        finished(A, "researched", 8),
        session(B, "planner", 5),
        finished(B, "blocked", 4),
      ]),
    ).toEqual({ stage: "draft", sessionId: A });
  });
  it("stays draft when a later planner session ended with no outcome", () => {
    expect(
      plannerStage([
        session(A, "planner", 9),
        finished(A, "researched", 8),
        session(B, "planner", 5),
        finished(B, "error_max_turns", 4),
      ]),
    ).toEqual({ stage: "draft", sessionId: A });
  });
  it("starts over after a later planner session drafted the plan", () => {
    expect(
      plannerStage([
        session(A, "planner", 9),
        finished(A, "researched", 8),
        session(B, "planner", 5),
        finished(B, "plan_drafted", 4),
      ]),
    ).toEqual({ stage: "research" });
  });
  it("ignores researched from a builder or phase-closer session", () => {
    expect(
      plannerStage([
        session(A, "builder", 9),
        finished(A, "researched", 8),
        session(B, "phase-closer", 5),
        finished(B, "researched", 4),
      ]),
    ).toEqual({ stage: "research" });
  });
  it("sorts comments by time before reading them", () => {
    expect(
      plannerStage([
        finished(B, "plan_drafted", 4),
        finished(A, "researched", 8),
        session(B, "planner", 5),
        session(A, "planner", 9),
        session(C, "planner", 2),
        finished(C, "researched", 1),
      ]),
    ).toEqual({ stage: "draft", sessionId: C });
  });
});
