import { describe, expect, it } from "vitest";
import { collectCandidates, EXPANSION_ADVICE, rejectReason } from "./doctor.ts";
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
