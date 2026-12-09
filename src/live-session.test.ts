import { describe, expect, it } from "vitest";
import { fmt } from "./ledger.ts";
import { ledgerSessionIds, liveSessionPids } from "./live-session.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const c = (body: string) => ({ author: "foreman", body, createdAt: "2026-12-01T00:00:00Z" });

describe("ledgerSessionIds", () => {
  it("lists every session id the ledger names, once each, in order", () => {
    const ids = ledgerSessionIds([
      c(fmt.claimed("mac-a", "2026-12-01T00:00:00Z", "builder", 1)),
      c(fmt.session(A, "mac-a", "builder", 1)),
      c(fmt.session(B, "mac-a", "builder", 2)),
      c(fmt.session(A, "mac-a", "builder", 3)),
      c("session not-an-id on mac-a role=builder attempt=1"),
    ]);
    expect(ids).toEqual([A, B]);
  });
  it("is empty when no session was ever recorded", () => {
    expect(ledgerSessionIds([c("hello")])).toEqual([]);
  });
});

describe("liveSessionPids", () => {
  const ps = [
    `  101 claude -p --model opus --session-id ${A} --output-format stream-json`,
    `  102 /usr/local/bin/claude -p --resume ${B} --output-format stream-json`,
    "  103 claude -p --session-id 33333333-3333-4333-8333-333333333333",
    `  104 tail -f /tmp/${A}.log`,
    `45678 node /x/claude.js --resume ${A}`,
  ].join("\n");
  it("names the claude processes carrying one of the ids, by --session-id or --resume", () => {
    expect(liveSessionPids(ps, [A, B])).toEqual([101, 102, 45678]);
  });
  it("ignores a claude process for another id and a non-claude line naming the id", () => {
    expect(liveSessionPids(ps, [A])).toEqual([101, 45678]);
    expect(liveSessionPids(ps, [])).toEqual([]);
  });
});
