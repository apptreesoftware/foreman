# foreman doctor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `foreman -p <name> doctor` reports, before any builder runs, every command the repository expects its roles to run that the composed Claude Code permissions would deny, with the allow line to add; the daemon runs it in the background when the settings change and shows the result as a warning.

**Architecture:** A new pure module `src/doctor.ts` collects candidate commands (declared in `.foreman/config.json`, plus `setup`/`checks`, plus commands past sessions were denied, mined from Claude Code transcripts), rejects the ones no allow line can fix, writes a directory of stub executables, runs one `claude -p` session with the builder's composed settings and that directory first on `PATH`, and classifies each candidate from the session's stream-json. Thin adapters wire it into the CLI (`src/cli/doctor.ts`), the daemon tick (`runOnce`), `state.json`, `status`/`next` and the page.

**Tech Stack:** TypeScript ESM, zod, vitest, Biome. No new dependencies. Spec: `docs/superpowers/specs/2026-12-01-foreman-doctor-design.md`.

---

## File structure

| File | Responsibility |
|---|---|
| `src/repo-config.ts` | `doctor.commands` / `doctor.replaySessions` schema and defaults. |
| `src/doctor.ts` (new) | Everything pure: candidates, rejection, transcript replay, stubs, prompt, stream scan, classification, suggestion, deny-rule match, report, exit code, hash, state line, `scheduleDoctor`. Also `runDoctor` (orchestration with an injected spawner) and `realDoctor` (the production wiring). |
| `src/doctor.test.ts` (new) | Tests for every pure function and for `runDoctor` with a fake spawner. |
| `src/state-file.ts` | `doctor` field on `ForemanState`. |
| `src/status.ts` | `doctor` on `StatusReport`; one line in `formatStatus`. |
| `src/web.html` | One banner row. |
| `src/loop.ts` | `doctor` on `Ctx`; one block in `runOnce`; wiring in `realCtx`. |
| `src/cli/args.ts`, `src/cli/main.ts`, `src/cli/doctor.ts` (new), `src/cli/ctl.ts` | The `doctor` subcommand, `--replay`, the `next` line. |
| `src/bootstrap/init.ts` | The closing hint. |
| `README.md` | Config table rows, a `foreman doctor` section, a troubleshooting entry. |

Conventions to keep: double quotes, semicolons, 100 columns, `.ts` import extensions, `noUncheckedIndexedAccess` (index results are `T | undefined`), tests beside the code, no product names in `src/`.

Run before every commit: `pnpm lint && pnpm typecheck && pnpm test`.

---

### Task 1: `doctor` block in the repo config schema

**Files:**
- Modify: `src/repo-config.ts:29-57`
- Test: `src/repo-config.test.ts`

- [ ] **Step 1: Write the failing tests**

Append to `src/repo-config.test.ts` inside `describe("repo config", ...)`:

```ts
  it("doctor defaults to no declared commands and 20 replay sessions", () => {
    const d = defaultRepoConfig();
    expect(d.doctor).toEqual({ commands: [], replaySessions: 20 });
  });
  it("doctor accepts commands and replaySessions, and refuses unknown keys", () => {
    const ok = loadRepoConfig(
      repo('{"doctor":{"commands":["apptree validate config/"],"replaySessions":0}}'),
    );
    expect(ok.doctor).toEqual({ commands: ["apptree validate config/"], replaySessions: 0 });
    expect(() => loadRepoConfig(repo('{"doctor":{"cmds":[]}}'))).toThrow(/doctor/);
  });
```

Note: the test string `apptree validate config/` lives in a test, not in `src/`; the grep rule in CLAUDE.md covers `src roles settings`, and `src/repo-config.test.ts` is under `src/`. Use a neutral command instead: replace both occurrences of `apptree validate config/` with `acme validate config/`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm test -- src/repo-config.test.ts`
Expected: FAIL, `d.doctor` is `undefined`.

- [ ] **Step 3: Add the schema**

In `src/repo-config.ts`, after `LimitsSchema` and before `RepoConfigSchema`:

```ts
/**
 * What `foreman doctor` tests against the composed permissions. `commands` are the ones the
 * repository expects its roles to run; `setup` and `checks` are always tested too.
 */
const DoctorSchema = z
  .object({
    commands: z.array(z.string()).default([]),
    /** How many of the most recent sessions' transcripts to mine for past denials; 0 disables. */
    replaySessions: z.number().int().min(0).default(20),
  })
  .strict();
```

Inside `RepoConfigSchema`, after the `models` entry:

```ts
    doctor: DoctorSchema.prefault({}),
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm test -- src/repo-config.test.ts`
Expected: PASS. Also run `pnpm test -- src/bootstrap/bootstrap.test.ts` (the scaffold writes `defaultRepoConfig()`, so it now includes `doctor`; the existing test only checks `setup`, so it stays green).

- [ ] **Step 5: Commit**

```bash
git add src/repo-config.ts src/repo-config.test.ts
git commit -m "feat(doctor): doctor.commands and doctor.replaySessions in .foreman/config.json"
```

---

### Task 2: Candidates and rejection

**Files:**
- Create: `src/doctor.ts`
- Create: `src/doctor.test.ts`

- [ ] **Step 1: Write the failing tests**

Create `src/doctor.test.ts`:

```ts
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
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm test -- src/doctor.test.ts`
Expected: FAIL, cannot resolve `./doctor.ts`.

- [ ] **Step 3: Create the module**

Create `src/doctor.ts`:

```ts
import type { RepoConfig } from "./repo-config.ts";

/** One command the doctor will try, and where it came from. */
export interface Candidate {
  command: string;
  /** `declared`, `setup`, `checks`, or `replay <session8> #<issue>`. */
  source: string;
}
export interface Rejected extends Candidate {
  reason: string;
}

export const EXPANSION_ADVICE =
  "shell expansion is refused in dontAsk mode; move it under tools/ and declare `sh tools/<script>`";

/**
 * Why a candidate is not worth dispatching: no allow line fixes it. `$NAME`, `${…}`, `$(…)`,
 * `$!` and backticks are refused outright by `--permission-mode dontAsk`; an absolute path
 * bypasses the stub directory on `PATH`, so the doctor would run the real binary.
 */
export function rejectReason(command: string): string | null {
  const c = command.trim();
  if (!c) return "empty command";
  if (c.startsWith("/"))
    return "absolute path; the doctor finds commands through PATH, so name the command instead";
  if (/\$[\w{(!?@#*-]|`/.test(c)) return EXPANSION_ADVICE;
  return null;
}

/**
 * Declared first, then `setup`, then `checks`, then replayed denials. Exact duplicates keep
 * their first source. Rejected candidates are kept apart so the report can say why.
 */
export function collectCandidates(
  repo: RepoConfig,
  replay: Candidate[] = [],
): { candidates: Candidate[]; rejected: Rejected[] } {
  const raw: Candidate[] = [
    ...repo.doctor.commands.map((command) => ({ command, source: "declared" })),
    ...(repo.setup === null ? [] : [{ command: repo.setup, source: "setup" }]),
    ...repo.checks.map((command) => ({ command, source: "checks" })),
    ...replay,
  ];
  const seen = new Set<string>();
  const candidates: Candidate[] = [];
  const rejected: Rejected[] = [];
  for (const c of raw) {
    const command = c.command.trim();
    if (seen.has(command)) continue;
    seen.add(command);
    const reason = rejectReason(command);
    if (reason) rejected.push({ command, source: c.source, reason });
    else candidates.push({ command, source: c.source });
  }
  return { candidates, rejected };
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm test -- src/doctor.test.ts`
Expected: PASS (8 tests).

- [ ] **Step 5: Commit**

```bash
git add src/doctor.ts src/doctor.test.ts
git commit -m "feat(doctor): candidate collection and rejection"
```

---

### Task 3: Bash-call scan, transcript replay

Both Claude Code's transcript (`~/.claude/projects/<dir>/<session>.jsonl`) and the `-p --output-format stream-json` stdout carry the same two record shapes: an `assistant` line whose `message.content[]` holds `{type:"tool_use", id, name:"Bash", input:{command}}`, and a `user` line whose `message.content[]` holds `{type:"tool_result", tool_use_id, is_error, content}`. A denial's `content` is a string (or `[{type:"text", text}]`) starting with `Permission to use Bash has been denied`. Verified against 402 denials in real MC v2 transcripts.

**Files:**
- Modify: `src/doctor.ts`
- Test: `src/doctor.test.ts`

- [ ] **Step 1: Write the failing tests**

Append to `src/doctor.test.ts` (and extend the import line to include `deniedCommandsFromTranscript`, `replayCandidates`, `scanBashCalls`):

```ts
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
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm test -- src/doctor.test.ts`
Expected: FAIL, `scanBashCalls` is not exported.

- [ ] **Step 3: Implement**

Add to `src/doctor.ts` (import `SessionLogEntry` as a type from `./sessions.ts`):

```ts
import type { SessionLogEntry } from "./sessions.ts";

/** What Claude Code puts in a `tool_result` when a dontAsk permission rule refused a Bash call. */
export const DENIAL_PREFIX = "Permission to use Bash has been denied";
/** The `role` a doctor session is logged under in `sessions.log`. */
export const DOCTOR_ROLE = "doctor";

export interface BashCall {
  command: string;
  denied: boolean;
}

interface Block {
  type?: unknown;
  id?: unknown;
  name?: unknown;
  input?: unknown;
  tool_use_id?: unknown;
  content?: unknown;
}

function isDenial(content: unknown): boolean {
  if (typeof content === "string") return content.startsWith(DENIAL_PREFIX);
  if (!Array.isArray(content)) return false;
  return content.some((p: unknown) => {
    const text = p && typeof p === "object" ? (p as { text?: unknown }).text : undefined;
    return typeof text === "string" && text.startsWith(DENIAL_PREFIX);
  });
}

/**
 * Every Bash `tool_use` that got a `tool_result`, in call order, from transcript or stream-json
 * lines (the two share this shape). A call with no result — the session was killed first — is
 * left out, so a caller never mistakes it for an allowed one.
 */
export function scanBashCalls(lines: string[]): BashCall[] {
  const calls = new Map<string, { command: string; denied: boolean; resolved: boolean }>();
  const order: string[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let j: { type?: unknown; message?: { content?: unknown } };
    try {
      j = JSON.parse(line) as typeof j;
    } catch {
      continue;
    }
    const content = j.message?.content;
    if (!Array.isArray(content)) continue;
    for (const b of content as Block[]) {
      if (!b || typeof b !== "object") continue;
      if (j.type === "assistant" && b.type === "tool_use" && b.name === "Bash") {
        const command = (b.input as { command?: unknown } | undefined)?.command;
        if (typeof b.id === "string" && typeof command === "string") {
          calls.set(b.id, { command, denied: false, resolved: false });
          order.push(b.id);
        }
      } else if (j.type === "user" && b.type === "tool_result" && typeof b.tool_use_id === "string") {
        const c = calls.get(b.tool_use_id);
        if (c) {
          c.resolved = true;
          c.denied = isDenial(b.content);
        }
      }
    }
  }
  const out: BashCall[] = [];
  for (const id of order) {
    const c = calls.get(id);
    if (c?.resolved) out.push({ command: c.command, denied: c.denied });
  }
  return out;
}

/** The commands a transcript shows as denied, once each, first occurrence first. */
export function deniedCommandsFromTranscript(text: string): string[] {
  const out: string[] = [];
  for (const c of scanBashCalls(text.split("\n")))
    if (c.denied && !out.includes(c.command)) out.push(c.command);
  return out;
}

/**
 * Past denials as candidates: the newest `limit` sessions with `denials > 0` (doctor runs
 * excluded), each resolved to its transcript by the caller. A missing transcript is skipped —
 * it is Claude Code's file, not the foreman's.
 */
export function replayCandidates(
  sessions: SessionLogEntry[],
  limit: number,
  readTranscript: (issue: number, sessionId: string) => string | null,
): Candidate[] {
  if (limit <= 0) return [];
  const recent = sessions
    .filter((s) => s.denials > 0 && s.sessionId && s.role !== DOCTOR_ROLE)
    .sort((a, b) => b.t.localeCompare(a.t))
    .slice(0, limit);
  const out: Candidate[] = [];
  for (const s of recent) {
    const text = readTranscript(s.issue, s.sessionId);
    if (text === null) continue;
    for (const command of deniedCommandsFromTranscript(text))
      out.push({ command, source: `replay ${s.sessionId.slice(0, 8)} #${s.issue}` });
  }
  return out;
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm test -- src/doctor.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/doctor.ts src/doctor.test.ts
git commit -m "feat(doctor): scan Bash calls and replay past denials from transcripts"
```

---

### Task 4: Stub directory and prompt

**Files:**
- Modify: `src/doctor.ts`
- Test: `src/doctor.test.ts`

- [ ] **Step 1: Write the failing tests**

Append to `src/doctor.test.ts` (extend imports: `doctorPrompt`, `stubNames`, `writeStubs`; add `import { mkdtempSync, readFileSync, statSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path"; import { realExec } from "./exec.ts";`):

```ts
describe("stubNames", () => {
  it("one name per distinct command word, at every command position, shells excluded", () => {
    const names = stubNames([
      { command: "acme list data --app x", source: "declared" },
      { command: "acme validate config/", source: "declared" },
      { command: "yarn install --frozen-lockfile && { [ -f ../.env ] && cp ../.env .env; true; }", source: "setup" },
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
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm test -- src/doctor.test.ts`
Expected: FAIL, `stubNames` is not exported.

- [ ] **Step 3: Implement**

Add to `src/doctor.ts` (imports: `chmodSync, mkdirSync, writeFileSync` from `node:fs`; `join` from `node:path`):

```ts
/** Claude Code's Bash tool needs a real shell; a stubbed `sh` would break every call. */
export const NEVER_STUBBED = new Set(["sh", "bash", "zsh"]);

/**
 * The first word of every simple command in every candidate — after `&&`, `||`, `;` and `|`
 * too — so a compound `setup` line runs nothing real either. Words that are not plain program
 * names (`{`, `[`, a path) are skipped: they are shell syntax or already rejected.
 */
export function stubNames(candidates: Candidate[]): string[] {
  const names = new Set<string>();
  for (const c of candidates)
    for (const segment of c.command.split(/&&|\|\||;|\|/)) {
      const word = segment.trim().split(/\s+/)[0] ?? "";
      if (word && !NEVER_STUBBED.has(word) && /^[A-Za-z0-9._-]+$/.test(word)) names.add(word);
    }
  return [...names].sort();
}

/** One no-op executable per name: prints what it was asked to run and exits 0. */
export function writeStubs(dir: string, names: string[]): void {
  mkdirSync(dir, { recursive: true });
  for (const name of names) {
    const p = join(dir, name);
    writeFileSync(p, `#!/bin/sh\necho "doctor-stub: $0 $*"\nexit 0\n`);
    chmodSync(p, 0o755);
  }
}

/** The session's user prompt: the candidates, numbered, and the rule not to improvise. */
export function doctorPrompt(candidates: Candidate[]): string {
  const list = candidates.map((c, i) => `${i + 1}. ${c.command}`).join("\n");
  return [
    "You are a permissions probe. Run each command below exactly as written, one Bash call per command, in order.",
    "Do not reword, re-quote, combine, split, retry or skip any of them, and do not run any other command.",
    'A denied command is an expected result: note it and move on to the next one. After the last command, reply with the single word "done".',
    "",
    list,
    "",
  ].join("\n");
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm test -- src/doctor.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/doctor.ts src/doctor.test.ts
git commit -m "feat(doctor): stub executables and the probe prompt"
```

---

### Task 5: Classification, suggested allow line, matching deny rule

**Files:**
- Modify: `src/doctor.ts`
- Test: `src/doctor.test.ts`

- [ ] **Step 1: Write the failing tests**

Append to `src/doctor.test.ts` (extend imports: `classify`, `matchingRule`, `suggestAllow`):

```ts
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
    const r = classify([{ command: "sh tools/x.sh", source: "declared" }], [
      toolUse("t1", "sh tools/x.sh"),
      toolResult("t1", "sh: tools/x.sh: No such file or directory", true),
    ]);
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
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm test -- src/doctor.test.ts`
Expected: FAIL, `classify` is not exported.

- [ ] **Step 3: Implement**

Add to `src/doctor.ts`:

```ts
export type Verdict = "allowed" | "denied" | "untested";
export interface CandidateResult extends Candidate {
  verdict: Verdict;
}
export interface Classification {
  results: CandidateResult[];
  /** Commands the session ran that were not candidates: the model reworded something. */
  unexpected: string[];
}

/**
 * A candidate is `denied` when a call with exactly its text got the dontAsk denial, `allowed`
 * when such a call got any other result (an ordinary error means the rule let it run), and
 * `untested` when the session never made that call. First call per command wins.
 */
export function classify(candidates: Candidate[], lines: string[]): Classification {
  const byCommand = new Map<string, boolean>();
  for (const c of scanBashCalls(lines)) {
    const key = c.command.trim();
    if (!byCommand.has(key)) byCommand.set(key, c.denied);
  }
  const results = candidates.map((c): CandidateResult => {
    const denied = byCommand.get(c.command);
    return { ...c, verdict: denied === undefined ? "untested" : denied ? "denied" : "allowed" };
  });
  const wanted = new Set(candidates.map((c) => c.command));
  const unexpected = [...byCommand.keys()].filter((k) => !wanted.has(k));
  return { results, unexpected };
}

/**
 * The allow line to add: the first two words with a wildcard tail, as the base settings are
 * written (`Bash(gh pr create*)`). A command of one or two words gets the exact-or-longer form,
 * because `Bash(yarn compile *)` would not match a bare `yarn compile`.
 */
export function suggestAllow(command: string): string {
  const words = command.trim().split(/\s+/);
  const prefix = words.slice(0, 2).join(" ");
  return words.length > 2 ? `Bash(${prefix} *)` : `Bash(${prefix}*)`;
}

/**
 * The first `Bash(...)` rule whose pattern covers the command, by Claude Code's documented
 * prefix semantics: `x *` and `x:*` match `x` and `x <anything>`, `x*` matches `x<anything>`,
 * a bare pattern matches exactly. Rules for other tools never match a command.
 */
export function matchingRule(command: string, rules: string[]): string | null {
  const c = command.trim();
  for (const rule of rules) {
    const m = /^Bash\((.*)\)$/.exec(rule);
    if (!m) continue;
    const pat = m[1] ?? "";
    if (pat.endsWith(" *") || pat.endsWith(":*")) {
      const head = pat.slice(0, -2);
      if (c === head || c.startsWith(`${head} `)) return rule;
    } else if (pat.endsWith("*")) {
      if (c.startsWith(pat.slice(0, -1))) return rule;
    } else if (c === pat) return rule;
  }
  return null;
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm test -- src/doctor.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/doctor.ts src/doctor.test.ts
git commit -m "feat(doctor): classify stream results, suggest an allow line, find the deny that won"
```

---

### Task 6: Report, exit code, hash, state line

**Files:**
- Modify: `src/doctor.ts`
- Test: `src/doctor.test.ts`

- [ ] **Step 1: Write the failing tests**

Append to `src/doctor.test.ts` (extend imports: `type DoctorReport`, `doctorHash`, `doctorStateLine`, `exitCodeFor`, `renderReport`, `summarize`):

```ts
const report = (over: Partial<DoctorReport> = {}): DoctorReport => ({
  sessionId: "7f1c0000-0000-0000-0000-000000000000",
  durationMinutes: 0.4,
  costUsd: 0,
  results: [],
  rejected: [],
  unexpected: [],
  error: null,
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
    expect(text).toContain("doctor: 2 denied, 1 allowed, 1 untested, 1 rejected  (session 7f1c0000, 0.4 min)");
    expect(text).toContain("  acme list data --app x");
    expect(text).toContain('add to .foreman/settings.json allow:  "Bash(acme list *)"');
    expect(text).toContain("acme use prod");
    expect(text).toContain("denied by rule Bash(acme use *); a deny rule wins, an allow line cannot help");
    expect(text).toContain("untested\n  sh tools/validate.sh");
    expect(text).toContain("(session never ran it)");
    expect(text).toContain("rejected\n  echo $APP");
    expect(text).toContain(EXPANSION_ADVICE);
    expect(text).toContain("unexpected\n  cd tools && sh validate.sh");
  });
  it("a clean run says so; a failed run names the reason and the command to retry", () => {
    expect(renderReport(report({ results: [{ command: "ls", source: "checks", verdict: "allowed" }] }), "mc")).toBe(
      "doctor: 0 denied, 1 allowed, 0 untested, 0 rejected  (session 7f1c0000, 0.4 min)\n",
    );
    expect(renderReport(report({ sessionId: null, error: "claude exited 1: boom" }), "mc")).toBe(
      "doctor could not run: claude exited 1: boom  (run: foreman -p mc doctor)\n",
    );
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
    expect(text).toContain("already allowed by rule Bash(acme list *) yet denied; check user settings and hooks");
  });
});

describe("exitCodeFor", () => {
  it("0 clean, 1 anything to fix, 2 could not run", () => {
    expect(exitCodeFor(report())).toBe(0);
    expect(exitCodeFor(report({ results: [{ command: "x", source: "s", verdict: "allowed" }] }))).toBe(0);
    expect(exitCodeFor(report({ results: [{ command: "x", source: "s", verdict: "denied" }] }))).toBe(1);
    expect(exitCodeFor(report({ results: [{ command: "x", source: "s", verdict: "untested" }] }))).toBe(1);
    expect(exitCodeFor(report({ rejected: [{ command: "$x", source: "s", reason: "r" }] }))).toBe(1);
    expect(exitCodeFor(report({ error: "timed out" }))).toBe(2);
  });
});

describe("doctorHash", () => {
  it("changes with the settings text, the doctor block, setup or checks; stable otherwise", () => {
    const base = doctorHash('{"allow":[]}', defaultRepoConfig());
    expect(doctorHash('{"allow":[]}', defaultRepoConfig())).toBe(base);
    expect(doctorHash('{"allow":["Bash(x *)"]}', defaultRepoConfig())).not.toBe(base);
    expect(doctorHash(null, defaultRepoConfig())).not.toBe(base);
    expect(doctorHash('{"allow":[]}', repo({ setup: null }))).not.toBe(base);
    expect(doctorHash('{"allow":[]}', repo({ checks: ["true"] }))).not.toBe(base);
    expect(
      doctorHash('{"allow":[]}', repo({ doctor: { commands: ["x"], replaySessions: 20 } })),
    ).not.toBe(base);
    expect(doctorHash('{"allow":[]}', repo({ models: ["haiku"] }))).toBe(base);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("doctorStateLine", () => {
  const st = { hash: "h", ranAt: "2026-12-01T00:00:00.000Z", denied: 0, allowed: 3, untested: 0, rejected: 0, sessionId: "s", error: null };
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
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm test -- src/doctor.test.ts`
Expected: FAIL, `renderReport` is not exported.

- [ ] **Step 3: Implement**

Add to `src/doctor.ts` (import `createHash` from `node:crypto`):

```ts
export interface DoctorReport {
  /** The probe session's id; null when no session ran (nothing to test, or it failed to start). */
  sessionId: string | null;
  durationMinutes: number;
  costUsd: number;
  results: CandidateResult[];
  rejected: Rejected[];
  unexpected: string[];
  /** Why the session could not run. Set, the verdicts are meaningless and are left empty. */
  error: string | null;
  /** The composed allow and deny lists the session ran under, for the "deny wins" note. */
  allow: string[];
  deny: string[];
}

/** What `state.json` keeps of the last daemon-run doctor. */
export interface DoctorState {
  hash: string;
  /** Null while the run the hash belongs to is still in flight. */
  ranAt: string | null;
  denied: number;
  allowed: number;
  untested: number;
  rejected: number;
  sessionId: string | null;
  error: string | null;
}

export function summarize(r: DoctorReport): Pick<DoctorState, "denied" | "allowed" | "untested" | "rejected"> {
  const n = (v: Verdict) => r.results.filter((x) => x.verdict === v).length;
  return { denied: n("denied"), allowed: n("allowed"), untested: n("untested"), rejected: r.rejected.length };
}

const hint = (instance: string) => `(run: foreman -p ${instance} doctor)`;

/** Why a denied candidate was denied, and what to do: the one line under it in the report. */
function adviceFor(command: string, allow: string[], deny: string[]): string {
  const denyRule = matchingRule(command, deny);
  if (denyRule) return `denied by rule ${denyRule}; a deny rule wins, an allow line cannot help`;
  const allowRule = matchingRule(command, allow);
  if (allowRule) return `already allowed by rule ${allowRule} yet denied; check user settings and hooks`;
  return `add to .foreman/settings.json allow:  "${suggestAllow(command)}"`;
}

export function renderReport(r: DoctorReport, instance: string): string {
  if (r.error !== null) return `doctor could not run: ${r.error}  ${hint(instance)}\n`;
  const s = summarize(r);
  const session = r.sessionId ? `  (session ${r.sessionId.slice(0, 8)}, ${r.durationMinutes} min)` : "";
  const lines = [
    `doctor: ${s.denied} denied, ${s.allowed} allowed, ${s.untested} untested, ${s.rejected} rejected${session}`,
  ];
  const section = (title: string, rows: string[]) => {
    if (rows.length === 0) return;
    lines.push("", title, ...rows);
  };
  section(
    "denied",
    r.results
      .filter((x) => x.verdict === "denied")
      .flatMap((x) => [`  ${x.command}    ${x.source}`, `    ${adviceFor(x.command, r.allow, r.deny)}`]),
  );
  section(
    "untested",
    r.results
      .filter((x) => x.verdict === "untested")
      .map((x) => `  ${x.command}    ${x.source}   (session never ran it)`),
  );
  section(
    "rejected",
    r.rejected.flatMap((x) => [`  ${x.command}    ${x.source}`, `    ${x.reason}`]),
  );
  section("unexpected", r.unexpected.map((c) => `  ${c}`));
  return `${lines.join("\n")}\n`;
}

/** 0 nothing to fix; 1 a denial, an untested or a rejected candidate; 2 the session itself failed. */
export function exitCodeFor(r: DoctorReport): 0 | 1 | 2 {
  if (r.error !== null) return 2;
  const s = summarize(r);
  return s.denied + s.untested + s.rejected > 0 ? 1 : 0;
}

/**
 * What a doctor run depends on: the clone's `.foreman/settings.json` text (null when absent) and
 * the config keys that feed the candidate list. Same inputs, same hash, no new run.
 */
export function doctorHash(settingsText: string | null, repo: RepoConfig): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        settings: settingsText,
        doctor: repo.doctor,
        setup: repo.setup,
        checks: repo.checks,
      }),
    )
    .digest("hex");
}

/** The one line `status` and `next` print; null when there is nothing to say. */
export function doctorStateLine(d: DoctorState | null, instance: string): string | null {
  if (!d) return null;
  if (d.error !== null) return `doctor could not run: ${d.error}  ${hint(instance)}`;
  if (d.ranAt === null) return null;
  const parts = [
    d.denied > 0 ? `${d.denied} denied` : null,
    d.untested > 0 ? `${d.untested} untested` : null,
    d.rejected > 0 ? `${d.rejected} rejected` : null,
  ].filter((p): p is string => p !== null);
  return parts.length ? `doctor: ${parts.join(", ")}  ${hint(instance)}` : null;
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm test -- src/doctor.test.ts`
Expected: PASS. Run `pnpm lint` too: Biome will want some of the long lines wrapped; apply `pnpm biome format --write src/doctor.ts src/doctor.test.ts` if it complains, then re-run tests.

- [ ] **Step 5: Commit**

```bash
git add src/doctor.ts src/doctor.test.ts
git commit -m "feat(doctor): report rendering, exit code, input hash, status line"
```

---

### Task 7: `runDoctor` orchestration with an injected spawner

**Files:**
- Modify: `src/doctor.ts`
- Test: `src/doctor.test.ts`

- [ ] **Step 1: Write the failing tests**

Append to `src/doctor.test.ts` (extend imports: `doctorArgs`, `runDoctor`, `type DoctorDeps`; add `import { existsSync, mkdirSync, writeFileSync } from "node:fs"; import type { SpawnOptions } from "./dispatch.ts"; import { parseConfig } from "./config.ts";`):

```ts
describe("runDoctor", () => {
  function setup(settings = '{"allow":["Bash(acme list *)"],"deny":["Bash(acme use *)"]}') {
    const root = mkdtempSync(join(tmpdir(), "tt-doctor-"));
    const repoDir = join(root, "clone");
    mkdirSync(join(repoDir, ".foreman"), { recursive: true });
    writeFileSync(join(repoDir, ".foreman", "settings.json"), settings);
    const stateDir = join(root, "state");
    const cfg = parseConfig(
      JSON.stringify({ repo: "acme/widgets", host: "mac-a", repoDir, project: 1 }),
    );
    const calls: Array<{ cmd: string; args: string[]; opts: SpawnOptions }> = [];
    const deps = (stdoutLines: string[], code = 0, timedOut = false): DoctorDeps => ({
      spawn: async (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        return { code, stdout: stdoutLines.join("\n"), stderr: "", timedOut, interrupted: false };
      },
      sessions: [],
      readTranscript: () => null,
      env: { PATH: "/usr/bin", HOME: root, ANTHROPIC_API_KEY: "leak" },
      now: () => "2026-12-01T00:00:00.000Z",
      sessionId: "7f1c0000-0000-0000-0000-000000000000",
      tmpDir: join(stateDir, "doctor", "run1"),
    });
    return { cfg, stateDir, calls, deps };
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
      { cfg, repo: repoWith(["acme list data"]), targetBranch: "v2", stateDir, replay: true },
      d,
    );
    expect(r.error).toBeNull();
    expect(r.sessionId).toBe("7f1c0000-0000-0000-0000-000000000000");
    expect(r.durationMinutes).toBe(0.4);
    expect(r.results).toEqual([
      { command: "acme list data", source: "declared", verdict: "allowed" },
      { command: "yarn test", source: "checks", verdict: "denied" },
    ]);
    expect(r.allow).toContain("Bash(acme list *)");
    expect(r.deny).toContain("Bash(acme use *)");
    expect(r.deny).toContain("Bash(git push origin v2*)");

    const call = calls[0];
    expect(call?.cmd).toBe("claude");
    expect(call?.args).toEqual(doctorArgs(join(d.tmpDir, "settings.json"), d.sessionId as string, 8));
    expect(call?.opts.cwd).toBe(join(d.tmpDir, "cwd"));
    expect(call?.opts.env.PATH).toBe(`${join(d.tmpDir, "bin")}:/usr/bin`);
    expect(call?.opts.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(call?.opts.input).toContain("1. acme list data\n2. yarn test");
    expect(existsSync(d.tmpDir)).toBe(false);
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
    await runDoctor({ cfg, repo: repoWith(["acme x"]), targetBranch: "main", stateDir, replay: false }, d);
    expect(seen).toEqual(["acme", "yarn"]);
  });
  it("no candidates: no session, empty report", async () => {
    const { cfg, stateDir, calls, deps } = setup();
    const d = deps([]);
    const r = await runDoctor(
      { cfg, repo: repo({ setup: null, checks: [] }), targetBranch: "main", stateDir, replay: false },
      d,
    );
    expect(calls).toEqual([]);
    expect(r).toMatchObject({ sessionId: null, results: [], error: null });
  });
  it("rejected candidates never reach the session and are reported", async () => {
    const { cfg, stateDir, calls, deps } = setup();
    const d = deps([resultLine()]);
    const r = await runDoctor(
      { cfg, repo: repoWith(["echo $APP"]), targetBranch: "main", stateDir, replay: false },
      d,
    );
    expect(calls[0]?.opts.input).not.toContain("$APP");
    expect(r.rejected).toEqual([{ command: "echo $APP", source: "declared", reason: EXPANSION_ADVICE }]);
  });
  it("replay feeds past denials in; replay:false leaves them out", async () => {
    const { cfg, stateDir, deps } = setup();
    const d = deps([resultLine()]);
    d.sessions = [
      {
        t: "2026-11-30T00:00:00.000Z", host: "mac-a", role: "builder", issue: 611,
        sessionId: "9c2a0000-0000-0000-0000-000000000000", attempt: 1, costUsd: 0, outcome: "blocked",
        model: "x", turns: 1, durationMinutes: 1, denials: 1, subtype: "success",
      },
    ];
    d.readTranscript = (issue, id) =>
      issue === 611 && id.startsWith("9c2a") ? [toolUse("t1", "acme trace 1"), toolResult("t1", DENIAL, true)].join("\n") : null;
    const on = await runDoctor({ cfg, repo: repoWith([]), targetBranch: "main", stateDir, replay: true }, d);
    expect(on.results.map((x) => x.source)).toContain("replay 9c2a0000 #611");
    const off = await runDoctor({ cfg, repo: repoWith([]), targetBranch: "main", stateDir, replay: false }, d);
    expect(off.results.map((x) => x.source)).not.toContain("replay 9c2a0000 #611");
  });
  it("a session with no result line, a non-zero exit or a timeout is an error, never all clear", async () => {
    const { cfg, stateDir, deps } = setup();
    const run = (lines: string[], code: number, timedOut: boolean) =>
      runDoctor({ cfg, repo: repoWith(["acme x"]), targetBranch: "main", stateDir, replay: false }, deps(lines, code, timedOut));
    expect((await run([], 1, false)).error).toMatch(/claude exited 1/);
    expect((await run([toolUse("t1", "acme x"), toolResult("t1", "ok")], 0, true)).error).toBe("timed out");
    expect((await run([], 0, false)).error).toMatch(/no result/);
  });
  it("a bad .foreman/settings.json is an error that names the file", async () => {
    const { cfg, stateDir, deps } = setup('{"allow":"x"}');
    const r = await runDoctor({ cfg, repo: repoWith(["acme x"]), targetBranch: "main", stateDir, replay: false }, deps([resultLine()]));
    expect(r.error).toMatch(/settings\.json/);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm test -- src/doctor.test.ts`
Expected: FAIL, `runDoctor` is not exported.

- [ ] **Step 3: Implement**

Add to `src/doctor.ts` (imports: `existsSync, readFileSync, rmSync` from `node:fs`; `randomUUID` from `node:crypto`; `type ForemanConfig` from `./config.ts`; `childEnv, parseResult, type Spawner, trustWorktree` from `./dispatch.ts`; `writeSessionFiles` from `./prompts.ts`):

```ts
export interface DoctorRun {
  cfg: ForemanConfig;
  repo: RepoConfig;
  targetBranch: string;
  stateDir: string;
  /** Mine past sessions' transcripts for denials (`--replay 0` and tests turn it off). */
  replay: boolean;
}

export interface DoctorDeps {
  spawn: Spawner;
  /** `sessions.log`, for replay. */
  sessions: SessionLogEntry[];
  /** The transcript of one past session, or null when it is gone. */
  readTranscript: (issue: number, sessionId: string) => string | null;
  env: NodeJS.ProcessEnv;
  now: () => string;
  /** The probe session's id; `randomUUID()` when absent. */
  sessionId?: string;
  /** Where the settings, stubs and cwd for this run live; removed afterwards. */
  tmpDir: string;
}

export const DOCTOR_TIMEOUT_MS = 15 * 60_000;

/** The builder's argv minus the outcome schema and the role prompt, pinned to the cheapest model. */
export function doctorArgs(settingsPath: string, sessionId: string, maxTurns: number): string[] {
  return [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--max-turns",
    String(maxTurns),
    "--permission-mode",
    "dontAsk",
    "--permission-prompts",
    "none",
    "--setting-sources",
    "user,project",
    "--settings",
    settingsPath,
    "--session-id",
    sessionId,
    "--model",
    "haiku",
    "--effort",
    "low",
    "--tools",
    "Bash",
  ];
}

function emptyReport(): DoctorReport {
  return {
    sessionId: null,
    durationMinutes: 0,
    costUsd: 0,
    results: [],
    rejected: [],
    unexpected: [],
    error: null,
    allow: [],
    deny: [],
  };
}

/**
 * One probe session: the builder's composed settings from the clone's `.foreman/`, a stub for
 * every command word first on `PATH`, the candidates as the prompt, the stream classified.
 * Never throws: whatever goes wrong lands in `error`, so a caller can never read a crash as
 * "all clear".
 */
export async function runDoctor(run: DoctorRun, deps: DoctorDeps): Promise<DoctorReport> {
  const report = emptyReport();
  const replay = run.replay
    ? replayCandidates(deps.sessions, run.repo.doctor.replaySessions, deps.readTranscript)
    : [];
  const { candidates, rejected } = collectCandidates(run.repo, replay);
  report.rejected = rejected;
  if (candidates.length === 0) return report;
  const dir = deps.tmpDir;
  try {
    mkdirSync(dir, { recursive: true });
    let settingsPath: string;
    try {
      // The clone's `.foreman/`, as the daemon reads it at dispatch; `worktreeDenies` for the
      // clone are harmless here. The role prompt it also writes is unused.
      settingsPath = writeSessionFiles(dir, run.cfg.repoDir, "builder", run.repo, run.targetBranch)
        .settingsPath;
    } catch (err) {
      report.error = err instanceof Error ? err.message : String(err);
      return report;
    }
    const composed = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      permissions: { allow: string[]; deny: string[] };
    };
    report.allow = composed.permissions.allow;
    report.deny = composed.permissions.deny;
    const bin = join(dir, "bin");
    writeStubs(bin, stubNames(candidates));
    const cwd = join(dir, "cwd");
    mkdirSync(cwd, { recursive: true });
    trustWorktree(cwd);
    const sessionId = deps.sessionId ?? randomUUID();
    const r = await deps.spawn("claude", doctorArgs(settingsPath, sessionId, candidates.length * 2 + 4), {
      cwd,
      env: childEnv(deps.env, { PATH: `${bin}:${deps.env.PATH ?? ""}` }),
      input: doctorPrompt(candidates),
      timeoutMs: DOCTOR_TIMEOUT_MS,
    });
    const lines = r.stdout.split("\n");
    const parsed = parseResult(r.stdout, r.timedOut);
    report.sessionId = parsed.sessionId || sessionId;
    report.costUsd = parsed.costUsd;
    report.durationMinutes = Math.round(parsed.durationMs / 6_000) / 10;
    if (r.timedOut) report.error = "timed out";
    else if (r.code !== 0) report.error = `claude exited ${r.code}: ${r.stderr.trim().slice(-500)}`;
    else if (parsed.subtype === "no_result") report.error = "no result line from claude";
    if (report.error !== null) return report;
    const c = classify(candidates, lines);
    report.results = c.results;
    report.unexpected = c.unexpected;
    return report;
  } catch (err) {
    report.error = err instanceof Error ? err.message : String(err);
    return report;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
```

`parseResult` returns `subtype: "no_result"` when no result line parses (`src/dispatch.ts:231-236`). `trustWorktree` writes `~/.claude.json`; in tests `HOME` is not what `homedir()` reads, so pass a `claudeJson` path: change the call to `trustWorktree(cwd, join(deps.env.HOME ?? homedir(), ".claude.json"))` and import `homedir` from `node:os`. The test's `env.HOME` is the temp root, so the test never touches the real file.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm test -- src/doctor.test.ts && pnpm typecheck && pnpm lint`
Expected: PASS. Fix the `trustWorktree` signature mismatch if `typecheck` flags it (its second parameter is already `claudeJson = join(homedir(), ".claude.json")`, so passing a path is valid).

- [ ] **Step 5: Commit**

```bash
git add src/doctor.ts src/doctor.test.ts
git commit -m "feat(doctor): runDoctor — one probe session with stubbed PATH"
```

---

### Task 8: `state.json`, `status`, the page

**Files:**
- Modify: `src/state-file.ts:311-350` (schema + `initialState`)
- Modify: `src/status.ts:52-115` (`StatusReport`), `:142-245` (`describeStatus`), `:261-330` (`formatStatus`)
- Modify: `src/web.html:447-459` (`bannerRows`)
- Test: `src/state-file.test.ts`, `src/status.test.ts`, `src/web.test.ts`

- [ ] **Step 1: Write the failing tests**

Append to `src/state-file.test.ts` inside `describe("state file", ...)`:

```ts
  it("doctor is optional for older files and round-trips when set", () => {
    const dir = mkdtempSync(join(tmpdir(), "tt-state-"));
    const { doctor: _omit, ...older } = base();
    writeFileSync(statePath(dir), JSON.stringify(older));
    expect(readState(dir)?.doctor).toBeNull();
    const doctor = {
      hash: "h",
      ranAt: "2026-12-01T00:00:00.000Z",
      denied: 1,
      allowed: 2,
      untested: 0,
      rejected: 0,
      sessionId: "s",
      error: null,
    };
    writeState(dir, { ...base(), doctor });
    expect(readState(dir)?.doctor).toEqual(doctor);
  });
```

Append to `src/status.test.ts` a new describe (reuse the file's `input` and `state` helpers):

```ts
describe("describeStatus doctor", () => {
  const doctor = {
    hash: "h",
    ranAt: "2026-09-04T04:30:00.000Z",
    denied: 3,
    allowed: 5,
    untested: 1,
    rejected: 0,
    sessionId: "7f1c0000",
    error: null,
  };
  it("passes state.doctor through and prints one line when there is something to fix", () => {
    const r = describeStatus(input({ instance: "mc", state: { ...state(), doctor } }));
    expect(r.doctor).toEqual(doctor);
    expect(formatStatus(r)).toContain("doctor: 3 denied, 1 untested  (run: foreman -p mc doctor)");
  });
  it("prints nothing for a clean run or no run", () => {
    const clean = { ...doctor, denied: 0, untested: 0 };
    expect(formatStatus(describeStatus(input({ state: { ...state(), doctor: clean } })))).not.toContain("doctor");
    expect(describeStatus(input()).doctor).toBeNull();
  });
});
```

Append to `src/web.test.ts` next to the `r.attention?.banners` assertion (around line 673):

```ts
  it("the page shows the doctor banner", () => {
    expect(html).toContain("r.doctor");
    expect(html).toContain("foreman doctor");
  });
```

(`html` is however that test file reads `src/web.html`; follow the sibling test at line 651.)

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm test -- src/state-file.test.ts src/status.test.ts src/web.test.ts`
Expected: FAIL on the three new tests.

- [ ] **Step 3: Implement**

`src/state-file.ts`: add after `pauseReason` in `ForemanStateSchema`:

```ts
  /**
   * The last daemon-run `foreman doctor`: what it tested and what it found. Null until the
   * daemon has run one; older state.json files predate the field and the default keeps them readable.
   */
  doctor: DoctorStateSchema.nullable().default(null),
```

and above `ForemanStateSchema`:

```ts
export const DoctorStateSchema = z.object({
  hash: z.string(),
  ranAt: z.string().nullable(),
  denied: z.number().int(),
  allowed: z.number().int(),
  untested: z.number().int(),
  rejected: z.number().int(),
  sessionId: z.string().nullable(),
  error: z.string().nullable(),
});
```

In `initialState`, add `doctor: null,` after `budget: null,`. The `DoctorState` interface in `src/doctor.ts` must stay structurally identical to this schema; in `src/doctor.ts` replace the interface with `export type DoctorState = z.infer<typeof DoctorStateSchema>;` importing `DoctorStateSchema` from `./state-file.ts` (and `z` is not needed there). `state-file.ts` must not import `doctor.ts` (keep the dependency one-way).

`src/status.ts`: in `StatusReport`, after `budget`:

```ts
  /** The last daemon-run doctor; `formatStatus` and the page print it only when there is something to fix. */
  doctor: ForemanState["doctor"];
```

In `describeStatus`'s return, after `budget: s?.budget ?? null,`:

```ts
    doctor: s?.doctor ?? null,
```

In `formatStatus`, after the `waiting` line (the last `lines.push` that uses `r.board?.waiting`) and before the function returns:

```ts
  const doctor = doctorStateLine(r.doctor, r.instance);
  if (doctor) lines.push(doctor);
```

Import `doctorStateLine` from `./doctor.ts`. (`doctor.ts` imports `dispatch.ts` and `prompts.ts`; `status.ts` is imported by `web.ts` and `cli/ctl.ts`; no cycle.) Check `r.instance` is set: `describeStatus` sets `instance: i.instance ?? ""`, and `cli/ctl.ts` does not pass `instance` into `statusReport()` today, so add `instance: instance.name,` to the `describeStatus({...})` call in `src/cli/ctl.ts:47-62`.

`src/web.html`, inside `bannerRows(r)` after the `r.stopping` row:

```js
    if (r.doctor?.error) rows.push({ cls: "warn", text: `doctor could not run: ${esc(r.doctor.error)}`, fix: `foreman -p ${esc(r.instance)} doctor` });
    else if (r.doctor && r.doctor.ranAt && r.doctor.denied + r.doctor.untested + r.doctor.rejected > 0) rows.push({ cls: "bad", text: `doctor: ${esc(r.doctor.denied)} denied, ${esc(r.doctor.untested)} untested, ${esc(r.doctor.rejected)} rejected — a builder will block on these`, fix: `foreman -p ${esc(r.instance)} doctor` });
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm test -- src/state-file.test.ts src/status.test.ts src/web.test.ts src/doctor.test.ts && pnpm typecheck`
Expected: PASS. If `web.test.ts` builds a full `StatusReport` literal (line 42 area), add `doctor: null` to it.

- [ ] **Step 5: Commit**

```bash
git add src/state-file.ts src/state-file.test.ts src/status.ts src/status.test.ts src/web.html src/web.test.ts src/doctor.ts src/cli/ctl.ts
git commit -m "feat(doctor): doctor result in state.json, status and the page"
```

---

### Task 9: Daemon scheduling in `runOnce`

**Files:**
- Modify: `src/doctor.ts` (`scheduleDoctor`, `realDoctor`)
- Modify: `src/loop.ts:77-122` (`Ctx`), `:123-178` (`realCtx`), `:1235-1265` (`runOnce`)
- Test: `src/doctor.test.ts`, `src/loop.test.ts`

- [ ] **Step 1: Write the failing tests**

Append to `src/doctor.test.ts` (extend imports: `scheduleDoctor`):

```ts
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
    const run = () => new Promise<DoctorReport>((r) => (resolve = r));
    expect(scheduleDoctor({ state: st, hash: "h1", now: () => "2026-12-01T00:00:00.000Z", run })).toBe(true);
    expect(st.read()).toEqual({ hash: "h1", ranAt: null, denied: 0, allowed: 0, untested: 0, rejected: 0, sessionId: null, error: null });
    // Same hash while in flight: nothing new is started.
    expect(scheduleDoctor({ state: st, hash: "h1", now: () => "x", run })).toBe(false);
    resolve(report({ results: [{ command: "a", source: "s", verdict: "denied" }] }));
    await new Promise((r) => setTimeout(r, 0));
    expect(st.read()).toMatchObject({ hash: "h1", ranAt: "2026-12-01T00:00:00.000Z", denied: 1, sessionId: "7f1c0000-0000-0000-0000-000000000000", error: null });
  });
  it("an unchanged hash never runs; a thrown run is recorded as an error", async () => {
    const st = store();
    st.patch({ doctor: { hash: "h1", ranAt: "t", denied: 0, allowed: 1, untested: 0, rejected: 0, sessionId: "s", error: null } });
    expect(scheduleDoctor({ state: st, hash: "h1", now: () => "x", run: async () => report() })).toBe(false);
    expect(scheduleDoctor({ state: st, hash: "h2", now: () => "x", run: async () => { throw new Error("boom"); } })).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(st.read()).toMatchObject({ hash: "h2", error: "boom" });
  });
});
```

Append to `src/loop.test.ts` a new describe (uses the file's `ctx`, `memState`, `fakeGh` helpers; look at an existing `runOnce` test near line 1875 for how preflight is satisfied — reuse the same `exec` double and `stateDir()` fixture it uses):

```ts
describe("runOnce doctor", () => {
  it("runs the doctor once per settings hash, in the background, and only with a state store", async () => {
    const { gh } = fakeGh([]);
    const mem = memState();
    let runs = 0;
    const doctor = async () => {
      runs++;
      return {
        sessionId: "s", durationMinutes: 0, costUsd: 0, results: [], rejected: [], unexpected: [],
        error: null, allow: [], deny: [],
      };
    };
    const c = ctx({ gh, exec: okExec, stateDir: stateDir(), planFiles: async () => [], state: mem.store, doctor });
    await runOnce(c);
    await runOnce(c);
    expect(runs).toBe(1);
    expect((mem.get().doctor as { hash: string }).hash).toMatch(/^[0-9a-f]{64}$/);
    // The settings file changing is a new hash.
    const c2 = ctx({ ...c, readFile: (p) => (p.endsWith("/.foreman/settings.json") ? '{"allow":["Bash(x *)"]}' : null) });
    await runOnce(c2);
    expect(runs).toBe(2);
    // No store (--once, tests): never runs.
    await runOnce(ctx({ gh, exec: okExec, stateDir: stateDir(), planFiles: async () => [], state: null, doctor }));
    expect(runs).toBe(2);
  });
});
```

`okExec` and `stateDir()` are whatever that file already names its passing exec double and temp state dir; copy the names from the test at `src/loop.test.ts:1875`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm test -- src/doctor.test.ts src/loop.test.ts`
Expected: FAIL, `scheduleDoctor` not exported; loop test fails to typecheck on `doctor` in `Ctx`.

- [ ] **Step 3: Implement**

Add to `src/doctor.ts` (imports: `log` from `./log.ts`; `readSessions, appendSession` from `./sessions.ts`; `transcriptPath` from `./dispatch.ts`; `REPO_DIRNAME` from `./repo-config.ts`; `realSpawn` from `./dispatch.ts`):

```ts
/**
 * Starts a run when the inputs changed since the last one, and never awaits it: the tick goes
 * on. The hash is recorded first, so one bad run does not start another every tick; the summary
 * lands on `state.doctor` when the run ends. Returns whether a run was started.
 */
export function scheduleDoctor(o: {
  state: { get(): { doctor: DoctorState | null }; patch(p: { doctor: DoctorState }): unknown };
  hash: string;
  now: () => string;
  run: () => Promise<DoctorReport>;
}): boolean {
  if (o.state.get().doctor?.hash === o.hash) return false;
  const pending: DoctorState = {
    hash: o.hash,
    ranAt: null,
    denied: 0,
    allowed: 0,
    untested: 0,
    rejected: 0,
    sessionId: null,
    error: null,
  };
  o.state.patch({ doctor: pending });
  void o.run().then(
    (r) => {
      o.state.patch({
        doctor: { ...pending, ...summarize(r), ranAt: o.now(), sessionId: r.sessionId, error: r.error },
      });
      log("info", "doctor finished", { ...summarize(r), error: r.error, sessionId: r.sessionId });
    },
    (err) => {
      const error = err instanceof Error ? err.message : String(err);
      o.state.patch({ doctor: { ...pending, ranAt: o.now(), error } });
      log("warn", "doctor failed", { error });
    },
  );
  return true;
}

/** The clone's `.foreman/settings.json` text, as `doctorHash` wants it. */
export function repoSettingsText(repoDir: string, readFile: (p: string) => string | null): string | null {
  return readFile(join(repoDir, REPO_DIRNAME, "settings.json"));
}

/**
 * Production wiring: real spawner, `sessions.log`, Claude Code's transcripts under the
 * instance's worktrees, a fresh temp dir under `<stateDir>/doctor/`. Logs the run to
 * `sessions.log` as role `doctor`, issue 0, so it counts against the daily cap like any session.
 */
export async function realDoctor(run: DoctorRun, spawn: Spawner = realSpawn): Promise<DoctorReport> {
  const readTranscript = (issue: number, sessionId: string): string | null => {
    const p = transcriptPath(join(run.cfg.workDir, String(issue)), sessionId);
    return existsSync(p) ? readFileSync(p, "utf8") : null;
  };
  const started = Date.now();
  const report = await runDoctor(run, {
    spawn,
    sessions: readSessions(run.stateDir),
    readTranscript,
    env: process.env,
    now: () => new Date().toISOString(),
    tmpDir: join(run.stateDir, "doctor", randomUUID()),
  });
  if (report.sessionId !== null)
    appendSession(run.stateDir, {
      t: new Date().toISOString(),
      host: run.cfg.host,
      role: DOCTOR_ROLE,
      issue: 0,
      sessionId: report.sessionId,
      attempt: 1,
      costUsd: report.costUsd,
      outcome: report.error === null ? "doctor" : "doctor_failed",
      title: "foreman doctor",
      model: "haiku",
      turns: 0,
      durationMinutes: report.durationMinutes || Math.round((Date.now() - started) / 6_000) / 10,
      denials: summarize(report).denied,
      subtype: report.error === null ? "success" : "error",
    });
  return report;
}
```

`src/loop.ts`:

In `Ctx`, after `hookLog`:

```ts
  /**
   * Runs one `foreman doctor` against the clone's `.foreman/`; absent in tests that do not care.
   * `runOnce` starts it in the background whenever `doctorHash` changes, never gating a claim.
   */
  doctor?: () => Promise<DoctorReport>;
```

In `realCtx`, after `hookLog,` in the object literal:

```ts
    doctor: () =>
      realDoctor({
        cfg,
        repo,
        targetBranch: ctx.targetBranch || "main",
        stateDir,
        replay: true,
      }),
```

In `runOnce`, right after the `if (!pre.ok) { ... return ... }` block and before `const before = await graphqlBudget(ctx.exec);`:

```ts
  // Preflight has just confirmed `claude` and `gh` work, so this is the first safe moment. In
  // the background: a denial is a warning on the page, never a reason to skip a claim.
  if (ctx.state && ctx.doctor) {
    const hash = doctorHash(repoSettingsText(ctx.cfg.repoDir, ctx.readFile), ctx.repo);
    if (scheduleDoctor({ state: ctx.state, hash, now: ctx.now, run: ctx.doctor }))
      log("info", "doctor started", { hash: hash.slice(0, 12) });
  }
```

Imports in `loop.ts`: `type DoctorReport, doctorHash, realDoctor, repoSettingsText, scheduleDoctor` from `./doctor.ts`.

The `state` type on `Ctx` is `Pick<StateStore, "patch" | "get"> | null`; `scheduleDoctor`'s parameter type is structurally satisfied by it because `ForemanState` has `doctor` (Task 8) and `patch` takes `Partial<ForemanState>`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm test -- src/doctor.test.ts src/loop.test.ts && pnpm typecheck && pnpm lint`
Expected: PASS. If the loop test's `runOnce` short-circuits before the doctor block because preflight fails in the fixture, look at how the test at `src/loop.test.ts:1875` gets past preflight and copy its setup exactly.

- [ ] **Step 5: Commit**

```bash
git add src/doctor.ts src/doctor.test.ts src/loop.ts src/loop.test.ts
git commit -m "feat(doctor): the daemon runs the doctor in the background when its inputs change"
```

---

### Task 10: The `doctor` subcommand, `--replay`, the `next` line, the `init` hint

**Files:**
- Modify: `src/cli/args.ts:3-24` (`COMMANDS`), `:34-50` (`USAGE`), `:52-68` (`OPTIONS`)
- Create: `src/cli/doctor.ts`
- Modify: `src/cli/main.ts:108-148`
- Modify: `src/cli/ctl.ts:80-105` (`next`)
- Modify: `src/bootstrap/init.ts:52-60`
- Test: `src/cli/args.test.ts`, `src/bootstrap/bootstrap.test.ts`

- [ ] **Step 1: Write the failing tests**

Append to `src/cli/args.test.ts` inside `describe("parseCli", ...)`:

```ts
  it("doctor takes --json and --replay <n>", () => {
    expect(parseCli(["-p", "mc", "doctor", "--json", "--replay", "0"])).toMatchObject({
      instance: "mc",
      cmd: "doctor",
      args: { json: true, replay: "0" },
    });
  });
```

Append to `src/bootstrap/bootstrap.test.ts` inside `describe("scaffold", ...)`:

```ts
  it("the scaffolded config.json carries an empty doctor block", () => {
    const dir = mkdtempSync(join(tmpdir(), "repo-"));
    scaffoldRepoDir(dir);
    expect(JSON.parse(readFileSync(join(dir, ".foreman", "config.json"), "utf8")).doctor).toEqual({
      commands: [],
      replaySessions: 20,
    });
  });
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm test -- src/cli/args.test.ts src/bootstrap/bootstrap.test.ts`
Expected: the args test FAILS with `unknown command "doctor"`; the scaffold test PASSES already (Task 1 made `defaultRepoConfig()` carry it). Keep it as a regression guard.

- [ ] **Step 3: Implement**

`src/cli/args.ts`: add `"doctor",` to `COMMANDS` after `"cap",`. Add to `OPTIONS`: `replay: { type: "string" },`. Add to `USAGE` after the `effort` line:

```
  foreman [-p <name>] doctor [--json] [--replay <n>]   which declared commands the permissions would deny
```

Create `src/cli/doctor.ts`:

```ts
import { loadConfig } from "../config.ts";
import { exitCodeFor, realDoctor, renderReport } from "../doctor.ts";
import { realExec } from "../exec.ts";
import { GitHub } from "../github.ts";
import type { Instance } from "../instance.ts";
import { loadRepoConfigSafe, resolveTargetBranch } from "../repo-config.ts";

/**
 * `foreman -p <name> doctor`: one probe session in the foreground, the report on stdout, the
 * exit code from the report (0 clean, 1 something to fix, 2 the session failed). A bad
 * `.foreman/config.json` warns and falls back to defaults like every control command; the
 * target branch falls back to `main` when `gh` cannot say, because it only shapes deny rules.
 */
export async function runDoctorCommand(
  instance: Instance,
  o: { json: boolean; replay: boolean },
  out: (s: string) => void,
): Promise<number> {
  const cfg = loadConfig(instance.configPath);
  const { config: repo, error } = loadRepoConfigSafe(cfg.repoDir);
  if (error) process.stderr.write(`warning: ${error}; using defaults\n`);
  let targetBranch = "main";
  try {
    const gh = new GitHub({ repo: cfg.repo, owner: cfg.owner, project: cfg.project }, realExec, true);
    targetBranch = await resolveTargetBranch(repo, () => gh.defaultBranch());
  } catch {
    process.stderr.write("warning: could not resolve the target branch; assuming main\n");
  }
  const report = await realDoctor({ cfg, repo, targetBranch, stateDir: instance.dir, replay: o.replay });
  out(o.json ? JSON.stringify(report, null, 2) : renderReport(report, instance.name).trimEnd());
  return exitCodeFor(report);
}
```

`src/cli/main.ts`: import `runDoctorCommand` from `./doctor.ts`; add a case after `"cap"`'s block (before `case "logs"`):

```ts
    case "doctor":
      return runDoctorCommand(
        instance,
        { json: b("json"), replay: s("replay") !== "0" },
        out,
      );
```

`src/cli/ctl.ts`: import `doctorStateLine` from `../doctor.ts`; at the end of `next()` after `process.stdout.write(formatNext(...))`:

```ts
    const doctor = doctorStateLine(readState(STATE_DIR)?.doctor ?? null, instance.name);
    if (doctor) process.stdout.write(`${doctor}\n`);
```

`src/bootstrap/init.ts`: after the `scaffold` `out(...)` call:

```ts
  if (scaffold.written.includes(".foreman/config.json"))
    out(
      `declare the commands your roles run under doctor.commands in .foreman/config.json, then: foreman -p ${instance.name} doctor`,
    );
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm test && pnpm typecheck && pnpm lint && pnpm build`
Expected: all green. Then smoke the binary from source against the fixture-free path:

```bash
pnpm dev -- help | grep doctor
```

Expected: the USAGE line prints.

- [ ] **Step 5: Commit**

```bash
git add src/cli/args.ts src/cli/args.test.ts src/cli/doctor.ts src/cli/main.ts src/cli/ctl.ts src/bootstrap/init.ts src/bootstrap/bootstrap.test.ts
git commit -m "feat(doctor): foreman doctor subcommand, next line, init hint"
```

---

### Task 11: README

**Files:**
- Modify: `README.md:434-476` (config table), `:504-530` (after `settings.json`), `:994-1044` (troubleshooting), the command list wherever `effort` is documented in §7.

- [ ] **Step 1: Config table**

In the defaults JSON block add `"doctor": { "commands": [], "replaySessions": 20 }` after `"models"`. Add two rows to the table after `targetBranch`:

```
| `doctor.commands` | `[]` | Commands the roles are expected to run, tested by `foreman doctor` against the composed permissions. `setup` and `checks` are always tested. |
| `doctor.replaySessions` | 20 | How many recent sessions' transcripts the doctor mines for commands that were denied; 0 disables it. |
```

- [ ] **Step 2: A `foreman doctor` section**

Insert after the `settings.json` subsection, before `### Hooks`:

````markdown
### `foreman doctor`

A role session runs in `--permission-mode dontAsk`: a Bash command the composed allow list does
not cover is denied, and the builder ends the task `blocked` for permissions alone. `foreman -p
<name> doctor` finds those gaps first.

```
foreman -p mc doctor
doctor: 2 denied, 9 allowed, 0 untested, 1 rejected  (session 7f1c0000, 0.4 min)

denied
  acme list data --app widgets    declared
    add to .foreman/settings.json allow:  "Bash(acme list *)"
  yarn compile    checks
    add to .foreman/settings.json allow:  "Bash(yarn compile*)"

rejected
  acme list data --app $APP    declared
    shell expansion is refused in dontAsk mode; move it under tools/ and declare `sh tools/<script>`
```

What it tests: every entry of `doctor.commands` in `config.json`, plus `setup` and `checks`,
plus every command a past session was denied (read from the last `doctor.replaySessions`
sessions' Claude Code transcripts; `--replay 0` skips that). It runs one short `claude -p`
session with exactly the settings a builder gets, in an empty directory, with a stub executable
first on `PATH` for every command word, so the verdicts are real and nothing publishes,
installs or pushes. A command that contains `$VAR`, `$(…)` or backticks is rejected before the
session runs: `dontAsk` refuses shell expansion whatever the allow list says, so the fix is a
script under `tools/`. A command the session never ran is `untested`, never `allowed`.

Exit code 0 when nothing is denied, untested or rejected; 1 otherwise; 2 when the session
itself could not run. `--json` prints the structured report.

The daemon runs the same probe in the background at start and whenever `.foreman/settings.json`,
`doctor`, `setup` or `checks` change in the clone, and shows the result as one line in `status`
and `next` and a banner on the page. It never gates a claim. The run is logged to `sessions.log`
as role `doctor` and counts against the daily cap.
````

- [ ] **Step 3: Troubleshooting**

Add a bullet to §10 after the `gh` write denial bullet:

```markdown
- **A builder ends `blocked` with "permission denied" in its notes.** Run `foreman -p <name>
  doctor`: it lists every declared and previously denied command the current settings refuse,
  with the allow line to add. If the command contains `$VAR` or `$(…)`, no allow line helps —
  `dontAsk` refuses shell expansion; move it into a script under `tools/`.
```

- [ ] **Step 4: Command list in §7**

Where §7 lists the control commands (search for `foreman -p <name> effort`), add a line for `doctor` in the same style, pointing at the section above.

- [ ] **Step 5: Commit**

```bash
git add README.md
git commit -m "docs(doctor): foreman doctor, config keys, troubleshooting"
```

---

### Task 12: Drive it live on mc-v2

Not a test; a checklist. The live session costs one haiku session on the subscription.

- [ ] **Step 1: Link and build**

```bash
cd /Users/coreys/apptree/upgrade/foreman && pnpm build && npm link
```

- [ ] **Step 2: Declare MC v2's list**

In `/Users/coreys/apptree/upgrade/maintenanceconnection-r7-v2/.foreman/config.json` add, without committing yet:

```json
"doctor": {
  "commands": [
    "apptree auth status",
    "apptree validate config/",
    "apptree contract emit --help",
    "apptree list ls --app coreys.mc.v2",
    "sh tools/validate.sh",
    "apptree use prod",
    "apptree list data --app $APP"
  ]
}
```

The last two are deliberate: one hits a deny rule, one is rejected.

- [ ] **Step 3: Run**

```bash
foreman -p mc-v2 doctor
echo "exit $?"
```

Expected, on this Mac: `yarn lint`, `yarn compile`, `yarn test` and `yarn install …` report **allowed** (your user settings allow `yarn`); `apptree use prod` is **denied** with "denied by rule Bash(apptree use *); a deny rule wins"; `apptree list data --app $APP` is **rejected** with the expansion advice; the `apptree` commands covered by MC's allow list are **allowed**; replay rows appear with `replay <id> #<issue>` sources for MC#606/611/612/613-era denials, most of them now allowed. Exit code 1 (the deliberate deny and rejection).

If any candidate is **untested**, open the session's transcript (`~/.claude/projects/-Users-coreys-.foreman-mc-v2-doctor-<id>-cwd/…` or wherever Claude Code put it; the `unexpected` section shows what the model ran instead) and tighten `doctorPrompt` until the model runs the list verbatim. Record what changed in the commit.

- [ ] **Step 4: Daemon path**

```bash
foreman -p mc-v2 restart
sleep 90
foreman -p mc-v2 status | grep doctor
grep '"role":"doctor"' ~/.foreman/mc-v2/sessions.log | tail -1
```

Expected: the status line names the denied and rejected counts; one `doctor` line in `sessions.log`. Open the page and check the banner. Then remove the two deliberate entries from `config.json`, wait a tick, and confirm `status` goes quiet.

- [ ] **Step 5: Commit the MC list in the MC repo, on the `v2` branch, as its own PR** (outside this plan's repository).

- [ ] **Step 6: Final gate here**

```bash
pnpm lint && pnpm typecheck && pnpm test && pnpm build
git log --oneline main..HEAD
```

Then finish with `superpowers:finishing-a-development-branch`.
