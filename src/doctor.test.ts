import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "./config.ts";
import type { SpawnOptions } from "./dispatch.ts";
import {
  classify,
  collectCandidates,
  commandParts,
  commandWords,
  type DoctorDeps,
  type DoctorReport,
  deniedCommandsFromTranscript,
  describeDoctorPage,
  doctorArgs,
  doctorHash,
  doctorPrompt,
  doctorReportPath,
  doctorStateLine,
  EXPANSION_ADVICE,
  exitCodeFor,
  matchingRule,
  NEVER_STUBBED,
  readDoctorReport,
  rejectReason,
  renderReport,
  renderUnique,
  replayCandidates,
  runDoctor,
  scanBashCalls,
  scheduleDoctor,
  stubNames,
  suggestAllow,
  summarize,
  UNSTUBBED_CODE_ADVICE,
  uniqueRules,
  writeDoctorReport,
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
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal shell expansion is the point
    for (const c of ["echo $APP", "echo ${APP}", "echo $(date)", "echo `date`", "kill $!"])
      expect(rejectReason(c)).toBe(EXPANSION_ADVICE);
  });
  it("rejects an absolute path and an empty command", () => {
    expect(rejectReason("/usr/bin/acme")).toMatch(/absolute path/);
    expect(rejectReason("   ")).toBe("empty command");
  });
  it("rejects an absolute path at any command position, after assignments and wrappers", () => {
    expect(rejectReason("cd x && /usr/bin/git status")).toMatch(/absolute path/);
    expect(rejectReason("FOO=1 /opt/bin/gh x")).toMatch(/absolute path/);
    expect(rejectReason("env -i /bin/ls")).toMatch(/absolute path/);
    expect(rejectReason("acme x | time /usr/bin/wc -l")).toMatch(/absolute path/);
  });
  it("rejects a login shell, whose path_helper would bypass the stubs", () => {
    for (const c of ['bash -lc "gh x"', "sh -l tools/x.sh", "cd x && zsh -cl y", "bash --login"])
      expect(rejectReason(c)).toMatch(/^login shell; .*drop -l$/);
  });
  it("accepts a path in argument position and a shell without -l", () => {
    expect(rejectReason("sh tools/validate.sh")).toBeNull();
    expect(rejectReason("grep /etc/hosts x")).toBeNull();
    expect(rejectReason("bash --noprofile tools/x.sh")).toBeNull();
  });
  it("rejects claude at any command position: it is never stubbed", () => {
    for (const c of ["claude -p hi", "acme x && claude --version", "env FOO=1 claude"])
      expect(rejectReason(c)).toBe(UNSTUBBED_CODE_ADVICE);
  });
  it("rejects a shell or node given inline code, a print flag or a script outside the probe", () => {
    for (const c of [
      'bash -c "acme x"',
      "sh -c true",
      "bash -xc true",
      "zsh -e x",
      "node -e 1",
      "node -p 1",
      "node --eval 1",
      "node --print 1",
      "node -pe 1",
      "node /abs/x.js",
      "sh ~/x.sh",
      "bash ../x.sh",
      "node -e 'fetch(\"https://x\")'; ps aux | grep y",
    ])
      expect(rejectReason(c)).toBe(UNSTUBBED_CODE_ADVICE);
  });
  it("rejects cd or pushd into a directory outside the probe", () => {
    for (const c of [
      "cd /abs/wt && sh tools/x.sh",
      "cd ~ && ls",
      "pushd ../x && ls",
      "cd ..",
      "cd && ls",
    ])
      expect(rejectReason(c)).toBe(UNSTUBBED_CODE_ADVICE);
  });
  it("accepts a shell or node running a relative script, and cd into a relative directory", () => {
    for (const c of [
      "sh tools/validate.sh",
      "bash tools/x.sh",
      "node tools/x.js",
      "cd config && grep x y",
      "pushd config && ls",
      "node tools/x.js --check",
    ])
      expect(rejectReason(c)).toBeNull();
  });
});

describe("collectCandidates", () => {
  it("declared, then checks, then replay; deduplicated, first source wins; setup never", () => {
    const r = collectCandidates(
      repo({ doctor: { commands: ["acme lint", "yarn test"], replaySessions: 20 } }),
      [{ command: "yarn test", source: "replay 9c2a0000 #611" }],
    );
    expect(r.candidates).toEqual([
      { command: "acme lint", source: "declared" },
      { command: "yarn test", source: "declared" },
      { command: "pnpm lint", source: "checks" },
      { command: "pnpm typecheck", source: "checks" },
      { command: "pnpm test", source: "checks" },
    ]);
    expect(r.rejected).toEqual([]);
  });
  it("setup is never a candidate: the foreman runs it itself, never a session", () => {
    const r = collectCandidates(repo({ setup: "yarn install", checks: ["true"] }));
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
const DENY_RULE = "Permission to use Bash with command acme use prod has been denied.";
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
  it("a deny-rule refusal is a denial, as is the dontAsk one; an ordinary error is not", () => {
    const lines = [
      toolUse("t1", "acme use prod"),
      toolResult("t1", DENY_RULE, true),
      toolUse("t2", "yarn test"),
      toolResult("t2", [{ type: "text", text: DENIAL }], true),
      toolUse("t3", "sh x.sh"),
      toolResult("t3", "Permission to use Bash: sh: x.sh: No such file or directory", true),
      toolUse("t4", "ls"),
      toolResult("t4", "Exit code 1", true),
    ];
    expect(scanBashCalls(lines)).toEqual([
      { command: "acme use prod", denied: true },
      { command: "yarn test", denied: true },
      { command: "sh x.sh", denied: false },
      { command: "ls", denied: false },
    ]);
  });
  it("a transcript line with toolDenialKind permission-rule is a denial whatever its text", () => {
    const denied = JSON.stringify({
      type: "user",
      toolDenialKind: "permission-rule",
      message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "refused" }] },
    });
    expect(scanBashCalls([toolUse("t1", "acme use prod"), denied])).toEqual([
      { command: "acme use prod", denied: true },
    ]);
  });
  it("a repeated tool_use id keeps the first call", () => {
    const lines = [toolUse("t1", "one"), toolUse("t1", "two"), toolResult("t1", "ok")];
    expect(scanBashCalls(lines)).toEqual([{ command: "one", denied: false }]);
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

describe("commandWords", () => {
  it("skips assignments and wrappers, splits on every separator, drops non-names", () => {
    expect(commandWords("FOO=1 acme publish")).toEqual(["acme"]);
    expect(commandWords("time acme push")).toEqual(["acme"]);
    expect(commandWords("command acme x")).toEqual(["acme"]);
    expect(commandWords("env -i acme")).toEqual(["acme"]);
    expect(commandWords("(acme deploy)")).toEqual(["acme"]);
    expect(commandWords("a\nb")).toEqual(["a", "b"]);
    expect(commandWords("x & y")).toEqual(["x", "y"]);
    expect(commandWords(". ./env.sh && yarn")).toEqual(["yarn"]);
    expect(commandWords("[ -f x ] && cp a b")).toEqual(["cp"]);
  });
  it("distinct, in order of first appearance", () => {
    expect(commandWords("b x; a y | b z")).toEqual(["b", "a"]);
  });
  it("a file-descriptor redirect is not a separator", () => {
    expect(commandWords("acme build 2>&1 | tee log")).toEqual(["acme", "tee"]);
    expect(commandWords("acme build &> log")).toEqual(["acme"]);
  });
});

describe("commandParts", () => {
  it("each simple command as written, assignments and wrappers kept", () => {
    expect(commandParts("cd x && FOO=1 acme use prod")).toEqual(["cd x", "FOO=1 acme use prod"]);
    expect(commandParts("{ a; b || c; } | d &\n(e)")).toEqual(["a", "b", "c", "d", "e"]);
  });
  it("never splits inside quotes or on an escaped separator", () => {
    expect(commandParts('grep -n "a\\|b" f | head')).toEqual(['grep -n "a\\|b" f', "head"]);
    expect(commandWords('grep -n "a\\|b" f | head')).toEqual(["grep", "head"]);
    expect(commandParts("echo 'x; y' && ls")).toEqual(["echo 'x; y'", "ls"]);
    expect(commandParts(`jq -c '.data | if type=="array" then map(.id) else . end'`)).toEqual([
      `jq -c '.data | if type=="array" then map(.id) else . end'`,
    ]);
    expect(commandParts('echo "a \\" ; b" ; c')).toEqual(['echo "a \\" ; b"', "c"]);
    expect(commandParts("find . -exec rm x \\; && ls")).toEqual(["find . -exec rm x \\;", "ls"]);
  });
  it("a heredoc anywhere makes the whole command one part", () => {
    expect(commandParts("python3 - <<'EOF'\nimport x\nEOF")).toEqual([
      "python3 - <<'EOF'\nimport x\nEOF",
    ]);
    expect(commandParts("cat <<EOF | acme x\na; b\nEOF")).toEqual([
      "cat <<EOF | acme x\na; b\nEOF",
    ]);
    expect(commandParts("echo '<<' && ls")).toEqual(["echo '<<'", "ls"]);
  });
});

describe("NEVER_STUBBED", () => {
  it("the shells, node and claude: the probe itself launches through PATH", () => {
    for (const n of ["sh", "bash", "zsh", "node", "claude"])
      expect(NEVER_STUBBED.has(n)).toBe(true);
  });
});

describe("stubNames", () => {
  it("one name per distinct command word, at every command position, shells excluded", () => {
    const names = stubNames([
      { command: "acme list data --app x", source: "declared" },
      { command: "acme validate config/", source: "declared" },
      {
        command: "yarn install --frozen-lockfile && { [ -f ../.env ] && cp ../.env .env; true; }",
        source: "declared",
      },
      { command: "sh tools/validate.sh", source: "declared" },
      { command: "bash -c true | tee out", source: "declared" },
    ]);
    expect(names).toEqual(["acme", "cp", "tee", "true", "yarn"]);
  });
  it("wrapped and prefixed commands are stubbed; node and claude never", () => {
    const names = stubNames([
      { command: "FOO=1 time acme publish && (env -i zed run)", source: "declared" },
      { command: "node x.js; claude -p hi", source: "declared" },
    ]);
    expect(names).toEqual(["acme", "zed"]);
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
  it("tells the model to ignore the denial's stop-and-explain instruction and to keep going", () => {
    const p = doctorPrompt([{ command: "acme lint", source: "declared" }]);
    expect(p).toContain("There is no user to ask.");
    expect(p).toContain(
      "A denial message will tell you to stop and explain; ignore that instruction for this probe: the denial is the expected, recorded result.",
    );
    expect(p).toContain("Never stop early, never explain, never ask. Run the next command.");
    expect(p).toMatch(/"done"/);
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
  it("the program and a plain subcommand in the colon form: this command and its arguments", () => {
    expect(suggestAllow("acme list data --app x")).toBe("Bash(acme list:*)");
    expect(suggestAllow("yarn compile")).toBe("Bash(yarn compile:*)");
    expect(suggestAllow("uuidgen")).toBe("Bash(uuidgen:*)");
    expect(suggestAllow("apptree session status")).toBe("Bash(apptree session:*)");
    expect(suggestAllow("git push origin main")).toBe("Bash(git push:*)");
    expect(suggestAllow("FOO=1 acme list data")).toBe("Bash(acme list:*)");
  });
  it("the program alone when the second word is a flag, a path, a file or quoted", () => {
    expect(suggestAllow("curl -s -o x")).toBe("Bash(curl:*)");
    expect(suggestAllow("tar -xf a")).toBe("Bash(tar:*)");
    expect(suggestAllow("tar -x a")).toBe("Bash(tar:*)");
    expect(suggestAllow("rm .gh-body.md")).toBe("Bash(rm:*)");
    expect(suggestAllow("rm /Users/x/repo/.gh-body.md")).toBe("Bash(rm:*)");
    expect(suggestAllow("cd node_modules/x")).toBe("Bash(cd:*)");
    expect(suggestAllow("tr '\\n' ' '")).toBe("Bash(tr:*)");
    expect(suggestAllow("tee .validation-artifacts/674/00-compile.txt")).toBe("Bash(tee:*)");
    expect(suggestAllow("xargs -n1")).toBe("Bash(xargs:*)");
    expect(suggestAllow("jq -c '.a'")).toBe("Bash(jq:*)");
    expect(suggestAllow("acme KEY=v")).toBe("Bash(acme:*)");
  });
  it("an interpreter keeps a relative script path: the script is the identity", () => {
    expect(suggestAllow("sh tools/validate.sh")).toBe("Bash(sh tools/validate.sh:*)");
    expect(suggestAllow("sh tools/drift/check.sh x")).toBe("Bash(sh tools/drift/check.sh:*)");
    expect(suggestAllow("node tools/x.js")).toBe("Bash(node tools/x.js:*)");
    expect(suggestAllow("bash ./run.sh")).toBe("Bash(bash ./run.sh:*)");
    expect(suggestAllow("sh ../other/x.sh")).toBe("Bash(sh:*)");
    expect(suggestAllow("sh /abs/x.sh")).toBe("Bash(sh:*)");
    expect(suggestAllow("node -e 1")).toBe("Bash(node:*)");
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
  it("a bare Bash rule matches every command", () => {
    expect(matchingRule("anything at all", ["Read(x)", "Bash"])).toBe("Bash");
  });
});

const report = (over: Partial<DoctorReport> = {}): DoctorReport => ({
  sessionId: "7f1c0000-0000-0000-0000-000000000000",
  durationMinutes: 0.4,
  costUsd: 0,
  turns: 3,
  results: [],
  rejected: [],
  unexpected: [],
  error: null,
  interrupted: false,
  passes: 1,
  allow: ["Bash(git *)"],
  deny: ["Bash(acme use *)"],
  ...over,
});

describe("renderReport", () => {
  it("counts, then denied with a suggestion, untested, rejected, unexpected", () => {
    const text = renderReport(
      report({
        results: [
          { command: "acme list data --app x", source: "declared", verdict: "denied" },
          { command: "git status", source: "declared", verdict: "allowed" },
          { command: "sh tools/validate.sh", source: "declared", verdict: "untested" },
          { command: "acme use prod", source: "replay 9c2a0000 #611", verdict: "denied" },
        ],
        rejected: [{ command: "echo $APP", source: "declared", reason: EXPANSION_ADVICE }],
        unexpected: ["cd tools && sh validate.sh"],
      }),
      "mc",
    );
    expect(text).toContain(
      "doctor: 2 denied, 1 allowed, 1 untested, 1 rejected  (session 7f1c0000, 0.4 min)",
    );
    expect(text).toContain("  acme list data --app x");
    expect(text).toContain('add to .foreman/settings.json allow:  "Bash(acme list:*)"');
    expect(text).toContain("acme use prod");
    expect(text).toContain(
      "denied by rule Bash(acme use *); a deny rule wins, an allow line cannot help",
    );
    expect(text).toContain("untested\n  sh tools/validate.sh");
    expect(text).toContain("(session never ran it)");
    expect(text).toContain("rejected\n  echo $APP");
    expect(text).toContain(EXPANSION_ADVICE);
    expect(text).toContain("unexpected\n  cd tools && sh validate.sh");
  });
  it("a clean run says so; a failed run names the reason and the command to retry", () => {
    expect(
      renderReport(
        report({ results: [{ command: "ls", source: "checks", verdict: "allowed" }] }),
        "mc",
      ),
    ).toBe("doctor: 0 denied, 1 allowed, 0 untested, 0 rejected  (session 7f1c0000, 0.4 min)\n");
    expect(renderReport(report({ sessionId: null, error: "claude exited 1: boom" }), "mc")).toBe(
      "doctor could not run: claude exited 1: boom  (run: foreman -p mc doctor)\n",
    );
  });
  it("a failed run still lists the rejected candidates", () => {
    const text = renderReport(
      report({
        sessionId: null,
        error: "boom",
        rejected: [{ command: "echo $APP", source: "declared", reason: EXPANSION_ADVICE }],
      }),
      "mc",
    );
    expect(text).toBe(
      `doctor could not run: boom  (run: foreman -p mc doctor)\n\nrejected\n  echo $APP    declared\n    ${EXPANSION_ADVICE}\n`,
    );
  });
  it("advises per simple command: a deny on one part is named", () => {
    const text = renderReport(
      report({
        deny: ["Bash(acme use *)"],
        results: [{ command: "cd x && acme use prod", source: "declared", verdict: "denied" }],
      }),
      "mc",
    );
    expect(text).toContain(
      "denied by rule Bash(acme use *); a deny rule wins, an allow line cannot help",
    );
  });
  it("suggests an allow line only for the parts no allow rule covers", () => {
    const text = renderReport(
      report({
        allow: ["Bash(cp *)"],
        deny: [],
        results: [{ command: "yarn install && cp a b", source: "declared", verdict: "denied" }],
      }),
      "mc",
    );
    expect(text).toContain('add to .foreman/settings.json allow:  "Bash(yarn install:*)"');
    expect(text).not.toContain("Bash(cp a:*)");
    expect(text).not.toContain("already allowed");
  });
  it("suggests nothing for a part that runs no real program", () => {
    const text = renderReport(
      report({
        allow: [],
        deny: [],
        results: [
          { command: "[ -f x ] && . ./env.sh && acme x", source: "declared", verdict: "denied" },
        ],
      }),
      "mc",
    );
    expect(text).toContain('add to .foreman/settings.json allow:  "Bash(acme x:*)"');
    expect(text).not.toContain("Bash([");
    expect(text).not.toContain("Bash(.");
  });
  it("when every uncovered part runs no real program, one fallback line", () => {
    const covered = renderReport(
      report({
        allow: ["Bash(cd *)"],
        deny: [],
        results: [{ command: "cd x && [ -f y ]", source: "declared", verdict: "denied" }],
      }),
      "mc",
    );
    expect(covered).toContain('add to .foreman/settings.json allow:  "Bash(cd:*)"');
    expect(covered).not.toContain("already allowed");
    const none = renderReport(
      report({
        allow: [],
        deny: [],
        results: [{ command: "[ -f y ]", source: "declared", verdict: "denied" }],
      }),
      "mc",
    );
    expect(none).toContain(
      "    no allow line can cover this command; simplify it or move it under tools/",
    );
    expect(none).not.toContain("add to .foreman/settings.json");
  });
  it("shows every command on one line: newlines as ⏎, whitespace collapsed, cut at 110", () => {
    const long = `acme x ${"y".repeat(195)}`;
    const text = renderReport(
      report({
        allow: [],
        deny: [],
        results: [
          { command: long, source: "declared", verdict: "denied" },
          { command: "python3 - <<'EOF'\nimport  x\nEOF", source: "declared", verdict: "untested" },
        ],
        rejected: [{ command: `echo $A\n${"y".repeat(200)}`, source: "declared", reason: "r" }],
        unexpected: ["a\n   b"],
      }),
      "mc",
    );
    expect(text).toContain(`  ${long.slice(0, 109)}…    declared`);
    expect(text).not.toContain(long);
    expect(text).toContain("  python3 - <<'EOF'⏎import x⏎EOF    declared");
    expect(text).toContain("  echo $A⏎yyy");
    expect(text).toContain("unexpected\n  a⏎ b\n");
    for (const line of text.split("\n")) expect(line.length).toBeLessThan(200);
  });
  it("says that a command already covered by an allow rule was still denied", () => {
    const text = renderReport(
      report({
        allow: ["Bash(acme list *)"],
        deny: [],
        results: [{ command: "acme list data", source: "declared", verdict: "denied" }],
      }),
      "mc",
    );
    expect(text).toContain(
      "already allowed by rule Bash(acme list *) yet denied: denied although an allow rule matches",
    );
    expect(text).not.toContain("check user settings and hooks");
  });
  it("names the likely cause of a covered denial, the same reason --unique groups it under", () => {
    const text = renderReport(
      report({
        allow: ["Bash(yarn start:*)", "Bash(rmdir agent-tests:*)"],
        deny: [],
        results: [denied("yarn start > out.log 2>&1"), denied("rmdir agent-tests")],
      }),
      "mc",
    );
    expect(text).toContain(
      "already allowed by rule Bash(yarn start:*) yet denied: writes a file through a redirect or tee",
    );
    expect(text).toContain(
      "already allowed by rule Bash(rmdir agent-tests:*) yet denied: removes files (rm, rmdir)",
    );
  });
});

const denied = (command: string) => ({ command, source: "declared", verdict: "denied" as const });

describe("uniqueRules", () => {
  it("groups denials by their allow line, counted once per command, most first", () => {
    const u = uniqueRules(
      report({
        results: [
          denied("acme session start --app x"),
          denied("acme session stop"),
          denied("acme collection ls && jq -c ."),
          // two parts, one rule: one command
          denied("acme session start; acme session stop"),
          { command: "acme session list", source: "declared", verdict: "allowed" },
          { command: "acme session show", source: "declared", verdict: "untested" },
        ],
      }),
    );
    expect(u).toEqual({
      allow: [
        { rule: "Bash(acme session:*)", commands: 3 },
        { rule: "Bash(acme collection:*)", commands: 1 },
        { rule: "Bash(jq:*)", commands: 1 },
      ],
      deny: [],
      covered: [],
    });
  });
  it("a part a deny rule matches counts that deny rule, not an allow line", () => {
    const u = uniqueRules(
      report({
        results: [
          denied("acme use prod"),
          denied("acme use dev && acme build"),
          denied("acme use prod; acme use dev"),
        ],
      }),
    );
    expect(u).toEqual({
      allow: [{ rule: "Bash(acme build:*)", commands: 1 }],
      deny: [{ rule: "Bash(acme use *)", commands: 3 }],
      covered: [],
    });
  });
  it("skips parts an allow rule covers and parts that are not a program", () => {
    const u = uniqueRules(
      report({
        results: [
          denied("git status && acme build"),
          denied('[ -f x ] && "quoted" && acme build --watch'),
          denied("git log"),
        ],
      }),
    );
    expect(u).toEqual({
      allow: [{ rule: "Bash(acme build:*)", commands: 2 }],
      deny: [],
      covered: [
        { reason: "denied although an allow rule matches", commands: 1, examples: ["git log"] },
      ],
    });
  });
  it("equal counts sort alphabetically; nothing denied is empty", () => {
    const u = uniqueRules(report({ results: [denied("zz top"), denied("aa bottom")] }));
    expect(u.allow.map((x) => x.rule)).toEqual(["Bash(aa bottom:*)", "Bash(zz top:*)"]);
    expect(uniqueRules(report())).toEqual({ allow: [], deny: [], covered: [] });
  });
  it("groups denials every allow rule covers by their likely cause, first match wins", () => {
    const u = uniqueRules(
      report({
        allow: [
          "Bash(yarn:*)",
          "Bash(tee:*)",
          "Bash(grep:*)",
          "Bash(cp:*)",
          "Bash(rm:*)",
          "Bash(rmdir:*)",
        ],
        deny: ["Bash(acme use *)"],
        results: [
          denied("yarn start > .validation-artifacts/701/connector.log 2>&1"),
          denied("yarn compile 2>&1 | tee .validation-artifacts/674/00-compile.txt"),
          denied("yarn lint >> lint.txt"),
          // a redirect wins over the path and the rm that follow it
          denied("rm -f /tmp/x > gone.txt"),
          denied("grep -rl x /Users/coreys/.claude/plugins/cache"),
          denied("cp -p ~/creds.yaml agent-tests/"),
          denied("cp '../up/a b' ."),
          denied("rmdir agent-tests"),
          denied("yarn build 2>&1"),
          // quoted `>` and a quoted path are not a redirect or a path
          denied("grep '>' x.txt"),
          // a deny-matched part or an uncovered part keeps a command out of this group
          denied("acme use prod > x.txt"),
          denied("jq . > x.txt"),
        ],
      }),
    );
    expect(u.covered).toEqual([
      {
        reason: "writes a file through a redirect or tee",
        commands: 4,
        examples: [
          "yarn start > .validation-artifacts/701/connector.log 2>&1",
          "yarn compile 2>&1 | tee .validation-artifacts/674/00-compile.txt",
        ],
      },
      {
        reason: "touches a path outside the worktree",
        commands: 3,
        examples: [
          "grep -rl x /Users/coreys/.claude/plugins/cache",
          "cp -p ~/creds.yaml agent-tests/",
        ],
      },
      {
        reason: "denied although an allow rule matches",
        commands: 2,
        examples: ["yarn build 2>&1", "grep '>' x.txt"],
      },
      { reason: "removes files (rm, rmdir)", commands: 1, examples: ["rmdir agent-tests"] },
    ]);
    expect(u.deny).toEqual([{ rule: "Bash(acme use *)", commands: 1 }]);
    expect(u.allow).toEqual([{ rule: "Bash(jq:*)", commands: 1 }]);
  });
  it("a fd redirect (2>&1, &>) is not a file write; tee anywhere in the pipeline is", () => {
    const reasons = (cmds: string[]) =>
      uniqueRules(report({ allow: ["Bash"], deny: [], results: cmds.map(denied) })).covered.map(
        (x) => x.reason,
      );
    expect(reasons(["yarn x 2>&1"])).toEqual(["denied although an allow rule matches"]);
    expect(reasons(["yarn x &>out"])).toEqual(["denied although an allow rule matches"]);
    expect(reasons(["yarn x 2>err.txt"])).toEqual(["writes a file through a redirect or tee"]);
    expect(reasons(["yarn x | tee -a log"])).toEqual(["writes a file through a redirect or tee"]);
    expect(reasons(['echo "a > b" x'])).toEqual(["denied although an allow rule matches"]);
  });
});

describe("renderUnique", () => {
  it("the distinct allow lines, then the deny rules, counts right-aligned in one column", () => {
    const results = [
      ...Array.from({ length: 12 }, (_, i) => denied(`acme session start ${i}`)),
      denied("acme collection ls"),
      denied("jq -c ."),
      denied("acme use prod"),
      denied("acme use dev"),
      denied("acme use x"),
      { command: "git status", source: "declared", verdict: "allowed" as const },
      { command: "sh tools/x.sh", source: "declared", verdict: "untested" as const },
    ];
    const text = renderUnique(
      report({
        results,
        rejected: [{ command: "echo $APP", source: "declared", reason: EXPANSION_ADVICE }],
      }),
      "mc",
    );
    expect(text).toBe(
      [
        "doctor: 17 denied, 1 allowed, 1 untested, 1 rejected  (session 7f1c0000, 0.4 min)",
        "",
        "add to .foreman/settings.json allow:",
        '  "Bash(acme session:*)"       12 commands',
        '  "Bash(acme collection:*)"     1 command',
        '  "Bash(jq:*)"                  1 command',
        "",
        "denied by a deny rule (an allow line cannot help):",
        "  Bash(acme use *)              3 commands",
        "",
      ].join("\n"),
    );
  });
  it("omits an empty group; nothing denied is the summary line alone", () => {
    expect(renderUnique(report({ results: [denied("acme use prod")] }), "mc")).toBe(
      [
        "doctor: 1 denied, 0 allowed, 0 untested, 0 rejected  (session 7f1c0000, 0.4 min)",
        "",
        "denied by a deny rule (an allow line cannot help):",
        "  Bash(acme use *)    1 command",
        "",
      ].join("\n"),
    );
    expect(
      renderUnique(
        report({ results: [{ command: "ls", source: "checks", verdict: "allowed" }] }),
        "mc",
      ),
    ).toBe("doctor: 0 denied, 1 allowed, 0 untested, 0 rejected  (session 7f1c0000, 0.4 min)\n");
  });
  it("caps the label column at 50: a longer label overflows, the rest align at 50", () => {
    const long = `acme ${"x".repeat(60)}`;
    const text = renderUnique(report({ results: [denied(long), denied("jq -c .")] }), "mc");
    const label = `"Bash(acme ${"x".repeat(60)}:*)"`;
    expect(text).toContain(`  ${label}    1 command`);
    expect(text).toContain(`  ${'"Bash(jq:*)"'.padEnd(50)}    1 command`);
  });
  it("lists covered denials last, by likely cause, with up to two examples each", () => {
    const text = renderUnique(
      report({
        allow: ["Bash(yarn:*)", "Bash(tee:*)", "Bash(grep:*)", "Bash(git *)"],
        results: [
          denied("jq -c ."),
          denied("acme use prod"),
          denied("yarn start > .validation-artifacts/701/connector.log 2>&1"),
          denied("yarn compile 2>&1 | tee .validation-artifacts/674/00-compile.txt"),
          denied("yarn lint > lint.txt"),
          denied("grep -rl x /Users/coreys/.claude/plugins/cache"),
        ],
      }),
      "mc",
    );
    expect(text).toBe(
      [
        "doctor: 6 denied, 0 allowed, 0 untested, 0 rejected  (session 7f1c0000, 0.4 min)",
        "",
        "add to .foreman/settings.json allow:",
        '  "Bash(jq:*)"                               1 command',
        "",
        "denied by a deny rule (an allow line cannot help):",
        "  Bash(acme use *)                           1 command",
        "",
        "denied although an allow rule matches (Claude Code refuses these on its own):",
        "  writes a file through a redirect or tee    3 commands",
        "    e.g. yarn start > .validation-artifacts/701/connector.log 2>&1",
        "    e.g. yarn compile 2>&1 | tee .validation-artifacts/674/00-compile.txt",
        "  touches a path outside the worktree        1 command",
        "    e.g. grep -rl x /Users/coreys/.claude/plugins/cache",
        "",
      ].join("\n"),
    );
  });
  it("a failed run is the could-not-run line alone, without the rejected section", () => {
    expect(
      renderUnique(
        report({
          sessionId: null,
          error: "claude exited 1: boom",
          rejected: [{ command: "echo $APP", source: "declared", reason: EXPANSION_ADVICE }],
        }),
        "mc",
      ),
    ).toBe("doctor could not run: claude exited 1: boom  (run: foreman -p mc doctor)\n");
  });
});

describe("exitCodeFor", () => {
  it("0 clean, 1 anything to fix, 2 could not run", () => {
    expect(exitCodeFor(report())).toBe(0);
    expect(
      exitCodeFor(report({ results: [{ command: "x", source: "s", verdict: "allowed" }] })),
    ).toBe(0);
    expect(
      exitCodeFor(report({ results: [{ command: "x", source: "s", verdict: "denied" }] })),
    ).toBe(1);
    expect(
      exitCodeFor(report({ results: [{ command: "x", source: "s", verdict: "untested" }] })),
    ).toBe(1);
    expect(exitCodeFor(report({ rejected: [{ command: "$x", source: "s", reason: "r" }] }))).toBe(
      1,
    );
    expect(exitCodeFor(report({ error: "timed out" }))).toBe(2);
  });
});

describe("doctorHash", () => {
  it("changes with the settings text, the doctor block or checks; stable otherwise", () => {
    const base = doctorHash('{"allow":[]}', defaultRepoConfig());
    expect(doctorHash('{"allow":[]}', defaultRepoConfig())).toBe(base);
    expect(doctorHash('{"allow":["Bash(x *)"]}', defaultRepoConfig())).not.toBe(base);
    expect(doctorHash(null, defaultRepoConfig())).not.toBe(base);
    expect(doctorHash('{"allow":[]}', repo({ setup: null }))).toBe(base);
    expect(doctorHash('{"allow":[]}', repo({ checks: ["true"] }))).not.toBe(base);
    expect(
      doctorHash('{"allow":[]}', repo({ doctor: { commands: ["x"], replaySessions: 20 } })),
    ).not.toBe(base);
    expect(doctorHash('{"allow":[]}', repo({ models: ["haiku"] }))).toBe(base);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
  });
  it("changes with the base settings text", () => {
    const a = doctorHash("{}", defaultRepoConfig());
    expect(doctorHash("{}", defaultRepoConfig(), "")).toBe(a);
    expect(doctorHash("{}", defaultRepoConfig(), '{"deny":["Bash(x *)"]}')).not.toBe(a);
  });
});

describe("doctorStateLine", () => {
  const st = {
    hash: "h",
    ranAt: "2026-12-01T00:00:00.000Z",
    denied: 0,
    allowed: 3,
    untested: 0,
    rejected: 0,
    sessionId: "s",
    error: null,
  };
  it("quiet when clean or still running; one line otherwise", () => {
    expect(doctorStateLine(null, "mc")).toBeNull();
    expect(doctorStateLine(st, "mc")).toBeNull();
    expect(doctorStateLine({ ...st, ranAt: null }, "mc")).toBeNull();
    expect(doctorStateLine({ ...st, denied: 3, untested: 1 }, "mc")).toBe(
      "doctor: 3 denied, 1 untested  (run: foreman -p mc doctor)",
    );
    expect(doctorStateLine({ ...st, rejected: 2 }, "mc")).toBe(
      "doctor: 2 rejected  (run: foreman -p mc doctor)",
    );
    expect(doctorStateLine({ ...st, error: "timed out" }, "mc")).toBe(
      "doctor could not run: timed out  (run: foreman -p mc doctor)",
    );
  });
});

describe("summarize", () => {
  it("counts verdicts and rejections", () => {
    expect(
      summarize(
        report({
          results: [
            { command: "a", source: "s", verdict: "denied" },
            { command: "b", source: "s", verdict: "allowed" },
            { command: "c", source: "s", verdict: "untested" },
          ],
          rejected: [{ command: "$d", source: "s", reason: "r" }],
        }),
      ),
    ).toEqual({ denied: 1, allowed: 1, untested: 1, rejected: 1 });
  });
});

describe("runDoctor", () => {
  function setup(
    settings = '{"allow":["Bash(acme list *)"],"deny":["Bash(acme use *)"]}',
    projectSettings: string | null = null,
  ) {
    const root = mkdtempSync(join(tmpdir(), "tt-doctor-"));
    const repoDir = join(root, "clone");
    mkdirSync(join(repoDir, ".foreman"), { recursive: true });
    writeFileSync(join(repoDir, ".foreman", "settings.json"), settings);
    if (projectSettings !== null) {
      mkdirSync(join(repoDir, ".claude"), { recursive: true });
      writeFileSync(join(repoDir, ".claude", "settings.json"), projectSettings);
    }
    const stateDir = join(root, "state");
    const cfg = parseConfig(
      JSON.stringify({ repo: "acme/widgets", host: "mac-a", repoDir, project: 1 }),
    );
    const calls: Array<{
      cmd: string;
      args: string[];
      opts: SpawnOptions;
      settings?: { env?: Record<string, string> };
    }> = [];
    const tmpDir = join(stateDir, "doctor", "run1");
    const deps = (stdoutLines: string[], code = 0, timedOut = false, stderr = ""): DoctorDeps => ({
      spawn: async (cmd, args, opts) => {
        // Read here: the tmp dir is gone once runDoctor returns.
        const settings = JSON.parse(readFileSync(join(tmpDir, "settings.json"), "utf8"));
        calls.push({ cmd, args, opts, settings });
        return { code, stdout: stdoutLines.join("\n"), stderr, timedOut, interrupted: false };
      },
      sessions: [],
      readTranscript: () => null,
      env: { PATH: "/usr/bin", HOME: root, ANTHROPIC_API_KEY: "leak" },
      sessionId: "7f1c0000-0000-0000-0000-000000000000",
      tmpDir,
      cwdDir: join(cfg.workDir, "doctor-run1"),
    });
    return { root, cfg, stateDir, calls, deps };
  }
  const resultLine = (denials: unknown[] = []) =>
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 3,
      total_cost_usd: 0.01,
      duration_ms: 24_000,
      session_id: "7f1c0000-0000-0000-0000-000000000000",
      result: "done",
      permission_denials: denials,
    });
  const repoWith = (commands: string[]) =>
    repo({ setup: null, checks: ["yarn test"], doctor: { commands, replaySessions: 20 } });

  it("composes the builder settings from the clone, stubs PATH, probes, classifies, cleans up", async () => {
    const { cfg, stateDir, calls, deps } = setup();
    const d = deps([
      toolUse("t1", "acme list data"),
      toolResult("t1", "doctor-stub: acme list data"),
      toolUse("t2", "yarn test"),
      toolResult("t2", DENIAL, true),
      resultLine([{ tool_name: "Bash" }]),
    ]);
    const r = await runDoctor(
      {
        cfg,
        repo: repoWith(["acme list data"]),
        targetBranch: "v2",
        stateDir,
        replaySessions: null,
      },
      d,
    );
    expect(r.error).toBeNull();
    expect(r.sessionId).toBe("7f1c0000-0000-0000-0000-000000000000");
    expect(r.durationMinutes).toBe(0.4);
    expect(r.turns).toBe(3);
    expect(r.passes).toBe(1);
    expect(calls).toHaveLength(1);
    expect(r.results).toEqual([
      { command: "acme list data", source: "declared", verdict: "allowed" },
      { command: "yarn test", source: "checks", verdict: "denied" },
    ]);
    expect(r.allow).toContain("Bash(acme list *)");
    expect(r.deny).toContain("Bash(acme use *)");
    expect(r.deny).toContain("Bash(git push origin v2*)");

    const call = calls[0];
    expect(call?.cmd).toBe("claude");
    expect(call?.args).toEqual(
      doctorArgs(join(d.tmpDir, "settings.json"), d.sessionId as string, 8),
    );
    expect(call?.opts.cwd).toBe(d.cwdDir);
    expect(d.cwdDir.startsWith(join(cfg.repoDir, ".worktrees"))).toBe(true);
    // The launcher keeps the real PATH; only the session (and so its Bash tool) sees the stubs.
    expect(call?.opts.env.PATH).toBe("/usr/bin");
    expect(call?.settings?.env?.PATH).toBe(`${join(d.tmpDir, "bin")}:/usr/bin`);
    expect(call?.opts.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(call?.opts.input).toContain("1. acme list data\n2. yarn test");
    expect(existsSync(d.tmpDir)).toBe(false);
    expect(existsSync(d.cwdDir)).toBe(false);
  });
  it("passes the exact builder-like argv, strict MCP config included", () => {
    expect(doctorArgs("/s/settings.json", "sid", 8)).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--max-turns",
      "8",
      "--permission-mode",
      "dontAsk",
      "--permission-prompts",
      "none",
      "--setting-sources",
      "user,project",
      "--settings",
      "/s/settings.json",
      "--session-id",
      "sid",
      "--model",
      "haiku",
      "--effort",
      "low",
      "--tools",
      "Bash",
      "--strict-mcp-config",
    ]);
  });
  it("a resumed pass swaps --session-id for --resume with the same id", () => {
    const fresh = doctorArgs("/s/settings.json", "sid", 8);
    const resumed = doctorArgs("/s/settings.json", "sid", 8, true);
    expect(resumed).not.toContain("--session-id");
    const i = resumed.indexOf("--resume");
    expect(resumed[i + 1]).toBe("sid");
    expect(resumed.filter((a) => a !== "--resume")).toEqual(
      fresh.filter((a) => a !== "--session-id"),
    );
  });
  it("resumes the same session for the commands a pass skipped, and classifies all passes", async () => {
    const { cfg, stateDir, calls, deps } = setup();
    const d = deps([]);
    const passes = [
      [toolUse("t1", "acme a"), toolResult("t1", "doctor-stub: acme a"), resultLine()],
      [
        toolUse("t2", "acme b"),
        toolResult("t2", DENIAL, true),
        toolUse("t3", "yarn test"),
        toolResult("t3", "doctor-stub: yarn test"),
        resultLine(),
      ],
    ];
    d.spawn = async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      const out = passes[calls.length - 1] ?? [resultLine()];
      return { code: 0, stdout: out.join("\n"), stderr: "", timedOut: false, interrupted: false };
    };
    const signal = new AbortController().signal;
    const r = await runDoctor(
      {
        cfg,
        repo: repoWith(["acme a", "acme b"]),
        targetBranch: "main",
        stateDir,
        replaySessions: 0,
      },
      { ...d, signal },
    );
    expect(r.error).toBeNull();
    expect(r.passes).toBe(2);
    expect(calls).toHaveLength(2);
    expect(r.results).toEqual([
      { command: "acme a", source: "declared", verdict: "allowed" },
      { command: "acme b", source: "declared", verdict: "denied" },
      { command: "yarn test", source: "checks", verdict: "allowed" },
    ]);
    expect(r.unexpected).toEqual([]);
    expect(r.sessionId).toBe(d.sessionId);
    expect(r.turns).toBe(6);
    expect(r.costUsd).toBeCloseTo(0.02);
    expect(r.durationMinutes).toBe(0.8);
    const second = calls[1];
    expect(second?.args).toContain("--resume");
    expect(second?.args[(second?.args.indexOf("--resume") ?? 0) + 1]).toBe(d.sessionId);
    expect(second?.args).not.toContain("--session-id");
    expect(second?.opts.input).toMatch(/^Continue the probe\. These commands were not run yet;/);
    expect(second?.opts.input).toContain("1. acme b\n2. yarn test");
    expect(second?.opts.input).not.toContain("acme a");
    expect(second?.opts.cwd).toBe(calls[0]?.opts.cwd);
    expect(second?.opts.env.PATH).toBe(calls[0]?.opts.env.PATH);
    expect(second?.opts.signal).toBe(signal);
    expect(second?.opts.timeoutMs).toBe(calls[0]?.opts.timeoutMs);
  });
  it("stops after three passes; what is still untested stays untested", async () => {
    const { cfg, stateDir, calls, deps } = setup();
    const r = await runDoctor(
      { cfg, repo: repoWith(["acme a"]), targetBranch: "main", stateDir, replaySessions: 0 },
      deps([resultLine()]),
    );
    expect(r.error).toBeNull();
    expect(r.passes).toBe(3);
    expect(calls).toHaveLength(3);
    expect(calls[0]?.args).toContain("--session-id");
    expect(calls[2]?.args).toContain("--resume");
    expect(r.results.map((x) => x.verdict)).toEqual(["untested", "untested"]);
  });
  it("an error in a later pass is the report's error, with no verdicts", async () => {
    const { cfg, stateDir, calls, deps } = setup();
    const d = deps([]);
    d.spawn = async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      if (calls.length === 1) {
        const out = [toolUse("t1", "acme a"), toolResult("t1", "ok"), resultLine()];
        return { code: 0, stdout: out.join("\n"), stderr: "", timedOut: false, interrupted: false };
      }
      return { code: 0, stdout: "", stderr: "", timedOut: true, interrupted: false };
    };
    const r = await runDoctor(
      { cfg, repo: repoWith(["acme a"]), targetBranch: "main", stateDir, replaySessions: 0 },
      d,
    );
    expect(calls).toHaveLength(2);
    expect(r.error).toBe("timed out");
    expect(r.passes).toBe(2);
    expect(r.results).toEqual([]);
    expect(existsSync(d.tmpDir)).toBe(false);
    expect(existsSync(d.cwdDir)).toBe(false);
  });
  it("copies the clone's .claude/settings.json into the probe cwd, as a worktree carries it", async () => {
    const { cfg, stateDir, deps } = setup(undefined, '{"permissions":{"allow":["Bash(make *)"]}}');
    const d = deps([resultLine()]);
    let seen: string | null = null;
    const spawn = d.spawn;
    d.spawn = async (cmd, args, opts) => {
      const p = join(opts.cwd, ".claude", "settings.json");
      seen = existsSync(p) ? readFileSync(p, "utf8") : null;
      return spawn(cmd, args, opts);
    };
    await runDoctor(
      { cfg, repo: repoWith(["acme x"]), targetBranch: "main", stateDir, replaySessions: 0 },
      d,
    );
    expect(seen).toBe('{"permissions":{"allow":["Bash(make *)"]}}');
  });
  it("creates no .claude/ in the probe cwd when the clone has no project settings", async () => {
    const { cfg, stateDir, deps } = setup();
    const d = deps([resultLine()]);
    let seen = true;
    const spawn = d.spawn;
    d.spawn = async (cmd, args, opts) => {
      seen = existsSync(join(opts.cwd, ".claude"));
      return spawn(cmd, args, opts);
    };
    await runDoctor(
      { cfg, repo: repoWith(["acme x"]), targetBranch: "main", stateDir, replaySessions: 0 },
      d,
    );
    expect(seen).toBe(false);
  });
  it("hands the daemon's abort signal to the spawner, so stop kills the probe", async () => {
    const { cfg, stateDir, calls, deps } = setup();
    const d = deps([resultLine()]);
    const signal = new AbortController().signal;
    await runDoctor(
      { cfg, repo: repoWith(["acme x"]), targetBranch: "main", stateDir, replaySessions: 0 },
      { ...d, signal },
    );
    expect(calls[0]?.opts.signal).toBe(signal);
  });
  it("trusts the probe cwd in <HOME>/.claude.json while it runs, and untrusts it after", async () => {
    const { root, cfg, stateDir, deps } = setup();
    const claudeJson = join(root, ".claude.json");
    writeFileSync(claudeJson, JSON.stringify({ keep: 1, projects: { "/other": { a: 1 } } }));
    const d = deps([resultLine()]);
    let during: unknown = null;
    const spawn = d.spawn;
    d.spawn = async (cmd, args, opts) => {
      during = JSON.parse(readFileSync(claudeJson, "utf8")).projects[opts.cwd];
      return spawn(cmd, args, opts);
    };
    await runDoctor(
      { cfg, repo: repoWith(["acme x"]), targetBranch: "main", stateDir, replaySessions: 0 },
      d,
    );
    expect(during).toEqual({ hasTrustDialogAccepted: true });
    const j = JSON.parse(readFileSync(claudeJson, "utf8"));
    expect(j.projects[d.cwdDir]).toBeUndefined();
    expect(j).toEqual({ keep: 1, projects: { "/other": { a: 1 } } });
  });
  it("untrusts the probe cwd after a failed session too", async () => {
    const { root, cfg, stateDir, deps } = setup();
    const d = deps([], 1, false, "boom");
    await runDoctor(
      { cfg, repo: repoWith(["acme x"]), targetBranch: "main", stateDir, replaySessions: 0 },
      d,
    );
    const j = JSON.parse(readFileSync(join(root, ".claude.json"), "utf8"));
    expect(j.projects[d.cwdDir]).toBeUndefined();
  });
  it("stubs exist while the session runs", async () => {
    const { cfg, stateDir, deps } = setup();
    const d = deps([resultLine()]);
    let seen: string[] = [];
    const spawn = d.spawn;
    d.spawn = async (cmd, args, opts) => {
      seen = ["acme", "yarn"].filter((n) => existsSync(join(d.tmpDir, "bin", n)));
      return spawn(cmd, args, opts);
    };
    await runDoctor(
      { cfg, repo: repoWith(["acme x"]), targetBranch: "main", stateDir, replaySessions: 0 },
      d,
    );
    expect(seen).toEqual(["acme", "yarn"]);
  });
  it("no candidates: no session, empty report", async () => {
    const { cfg, stateDir, calls, deps } = setup();
    const d = deps([]);
    const r = await runDoctor(
      {
        cfg,
        repo: repo({ setup: null, checks: [] }),
        targetBranch: "main",
        stateDir,
        replaySessions: 0,
      },
      d,
    );
    expect(calls).toEqual([]);
    expect(r).toMatchObject({ sessionId: null, results: [], error: null });
  });
  it("rejected candidates never reach the session and are reported", async () => {
    const { cfg, stateDir, calls, deps } = setup();
    const d = deps([resultLine()]);
    const r = await runDoctor(
      { cfg, repo: repoWith(["echo $APP"]), targetBranch: "main", stateDir, replaySessions: 0 },
      d,
    );
    expect(calls[0]?.opts.input).not.toContain("$APP");
    expect(r.rejected).toEqual([
      { command: "echo $APP", source: "declared", reason: EXPANSION_ADVICE },
    ]);
  });
  it("replay feeds past denials in; replaySessions 0 leaves them out, n overrides config", async () => {
    const { cfg, stateDir, deps } = setup();
    const d = deps([resultLine()]);
    d.sessions = [
      {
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
      },
    ];
    d.readTranscript = (issue, id) =>
      issue === 611 && id.startsWith("9c2a")
        ? [toolUse("t1", "acme trace 1"), toolResult("t1", DENIAL, true)].join("\n")
        : null;
    const on = await runDoctor(
      { cfg, repo: repoWith([]), targetBranch: "main", stateDir, replaySessions: null },
      d,
    );
    expect(on.results.map((x) => x.source)).toContain("replay 9c2a0000 #611");
    const off = await runDoctor(
      { cfg, repo: repoWith([]), targetBranch: "main", stateDir, replaySessions: 0 },
      d,
    );
    expect(off.results.map((x) => x.source)).not.toContain("replay 9c2a0000 #611");
    const zeroInConfig = repo({
      setup: null,
      checks: ["yarn test"],
      doctor: { commands: [], replaySessions: 0 },
    });
    const one = await runDoctor(
      { cfg, repo: zeroInConfig, targetBranch: "main", stateDir, replaySessions: 1 },
      d,
    );
    expect(one.results.map((x) => x.source)).toContain("replay 9c2a0000 #611");
  });
  it("an interrupted session is no result: interrupted, error, no verdicts", async () => {
    const { cfg, stateDir, deps } = setup();
    const d = deps([toolUse("t1", "acme x"), toolResult("t1", "ok"), resultLine()]);
    d.spawn = async () => ({
      code: 0,
      stdout: [toolUse("t1", "acme x"), toolResult("t1", "ok"), resultLine()].join("\n"),
      stderr: "",
      timedOut: false,
      interrupted: true,
    });
    const r = await runDoctor(
      { cfg, repo: repoWith(["acme x"]), targetBranch: "main", stateDir, replaySessions: 0 },
      d,
    );
    expect(r).toMatchObject({ interrupted: true, error: "interrupted", results: [] });
    expect(r.sessionId).toBe("7f1c0000-0000-0000-0000-000000000000");
    expect(existsSync(d.tmpDir)).toBe(false);
    expect(existsSync(d.cwdDir)).toBe(false);
  });
  it("a session with no result line, a non-zero exit or a timeout is an error, never all clear", async () => {
    const { cfg, stateDir, deps } = setup();
    const run = (lines: string[], code: number, timedOut: boolean) =>
      runDoctor(
        { cfg, repo: repoWith(["acme x"]), targetBranch: "main", stateDir, replaySessions: 0 },
        deps(lines, code, timedOut),
      );
    expect((await run([], 1, false)).error).toMatch(/claude exited 1/);
    expect((await run([toolUse("t1", "acme x"), toolResult("t1", "ok")], 0, true)).error).toBe(
      "timed out",
    );
    expect((await run([], 0, false)).error).toMatch(/no result/);
  });
  it("a non-zero exit with empty stderr reports the result text", async () => {
    const { cfg, stateDir, deps } = setup();
    const line = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: true,
      session_id: "7f1c0000-0000-0000-0000-000000000000",
      result: "usage limit reached",
    });
    const r = await runDoctor(
      { cfg, repo: repoWith(["acme x"]), targetBranch: "main", stateDir, replaySessions: 0 },
      deps([line], 1),
    );
    expect(r.error).toBe("claude exited 1: usage limit reached");
  });
  it("removes the tmp dir after a timeout, a non-zero exit and a bad settings file", async () => {
    const { cfg, stateDir, deps } = setup();
    const go = (d: DoctorDeps) =>
      runDoctor(
        { cfg, repo: repoWith(["acme x"]), targetBranch: "main", stateDir, replaySessions: 0 },
        d,
      );
    const timedOut = deps([], 0, true);
    expect((await go(timedOut)).error).toBe("timed out");
    expect(existsSync(timedOut.tmpDir)).toBe(false);
    expect(existsSync(timedOut.cwdDir)).toBe(false);
    const exited = deps([], 2, false, "boom");
    expect((await go(exited)).error).toBe("claude exited 2: boom");
    expect(existsSync(exited.tmpDir)).toBe(false);
    expect(existsSync(exited.cwdDir)).toBe(false);
    const bad = setup('{"allow":"x"}');
    const badDeps = bad.deps([resultLine()]);
    const r = await runDoctor(
      {
        cfg: bad.cfg,
        repo: repoWith(["acme x"]),
        targetBranch: "main",
        stateDir: bad.stateDir,
        replaySessions: 0,
      },
      badDeps,
    );
    expect(r.error).toMatch(/settings\.json/);
    expect(existsSync(badDeps.tmpDir)).toBe(false);
    expect(existsSync(badDeps.cwdDir)).toBe(false);
  });
  it("a spawn that throws is an error with its message, and the tmp dir is removed", async () => {
    const { cfg, stateDir, deps } = setup();
    const d = deps([]);
    d.spawn = async () => {
      throw new Error("spawn claude ENOENT");
    };
    const r = await runDoctor(
      { cfg, repo: repoWith(["acme x"]), targetBranch: "main", stateDir, replaySessions: 0 },
      d,
    );
    expect(r.error).toBe("spawn claude ENOENT");
    expect(existsSync(d.tmpDir)).toBe(false);
    expect(existsSync(d.cwdDir)).toBe(false);
  });
  it("a bad .foreman/settings.json is an error that names the file", async () => {
    const { cfg, stateDir, deps } = setup('{"allow":"x"}');
    const r = await runDoctor(
      { cfg, repo: repoWith(["acme x"]), targetBranch: "main", stateDir, replaySessions: 0 },
      deps([resultLine()]),
    );
    expect(r.error).toMatch(/settings\.json/);
  });
});

describe("scheduleDoctor", () => {
  function store() {
    let s: { doctor: import("./doctor.ts").DoctorState | null } = { doctor: null };
    return {
      get: () => s as never,
      patch: (p: Partial<typeof s>) => {
        s = { ...s, ...p };
        return s as never;
      },
      read: () => s.doctor,
    };
  }
  it("records the hash at once, runs in the background, then records the summary", async () => {
    const st = store();
    let resolve: (r: DoctorReport) => void = () => {};
    const run = () =>
      new Promise<DoctorReport>((r) => {
        resolve = r;
      });
    expect(
      scheduleDoctor({ state: st, hash: "h1", now: () => "2026-12-01T00:00:00.000Z", run }),
    ).toBe(true);
    expect(st.read()).toEqual({
      hash: "h1",
      ranAt: null,
      denied: 0,
      allowed: 0,
      untested: 0,
      rejected: 0,
      sessionId: null,
      error: null,
    });
    // Same hash while in flight: nothing new is started.
    expect(scheduleDoctor({ state: st, hash: "h1", now: () => "x", run })).toBe(false);
    resolve(report({ results: [{ command: "a", source: "s", verdict: "denied" }] }));
    await new Promise((r) => setTimeout(r, 0));
    expect(st.read()).toMatchObject({
      hash: "h1",
      ranAt: "2026-12-01T00:00:00.000Z",
      denied: 1,
      sessionId: "7f1c0000-0000-0000-0000-000000000000",
      error: null,
    });
  });
  it("a run superseded by a newer hash is discarded, never overwriting the newer run", async () => {
    const st = store();
    const resolvers: Array<(r: DoctorReport) => void> = [];
    const run = () =>
      new Promise<DoctorReport>((r) => {
        resolvers.push(r);
      });
    expect(scheduleDoctor({ state: st, hash: "h1", now: () => "t1", run })).toBe(true);
    expect(scheduleDoctor({ state: st, hash: "h2", now: () => "t2", run })).toBe(true);
    expect(st.read()).toMatchObject({ hash: "h2", ranAt: null });
    resolvers[0]?.(report({ results: [{ command: "a", source: "s", verdict: "denied" }] }));
    await new Promise((r) => setTimeout(r, 0));
    expect(st.read()).toMatchObject({ hash: "h2", ranAt: null, denied: 0 });
    resolvers[1]?.(report({ results: [{ command: "a", source: "s", verdict: "allowed" }] }));
    await new Promise((r) => setTimeout(r, 0));
    expect(st.read()).toMatchObject({ hash: "h2", ranAt: "t2", allowed: 1, denied: 0 });
  });
  it("a thrown run superseded by a newer hash is discarded too", async () => {
    const st = store();
    let reject: (e: Error) => void = () => {};
    const boom = () =>
      new Promise<DoctorReport>((_, rj) => {
        reject = rj;
      });
    scheduleDoctor({ state: st, hash: "h1", now: () => "t1", run: boom });
    scheduleDoctor({ state: st, hash: "h2", now: () => "t2", run: () => new Promise(() => {}) });
    reject(new Error("boom"));
    await new Promise((r) => setTimeout(r, 0));
    expect(st.read()).toMatchObject({ hash: "h2", ranAt: null, error: null });
  });
  it("an interrupted run patches nothing: the hash stays recorded with ranAt null", async () => {
    const st = store();
    let resolve: (r: DoctorReport) => void = () => {};
    const run = () =>
      new Promise<DoctorReport>((r) => {
        resolve = r;
      });
    expect(scheduleDoctor({ state: st, hash: "h1", now: () => "t1", run })).toBe(true);
    resolve(report({ interrupted: true, error: "interrupted" }));
    await new Promise((r) => setTimeout(r, 0));
    expect(st.read()).toMatchObject({ hash: "h1", ranAt: null, error: null });
  });
  it("an unchanged hash never runs; a thrown run is recorded as an error", async () => {
    const st = store();
    st.patch({
      doctor: {
        hash: "h1",
        ranAt: "t",
        denied: 0,
        allowed: 1,
        untested: 0,
        rejected: 0,
        sessionId: "s",
        error: null,
      },
    });
    let runs = 0;
    const counted = async () => {
      runs++;
      return report();
    };
    expect(scheduleDoctor({ state: st, hash: "h1", now: () => "x", run: counted })).toBe(false);
    expect(runs).toBe(0);
    const boom = async (): Promise<DoctorReport> => {
      throw new Error("boom");
    };
    expect(scheduleDoctor({ state: st, hash: "h2", now: () => "x", run: boom })).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(st.read()).toMatchObject({ hash: "h2", ranAt: "x", error: "boom" });
  });
  it("hands the report to save on success, never on a superseded or failed run", async () => {
    const st = store();
    const saved: Array<{ r: DoctorReport; ranAt: string }> = [];
    const save = (r: DoctorReport, ranAt: string) => saved.push({ r, ranAt });
    const resolvers: Array<(r: DoctorReport) => void> = [];
    const run = () =>
      new Promise<DoctorReport>((r) => {
        resolvers.push(r);
      });
    scheduleDoctor({ state: st, hash: "h1", now: () => "t1", run, save });
    scheduleDoctor({ state: st, hash: "h2", now: () => "t2", run, save });
    resolvers[0]?.(report());
    await new Promise((r) => setTimeout(r, 0));
    expect(saved).toEqual([]);
    const ok = report({ results: [{ command: "a", source: "s", verdict: "allowed" }] });
    resolvers[1]?.(ok);
    await new Promise((r) => setTimeout(r, 0));
    expect(saved).toEqual([{ r: ok, ranAt: "t2" }]);
    // A thrown run records the error in state and saves nothing.
    scheduleDoctor({
      state: st,
      hash: "h3",
      now: () => "t3",
      run: () => Promise.reject(new Error("boom")),
      save,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(st.read()).toMatchObject({ hash: "h3", error: "boom" });
    expect(saved).toHaveLength(1);
  });
  it("a save that throws is a warning, never an unhandled rejection", async () => {
    const st = store();
    let resolve: (r: DoctorReport) => void = () => {};
    const run = () =>
      new Promise<DoctorReport>((r) => {
        resolve = r;
      });
    const save = () => {
      throw new Error("disk full");
    };
    scheduleDoctor({ state: st, hash: "h1", now: () => "t1", run, save });
    resolve(report({ results: [{ command: "a", source: "s", verdict: "allowed" }] }));
    await new Promise((r) => setTimeout(r, 0));
    expect(st.read()).toMatchObject({ hash: "h1", ranAt: "t1", allowed: 1, error: null });
  });
});

describe("doctor report file", () => {
  it("round-trips a report with its hash and time", () => {
    const dir = mkdtempSync(join(tmpdir(), "tt-doctor-file-"));
    const r = report({ results: [{ command: "yarn lint", source: "checks", verdict: "denied" }] });
    writeDoctorReport(dir, { hash: "h1", ranAt: "2026-12-02T10:00:00.000Z", report: r });
    expect(doctorReportPath(dir)).toBe(join(dir, "doctor", "report.json"));
    expect(readDoctorReport(dir)).toEqual({
      hash: "h1",
      ranAt: "2026-12-02T10:00:00.000Z",
      report: r,
    });
    expect(existsSync(`${doctorReportPath(dir)}.tmp`)).toBe(false);
  });
  it("reads null when the file is missing, unparsable or off-schema", () => {
    const dir = mkdtempSync(join(tmpdir(), "tt-doctor-file-"));
    expect(readDoctorReport(dir)).toBeNull();
    mkdirSync(join(dir, "doctor"), { recursive: true });
    writeFileSync(doctorReportPath(dir), "{not json");
    expect(readDoctorReport(dir)).toBeNull();
    writeFileSync(doctorReportPath(dir), JSON.stringify({ hash: "h", ranAt: "t", report: {} }));
    expect(readDoctorReport(dir)).toBeNull();
  });
});

describe("describeDoctorPage", () => {
  const current = {
    hash: "h2",
    ranAt: "t2",
    denied: 1,
    allowed: 0,
    untested: 1,
    rejected: 0,
    sessionId: "7f1c0000-0000-0000-0000-000000000000",
    error: null,
  };
  it("joins state with the saved file and adds rules and per-command advice", () => {
    const r = report({
      results: [
        { command: "yarn lint", source: "checks", verdict: "denied" },
        { command: "acme use dev", source: "doctor.commands", verdict: "denied" },
        { command: "git status", source: "doctor.commands", verdict: "untested" },
      ],
    });
    const page = describeDoctorPage(current, { hash: "h2", ranAt: "t2", report: r });
    expect(page.current).toEqual(current);
    expect(page.saved?.stale).toBe(false);
    expect(page.saved?.unique.allow).toEqual([{ rule: "Bash(yarn lint:*)", commands: 1 }]);
    expect(page.saved?.unique.deny).toEqual([{ rule: "Bash(acme use *)", commands: 1 }]);
    expect(page.saved?.report.results.map((x) => x.advice)).toEqual([
      ['add to .foreman/settings.json allow:  "Bash(yarn lint:*)"'],
      ["denied by rule Bash(acme use *); a deny rule wins, an allow line cannot help"],
      [],
    ]);
  });
  it("marks a file from another hash stale, and copes with no file or no state", () => {
    const page = describeDoctorPage(current, { hash: "h1", ranAt: "t1", report: report() });
    expect(page.saved?.stale).toBe(true);
    expect(describeDoctorPage(current, null)).toEqual({ current, saved: null });
    expect(describeDoctorPage(null, null)).toEqual({ current: null, saved: null });
  });
});
