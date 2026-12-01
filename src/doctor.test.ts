import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  classify,
  collectCandidates,
  deniedCommandsFromTranscript,
  doctorPrompt,
  EXPANSION_ADVICE,
  matchingRule,
  rejectReason,
  replayCandidates,
  scanBashCalls,
  stubNames,
  suggestAllow,
  writeStubs,
} from "./doctor.ts";
import { realExec } from "./exec.ts";
import { defaultRepoConfig } from "./repo-config.ts";

const repo = (over: Partial<ReturnType<typeof defaultRepoConfig>> = {}) => ({
  ...defaultRepoConfig(),
  ...over,
});

describe("rejectReason", () => {
  it("accepts a plain command", () => {
    expect(rejectReason("acme list data --app x")).toBeNull();
    expect(rejectReason("grep 'foo$' file")).toBeNull();
  });
  it("rejects shell expansion of every spelling", () => {
    for (const c of ["echo $APP", "echo ${APP}", "echo $(date)", "echo `date`", "kill $!"])
      expect(rejectReason(c)).toBe(EXPANSION_ADVICE);
  });
  it("rejects an absolute path and an empty command", () => {
    expect(rejectReason("/usr/bin/acme")).toMatch(/absolute path/);
    expect(rejectReason("   ")).toBe("empty command");
  });
});

describe("collectCandidates", () => {
  it("declared, then setup, then checks, then replay; deduplicated, first source wins", () => {
    const r = collectCandidates(
      repo({ doctor: { commands: ["acme lint", "yarn test"], replaySessions: 20 } }),
      [{ command: "yarn test", source: "replay 9c2a0000 #611" }],
    );
    expect(r.candidates).toEqual([
      { command: "acme lint", source: "declared" },
      { command: "yarn test", source: "declared" },
      { command: "pnpm install", source: "setup" },
      { command: "pnpm lint", source: "checks" },
      { command: "pnpm typecheck", source: "checks" },
      { command: "pnpm test", source: "checks" },
    ]);
    expect(r.rejected).toEqual([]);
  });
  it("a null setup contributes nothing", () => {
    const r = collectCandidates(repo({ setup: null, checks: ["true"] }));
    expect(r.candidates).toEqual([{ command: "true", source: "checks" }]);
  });
  it("rejected candidates are reported with their reason and never listed as candidates", () => {
    const r = collectCandidates(
      repo({ doctor: { commands: ["acme list --app $APP", "/bin/acme"], replaySessions: 20 } }),
    );
    expect(r.candidates.map((c) => c.command)).not.toContain("acme list --app $APP");
    expect(r.rejected).toEqual([
      { command: "acme list --app $APP", source: "declared", reason: EXPANSION_ADVICE },
      {
        command: "/bin/acme",
        source: "declared",
        reason: expect.stringMatching(/absolute path/),
      },
    ]);
  });
});

const DENIAL =
  "Permission to use Bash has been denied because Claude Code is running in don't ask mode. IMPORTANT: …";
const toolUse = (id: string, command: string, name = "Bash") =>
  JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name, input: { command } }] },
  });
const toolResult = (id: string, content: unknown, isError = false) =>
  JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content }] },
  });

describe("scanBashCalls", () => {
  it("pairs each Bash tool_use with its result, in call order, string or array content", () => {
    const lines = [
      toolUse("t1", "yarn test"),
      toolResult("t1", DENIAL, true),
      toolUse("t2", "ls"),
      toolResult("t2", [{ type: "text", text: "a\nb" }]),
      toolUse("t3", "cat x"),
      toolResult("t3", [{ type: "text", text: DENIAL }], true),
      toolUse("t4", "/x", "Read"),
      "not json",
      "",
    ];
    expect(scanBashCalls(lines)).toEqual([
      { command: "yarn test", denied: true },
      { command: "ls", denied: false },
      { command: "cat x", denied: true },
    ]);
  });
  it("a tool_use with no result (session killed) is left out", () => {
    expect(scanBashCalls([toolUse("t1", "yarn test")])).toEqual([]);
  });
});

describe("deniedCommandsFromTranscript", () => {
  it("returns the denied commands once each, in order", () => {
    const text = [
      toolUse("t1", "yarn test"),
      toolResult("t1", DENIAL, true),
      toolUse("t2", "ls"),
      toolResult("t2", "ok"),
      toolUse("t3", "yarn test"),
      toolResult("t3", DENIAL, true),
    ].join("\n");
    expect(deniedCommandsFromTranscript(text)).toEqual(["yarn test"]);
  });
});

describe("replayCandidates", () => {
  const session = (over: Partial<import("./sessions.ts").SessionLogEntry>) => ({
    t: "2026-11-30T00:00:00.000Z",
    host: "mac-a",
    role: "builder",
    issue: 611,
    sessionId: "9c2a0000-0000-0000-0000-000000000000",
    attempt: 1,
    costUsd: 0,
    outcome: "blocked",
    model: "x",
    turns: 1,
    durationMinutes: 1,
    denials: 1,
    subtype: "success",
    ...over,
  });
  it("reads the most recent sessions with denials, skips missing transcripts and doctor runs", () => {
    const transcripts: Record<string, string> = {
      "611/9c2a0000-0000-0000-0000-000000000000": [
        toolUse("t1", "yarn test"),
        toolResult("t1", DENIAL, true),
      ].join("\n"),
    };
    const sessions = [
      session({}),
      session({ issue: 612, sessionId: "missing", t: "2026-11-30T01:00:00.000Z" }),
      session({ issue: 0, sessionId: "doc", role: "doctor", t: "2026-11-30T02:00:00.000Z" }),
      session({ issue: 613, sessionId: "clean", denials: 0, t: "2026-11-30T03:00:00.000Z" }),
    ];
    const read = (issue: number, id: string) => transcripts[`${issue}/${id}`] ?? null;
    expect(replayCandidates(sessions, 20, read)).toEqual([
      { command: "yarn test", source: "replay 9c2a0000 #611" },
    ]);
    expect(replayCandidates(sessions, 0, read)).toEqual([]);
  });
  it("limit counts sessions, newest first", () => {
    const read = () => [toolUse("t1", "x"), toolResult("t1", DENIAL, true)].join("\n");
    const sessions = [
      session({ issue: 1, sessionId: "a", t: "2026-11-30T00:00:00.000Z" }),
      session({ issue: 2, sessionId: "b", t: "2026-11-30T01:00:00.000Z" }),
    ];
    expect(replayCandidates(sessions, 1, read)).toEqual([{ command: "x", source: "replay b #2" }]);
  });
});

describe("stubNames", () => {
  it("one name per distinct command word, at every command position, shells excluded", () => {
    const names = stubNames([
      { command: "acme list data --app x", source: "declared" },
      { command: "acme validate config/", source: "declared" },
      {
        command: "yarn install --frozen-lockfile && { [ -f ../.env ] && cp ../.env .env; true; }",
        source: "setup",
      },
      { command: "sh tools/validate.sh", source: "declared" },
      { command: "bash -c true | tee out", source: "declared" },
    ]);
    expect(names).toEqual(["acme", "cp", "tee", "true", "yarn"]);
  });
});

describe("writeStubs", () => {
  it("writes an executable per name that prints and exits 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tt-stubs-"));
    writeStubs(dir, ["acme", "yarn"]);
    expect(statSync(join(dir, "acme")).mode & 0o111).not.toBe(0);
    expect(readFileSync(join(dir, "yarn"), "utf8")).toMatch(/^#!\/bin\/sh\n/);
    const r = await realExec(join(dir, "acme"), ["publish", "--app", "x"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("doctor-stub:");
    expect(r.stdout).toContain("publish --app x");
  });
});

describe("doctorPrompt", () => {
  it("numbers the commands and forbids rewording", () => {
    const p = doctorPrompt([
      { command: "acme lint", source: "declared" },
      { command: "yarn test", source: "checks" },
    ]);
    expect(p).toContain("1. acme lint\n2. yarn test");
    expect(p).toMatch(/exactly as written/);
    expect(p).toMatch(/one Bash call per command/);
  });
});

describe("classify", () => {
  it("allowed, denied, untested, and unexpected calls the model invented", () => {
    const candidates = [
      { command: "acme lint", source: "declared" },
      { command: "yarn test", source: "checks" },
      { command: "sh tools/validate.sh", source: "declared" },
    ];
    const lines = [
      toolUse("t1", "acme lint"),
      toolResult("t1", "doctor-stub: acme lint"),
      toolUse("t2", "yarn test"),
      toolResult("t2", DENIAL, true),
      toolUse("t3", "cd tools && sh validate.sh"),
      toolResult("t3", "no such file", true),
    ];
    const r = classify(candidates, lines);
    expect(r.results).toEqual([
      { command: "acme lint", source: "declared", verdict: "allowed" },
      { command: "yarn test", source: "checks", verdict: "denied" },
      { command: "sh tools/validate.sh", source: "declared", verdict: "untested" },
    ]);
    expect(r.unexpected).toEqual(["cd tools && sh validate.sh"]);
  });
  it("an ordinary tool error is allowed: the rule let it run", () => {
    const r = classify(
      [{ command: "sh tools/x.sh", source: "declared" }],
      [
        toolUse("t1", "sh tools/x.sh"),
        toolResult("t1", "sh: tools/x.sh: No such file or directory", true),
      ],
    );
    expect(r.results[0]?.verdict).toBe("allowed");
  });
});

describe("suggestAllow", () => {
  it("two-word prefix with a wildcard tail; shorter commands get an exact-or-longer rule", () => {
    expect(suggestAllow("acme list data --app x")).toBe("Bash(acme list *)");
    expect(suggestAllow("yarn compile")).toBe("Bash(yarn compile*)");
    expect(suggestAllow("uuidgen")).toBe("Bash(uuidgen*)");
    expect(suggestAllow("sh tools/validate.sh")).toBe("Bash(sh tools/validate.sh*)");
  });
});

describe("matchingRule", () => {
  const rules = [
    "Bash(gh pr merge*)",
    "Bash(git push origin main*)",
    "Bash(acme use *)",
    "Bash(npm:*)",
    "Bash(pwd)",
    "Read(~/.ssh/**)",
  ];
  it("prefix with space, prefix without, colon form, exact", () => {
    expect(matchingRule("gh pr merge 5", rules)).toBe("Bash(gh pr merge*)");
    expect(matchingRule("gh pr merged", rules)).toBe("Bash(gh pr merge*)");
    expect(matchingRule("acme use prod", rules)).toBe("Bash(acme use *)");
    expect(matchingRule("acme use", rules)).toBe("Bash(acme use *)");
    expect(matchingRule("acme user", rules)).toBeNull();
    expect(matchingRule("npm test", rules)).toBe("Bash(npm:*)");
    expect(matchingRule("pwd", rules)).toBe("Bash(pwd)");
    expect(matchingRule("pwd -P", rules)).toBeNull();
    expect(matchingRule("cat ~/.ssh/id", rules)).toBeNull();
  });
});
