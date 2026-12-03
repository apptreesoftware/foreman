import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ForemanConfig } from "./config.ts";
import {
  childEnv,
  parseResult,
  realSpawn,
  type Spawner,
  transcriptPath,
  trustWorktree,
} from "./dispatch.ts";
import { log } from "./log.ts";
import { writeSessionFiles } from "./prompts.ts";
import { REPO_DIRNAME, type RepoConfig } from "./repo-config.ts";
import { appendSession, readSessions, type SessionLogEntry } from "./sessions.ts";
import { type DoctorReportFile, DoctorReportFileSchema, type DoctorState } from "./state-file.ts";

export type { DoctorState } from "./state-file.ts";

/** One command the doctor will try, and where it came from. */
export interface Candidate {
  command: string;
  /** `declared`, `checks`, or `replay <session8> #<issue>`. */
  source: string;
}
export interface Rejected extends Candidate {
  reason: string;
}

export const EXPANSION_ADVICE =
  "shell expansion is refused in dontAsk mode; move it under tools/ and declare `sh tools/<script>`";

export const ABSOLUTE_PATH_ADVICE =
  "absolute path; the doctor finds commands through PATH, so name the command instead";
export const LOGIN_SHELL_ADVICE =
  "login shell; macOS path_helper reorders PATH, so the doctor's stubs would be bypassed; drop -l";

export const UNSTUBBED_CODE_ADVICE =
  "runs code through a shell or node that the doctor cannot stub; move it under tools/ as a plain script, or drop it";

const SHELLS = new Set(["sh", "bash", "zsh"]);
const CODE_RUNNERS = new Set([...SHELLS, "node"]);
const INLINE_CODE_FLAGS = ["-e", "-c", "-p", "--eval", "--print"];

/** A path that leaves the probe's cwd: absolute, home-relative or up a level. */
const outsideProbe = (w: string) => /^[/~]|^\.\./.test(w);

/**
 * Whether one simple command would run real code the doctor cannot stub: `claude` itself; a
 * shell or `node` given inline code (`-c`, `-e`, `-p`, `--eval`, `--print`, or a shell flag
 * cluster holding `c`, as in `-xc`) or a script outside the probe; or `cd`/`pushd` out of the
 * probe (bare `cd` goes home), after which a relative script is no longer the probe's.
 */
function runsUnstubbedCode([program = "", ...rest]: string[]): boolean {
  const args = rest.map((w) => w.replace(/^['"]+/, ""));
  if (program === "claude") return true;
  if (program === "cd" || program === "pushd")
    return program === "cd" && args.length === 0 ? true : outsideProbe(args[0] ?? "");
  if (!CODE_RUNNERS.has(program)) return false;
  return args.some(
    (w) =>
      INLINE_CODE_FLAGS.some((f) => w.startsWith(f)) ||
      (SHELLS.has(program) && /^-[A-Za-z]*c[A-Za-z]*$/.test(w)) ||
      outsideProbe(w),
  );
}

/** `-l`, `-lc`, `-cl`, `--login`: a flag that makes a shell a login shell. */
const isLoginFlag = (w: string) => w === "--login" || /^-[A-Za-z]*l[A-Za-z]*$/.test(w);

/**
 * Why a candidate is not worth dispatching: no allow line fixes it. `$NAME`, `${…}`, `$(…)`,
 * `$!` and backticks are refused outright by `--permission-mode dontAsk`. An absolute path at
 * any command position bypasses the stub directory on `PATH`, so the doctor would run the real
 * binary; so does a login shell (`bash -lc …`), whose `path_helper` puts the system directories
 * ahead of the stubs. The shells, `node` and `claude` are never stubbed, so a candidate that hands
 * them code to run (see `runsUnstubbedCode`) is refused too.
 */
export function rejectReason(command: string): string | null {
  const c = command.trim();
  if (!c) return "empty command";
  const programs = commandParts(c).map(programWords);
  if (programs.some((w) => w[0]?.startsWith("/"))) return ABSOLUTE_PATH_ADVICE;
  if (/\$[\w{(!?@#*-]|`/.test(c)) return EXPANSION_ADVICE;
  for (const [program = "", ...rest] of programs) {
    if (!SHELLS.has(program)) continue;
    for (const w of rest) {
      if (!w.startsWith("-")) break;
      if (isLoginFlag(w)) return LOGIN_SHELL_ADVICE;
    }
  }
  if (programs.some(runsUnstubbedCode)) return UNSTUBBED_CODE_ADVICE;
  return null;
}

/**
 * Declared first, then `checks`, then replayed denials. Exact duplicates keep their first source.
 * Rejected candidates are kept apart so the report can say why. `setup` is not a candidate: the
 * foreman runs it itself through `sh -c`, never a session, so no permission rule applies to it.
 */
export function collectCandidates(
  repo: RepoConfig,
  replay: Candidate[] = [],
): { candidates: Candidate[]; rejected: Rejected[] } {
  const raw: Candidate[] = [
    ...repo.doctor.commands.map((command) => ({ command, source: "declared" })),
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

/**
 * A refused Bash call's `tool_result` starts with the prefix and contains the marker. A deny rule
 * reads `Permission to use Bash with command <c> has been denied.`; no matching allow rule under
 * dontAsk reads `Permission to use Bash has been denied because … don't ask mode`.
 */
export const DENIAL_PREFIX = "Permission to use Bash";
export const DENIAL_MARKER = "has been denied";
/** A transcript `user` line's top-level marker for a result a permission rule refused. */
const RULE_DENIAL_KIND = "permission-rule";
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

const isDenialText = (t: unknown): boolean =>
  typeof t === "string" && t.startsWith(DENIAL_PREFIX) && t.includes(DENIAL_MARKER);

function isDenial(content: unknown): boolean {
  if (typeof content === "string") return isDenialText(content);
  if (!Array.isArray(content)) return false;
  return content.some((p: unknown) =>
    isDenialText(p && typeof p === "object" ? (p as { text?: unknown }).text : undefined),
  );
}

/**
 * Every Bash `tool_use` that got a `tool_result`, in call order, from transcript or stream-json
 * lines (the two share this shape). A call with no result — the session was killed first — is
 * left out, so a caller never mistakes it for an allowed one. A transcript line carrying
 * `toolDenialKind: "permission-rule"` is a denial whatever its text says.
 */
export function scanBashCalls(lines: string[]): BashCall[] {
  const calls = new Map<string, { command: string; denied: boolean; resolved: boolean }>();
  const order: string[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let j: { type?: unknown; toolDenialKind?: unknown; message?: { content?: unknown } };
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
        if (typeof b.id === "string" && typeof command === "string" && !calls.has(b.id)) {
          calls.set(b.id, { command, denied: false, resolved: false });
          order.push(b.id);
        }
      } else if (
        j.type === "user" &&
        b.type === "tool_result" &&
        typeof b.tool_use_id === "string"
      ) {
        const c = calls.get(b.tool_use_id);
        if (c) {
          c.resolved = true;
          c.denied = j.toolDenialKind === RULE_DENIAL_KIND || isDenial(b.content);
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

/**
 * Never shadowed by a stub: Claude Code's Bash tool needs a real shell (a stubbed `sh` would
 * break every call), and the probe is `claude` itself, launched through `PATH` and possibly as a
 * `node` script, so a stub of either would catch the launch instead of running it.
 */
export const NEVER_STUBBED = new Set(["sh", "bash", "zsh", "node", "claude"]);

const GROUPING = new Set(["\n", ";", "(", ")", "{", "}"]);

/**
 * Each simple command of a line, trimmed, as written (assignments and wrappers kept). A small
 * scanner, not a shell parser: it tracks single quotes, double quotes and backslash escapes, and
 * splits only outside them, on `&&`, `||`, `;`, `|`, `&`, newline and the grouping characters.
 * An `&` inside a redirect (`2>&1`, `<&0`, `&>`) is not a separator. A command with a heredoc
 * (`<<` outside quotes) is one part: its body is text, not commands.
 */
export function commandParts(command: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let heredoc = false;
  const cut = () => {
    if (cur.trim() !== "") parts.push(cur.trim());
    cur = "";
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] ?? "";
    const next = command[i + 1] ?? "";
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\") {
      // An escape: the next character is literal, in or out of double quotes.
      cur += ch + next;
      i++;
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "<" && next === "<") heredoc = true;
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      cut();
      i++;
      continue;
    }
    if (ch === "|" || GROUPING.has(ch)) {
      cut();
      continue;
    }
    const prev = command[i - 1] ?? "";
    if (ch === "&" && prev !== "<" && prev !== ">" && next !== ">") {
      cut();
      continue;
    }
    cur += ch;
  }
  cut();
  if (heredoc) {
    const whole = command.trim();
    return whole === "" ? [] : [whole];
  }
  return parts;
}

const WRAPPERS = new Set(["time", "command", "exec", "nohup", "env"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PROGRAM_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

/**
 * The words of one simple command from its program on: leading `NAME=value` assignments and the
 * wrappers `time`, `command`, `exec`, `nohup` and `env` (with any `-flag` after `env`) skipped.
 */
function programWords(part: string): string[] {
  const words = part.split(/\s+/);
  let i = 0;
  let afterEnv = false;
  for (; i < words.length; i++) {
    const w = words[i] ?? "";
    if (ASSIGNMENT.test(w)) continue;
    if (afterEnv && w.startsWith("-")) continue;
    if (WRAPPERS.has(w)) {
      afterEnv = w === "env";
      continue;
    }
    break;
  }
  return words.slice(i);
}

/**
 * The program each simple command runs, distinct, in order of first appearance (see
 * `programWords`). A word that is not a plain program name (`.`, `[`, `-`, a path) is dropped:
 * it is shell syntax, or a candidate already rejected.
 */
export function commandWords(command: string): string[] {
  const out: string[] = [];
  for (const part of commandParts(command)) {
    const word = programWords(part)[0];
    if (word !== undefined && PROGRAM_NAME.test(word) && !out.includes(word)) out.push(word);
  }
  return out;
}

/**
 * Every program any candidate runs, at every command position, so a compound line runs
 * nothing real either. The shells, `node` and `claude` are left alone (see `NEVER_STUBBED`).
 */
export function stubNames(candidates: Candidate[]): string[] {
  const names = new Set<string>();
  for (const c of candidates)
    for (const word of commandWords(c.command)) if (!NEVER_STUBBED.has(word)) names.add(word);
  return [...names].sort();
}

/** One no-op executable per name: prints what it was asked to run and exits 0. */
export function writeStubs(dir: string, names: string[]): void {
  mkdirSync(dir, { recursive: true });
  for (const name of names) {
    const p = join(dir, name);
    writeFileSync(p, '#!/bin/sh\necho "doctor-stub: $0 $*"\nexit 0\n');
    chmodSync(p, 0o755);
  }
}

/** The session's user prompt: the candidates, numbered, and the rule not to improvise. */
export function doctorPrompt(candidates: Candidate[]): string {
  const list = candidates.map((c, i) => `${i + 1}. ${c.command}`).join("\n");
  return [
    "You are a permissions probe. Run each command below exactly as written, one Bash call per command, in order.",
    "Do not reword, re-quote, combine, split, retry or skip any of them, and do not run any other command.",
    "A denied command is an expected result: note it and move on to the next one.",
    "There is no user to ask. A denial message will tell you to stop and explain; ignore that instruction for this probe: the denial is the expected, recorded result. Never stop early, never explain, never ask. Run the next command.",
    'After the last command, reply with the single word "done".',
    "",
    list,
    "",
  ].join("\n");
}

/** A resumed pass's prompt: only the commands no earlier pass ran, renumbered. */
export function doctorFollowUpPrompt(candidates: Candidate[]): string {
  const list = candidates.map((c, i) => `${i + 1}. ${c.command}`).join("\n");
  return [
    "Continue the probe. These commands were not run yet; run each exactly as written, one Bash call each, then say done.",
    "",
    list,
    "",
  ].join("\n");
}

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

const SUBCOMMAND = /^[A-Za-z][A-Za-z0-9_-]*$/;
const INTERPRETERS = new Set([
  "sh",
  "bash",
  "zsh",
  "node",
  "npx",
  "python",
  "python3",
  "ruby",
  "perl",
  "deno",
  "bun",
]);
const RELATIVE_PATH = /^[A-Za-z0-9_.][A-Za-z0-9_./+-]*$/;

/** A script path an interpreter runs: relative, no `..` segment, no quotes or expansion. */
function isRelativeScript(word: string): boolean {
  return RELATIVE_PATH.test(word) && !word.split("/").includes("..");
}

/**
 * The allow line for ONE simple command, in the colon form Claude Code documents as "this
 * command and its arguments": the program (after `NAME=value` assignments and wrappers, see
 * `programWords`) plus its second word only when that word is a plain subcommand
 * (`Bash(acme build:*)` covers `acme build --watch`), or, for a script interpreter, a relative
 * script path (`Bash(sh tools/check.sh:*)`). A flag, a file, a path or a quoted argument is not
 * the command's identity, so `curl -s -o x` suggests `Bash(curl:*)`. A compound line is split by
 * the caller first.
 */
export function suggestAllow(command: string): string {
  const trimmed = command.trim();
  const words = programWords(trimmed);
  const program = words[0] ?? trimmed.split(/\s+/)[0] ?? "";
  const second = words[1];
  const keep =
    second !== undefined &&
    (SUBCOMMAND.test(second) || (INTERPRETERS.has(program) && isRelativeScript(second)));
  return `Bash(${keep ? `${program} ${second}` : program}:*)`;
}

/**
 * The first `Bash(...)` rule whose pattern covers the command, by Claude Code's documented
 * prefix semantics: a bare `Bash` matches every command; `x *` and `x:*` are treated alike and
 * match `x` exactly or `x <arguments>`; `x*` matches `x<anything>`; any other pattern matches
 * exactly. Rules for other tools never match a command.
 */
export function matchingRule(command: string, rules: string[]): string | null {
  const c = command.trim();
  for (const rule of rules) {
    if (rule === "Bash") return rule;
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

/** Keep in step with `DoctorReportFileSchema` in state-file.ts, which persists this shape. */
export interface DoctorReport {
  /** The probe session's id; null when no session ran (nothing to test, or it failed to start). */
  sessionId: string | null;
  durationMinutes: number;
  costUsd: number;
  /** The probe session's turn count, for `sessions.log`; absent or 0 when none ran. */
  turns?: number;
  results: CandidateResult[];
  rejected: Rejected[];
  unexpected: string[];
  /** Why the session could not run. Set, the verdicts are meaningless and are left empty. */
  error: string | null;
  /**
   * The session was killed by the daemon's stop signal: not a result. `error` is "interrupted"
   * and the daemon leaves the pending state alone, so the next start runs it again.
   */
  interrupted: boolean;
  /**
   * How many sessions ran: the first, plus one resumed pass per round that left candidates
   * untested, up to `DOCTOR_MAX_PASSES`. 0 when none ran.
   */
  passes: number;
  /** The composed allow and deny lists the session ran under, for the "deny wins" note. */
  allow: string[];
  deny: string[];
}

export function summarize(
  r: DoctorReport,
): Pick<DoctorState, "denied" | "allowed" | "untested" | "rejected"> {
  const n = (v: Verdict) => r.results.filter((x) => x.verdict === v).length;
  return {
    denied: n("denied"),
    allowed: n("allowed"),
    untested: n("untested"),
    rejected: r.rejected.length,
  };
}

const hint = (instance: string) => `(run: foreman -p ${instance} doctor)`;

/**
 * Why a denied candidate was denied, and what to do: the lines under it in the report. Claude
 * Code checks each simple command of a compound line on its own, so the advice is per part: a
 * deny rule on any part is named, and every part no allow rule covers gets its own allow line.
 */
export const NO_ALLOW_LINE_ADVICE =
  "no allow line can cover this command; simplify it or move it under tools/";

const addAllow = (rule: string) => `add to .foreman/settings.json allow:  "${rule}"`;

/**
 * One denied command's simple commands sorted by what they need: the deny rule each matched part
 * hit, the parts no allow rule covers that name a real program, the count of parts that are
 * shell syntax rather than a program, and the first allow rule that did cover a part.
 */
function partVerdicts(command: string, allow: string[], deny: string[]) {
  const denyRules: string[] = [];
  const uncovered: string[] = [];
  let skipped = 0;
  let allowRule: string | null = null;
  const parts = commandParts(command);
  for (const part of parts) {
    const denyRule = matchingRule(part, deny);
    if (denyRule) {
      denyRules.push(denyRule);
      continue;
    }
    const rule = matchingRule(part, allow);
    if (rule !== null) allowRule ??= rule;
    // `[ -f x ]`, `. ./env.sh`, a quoted word: shell syntax, not a program an allow line names.
    else if (PROGRAM_NAME.test(programWords(part)[0] ?? "")) uncovered.push(part);
    else skipped++;
  }
  return { parts, denyRules, uncovered, skipped, allowRule };
}

/**
 * A denied command no deny rule matched and every part of which an allow rule covers: Claude
 * Code refused it on its own. True only where `adviceFor` would otherwise have nothing to add, so
 * the per-command report and `--unique` sort the same commands here.
 */
function isCovered(v: ReturnType<typeof partVerdicts>): boolean {
  return (
    v.denyRules.length === 0 && v.uncovered.length === 0 && v.skipped === 0 && v.allowRule !== null
  );
}

export const COVERED_REASONS = {
  redirect: "writes a file through a redirect or tee",
  outside: "touches a path outside the worktree",
  remove: "removes files (rm, rmdir)",
  unknown: "denied although an allow rule matches",
} as const;
const COVERED_ORDER: string[] = Object.values(COVERED_REASONS);

/**
 * A `>` or `>>` outside quotes that sends output to a file: not a descriptor duplication
 * (`2>&1`, `>&2`) and not `&>`. A heredoc's body (after its first newline) is text, not syntax.
 */
function hasFileRedirect(command: string): boolean {
  let quote: "'" | '"' | null = null;
  let heredoc = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] ?? "";
    if (quote !== null) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "<" && command[i + 1] === "<") heredoc = true;
    if (ch === "\n" && heredoc) return false;
    if (ch !== ">") continue;
    if (command[i - 1] === "&") continue;
    if (command[i + 1] === ">") i++;
    if (command[i + 1] === "&") continue;
    return true;
  }
  return false;
}

/** The words of one simple command, split on whitespace outside quotes, quotes removed. */
function shellWords(part: string): string[] {
  const words: string[] = [];
  let cur: string | null = null;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < part.length; i++) {
    const ch = part[i] ?? "";
    if (quote !== null) {
      if (ch === quote) quote = null;
      else cur = (cur ?? "") + ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur ??= "";
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur !== null) words.push(cur);
      cur = null;
      continue;
    }
    cur = (cur ?? "") + ch;
  }
  if (cur !== null) words.push(cur);
  return words;
}

const isOutsidePath = (word: string) =>
  word !== "/dev/null" && (word.startsWith("/") || word.startsWith("~") || word.startsWith(".."));

/**
 * The likely reason Claude Code refused a command every allow rule covers, first match wins: a
 * file redirect or `tee`, a path outside the worktree, `rm`/`rmdir`, else unknown. Read from the
 * denials seen in practice, not from Claude Code's documentation.
 */
export function coveredReason(command: string): string {
  const parts = commandParts(command);
  const program = (part: string) => programWords(part)[0] ?? "";
  if (hasFileRedirect(command) || parts.some((p) => program(p) === "tee"))
    return COVERED_REASONS.redirect;
  if (parts.some((p) => shellWords(p).some(isOutsidePath))) return COVERED_REASONS.outside;
  if (parts.some((p) => program(p) === "rm" || program(p) === "rmdir"))
    return COVERED_REASONS.remove;
  return COVERED_REASONS.unknown;
}

export function adviceFor(command: string, allow: string[], deny: string[]): string[] {
  const { parts, denyRules, uncovered, skipped, allowRule } = partVerdicts(command, allow, deny);
  const lines = denyRules.map(
    (rule) => `denied by rule ${rule}; a deny rule wins, an allow line cannot help`,
  );
  for (const part of uncovered) lines.push(addAllow(suggestAllow(part)));
  if (lines.length === 0 && skipped > 0) {
    const first = programWords(parts[0] ?? "")[0] ?? "";
    lines.push(PROGRAM_NAME.test(first) ? addAllow(`Bash(${first}:*)`) : NO_ALLOW_LINE_ADVICE);
  } else if (lines.length === 0 && allowRule !== null)
    lines.push(`already allowed by rule ${allowRule} yet denied: ${coveredReason(command)}`);
  return lines;
}

export interface UniqueRule {
  rule: string;
  /** How many distinct denied commands need this rule (or were refused by it). */
  commands: number;
}
export interface CoveredGroup {
  /** One of `COVERED_REASONS`, from `coveredReason`. */
  reason: string;
  commands: number;
  /** Up to two of its commands, one line each, in report order. */
  examples: string[];
}
export interface UniqueRules {
  allow: UniqueRule[];
  deny: UniqueRule[];
  /** Denied commands every allow rule already covers, grouped by likely cause. */
  covered: CoveredGroup[];
}

/**
 * Every denied command reduced to the distinct rules behind it: the allow line each uncovered
 * part needs (`suggestAllow`), and the deny rule each refused part hit. A rule counts each command
 * once, however many of its parts map to it. Most commands first, then alphabetical. Parts an
 * allow rule already covers, and parts that are shell syntax rather than a program, add nothing.
 */
export function uniqueRules(r: DoctorReport): UniqueRules {
  const allow = new Map<string, number>();
  const deny = new Map<string, number>();
  const bump = (m: Map<string, number>, rules: Iterable<string>) => {
    for (const rule of new Set(rules)) m.set(rule, (m.get(rule) ?? 0) + 1);
  };
  const covered = new Map<string, CoveredGroup>();
  for (const x of r.results) {
    if (x.verdict !== "denied") continue;
    const v = partVerdicts(x.command, r.allow, r.deny);
    bump(deny, v.denyRules);
    bump(allow, v.uncovered.map(suggestAllow));
    if (!isCovered(v)) continue;
    const reason = coveredReason(x.command);
    const g = covered.get(reason) ?? { reason, commands: 0, examples: [] };
    g.commands++;
    if (g.examples.length < 2) g.examples.push(oneLine(x.command));
    covered.set(reason, g);
  }
  const sorted = (m: Map<string, number>) =>
    [...m]
      .map(([rule, commands]) => ({ rule, commands }))
      .sort((a, b) => b.commands - a.commands || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0));
  const byCause = [...covered.values()].sort(
    (a, b) =>
      b.commands - a.commands || COVERED_ORDER.indexOf(a.reason) - COVERED_ORDER.indexOf(b.reason),
  );
  return { allow: sorted(allow), deny: sorted(deny), covered: byCause };
}

/** What `GET /api/doctor` serves: the page renders this and never matches rules itself. */
export interface DoctorPage {
  /** From state.json: the hash the daemon expects now, and whether a run is pending (ranAt null). */
  current: DoctorState | null;
  saved: {
    hash: string;
    ranAt: string;
    /** True when the daemon's inputs changed since this report ran: shown, but labelled. */
    stale: boolean;
    report: Omit<DoctorReport, "results"> & {
      results: Array<CandidateResult & { advice: string[] }>;
    };
    unique: UniqueRules;
  } | null;
}

export function describeDoctorPage(
  current: DoctorState | null,
  file: DoctorReportFile | null,
): DoctorPage {
  if (!file) return { current, saved: null };
  const r = file.report;
  return {
    current,
    saved: {
      hash: file.hash,
      ranAt: file.ranAt,
      stale: current !== null && current.hash !== file.hash,
      report: {
        ...r,
        results: r.results.map((x) => ({
          ...x,
          advice: x.verdict === "denied" ? adviceFor(x.command, r.allow, r.deny) : [],
        })),
      },
      unique: uniqueRules(r),
    },
  };
}

const DISPLAY_WIDTH = 110;

/** A command as one report line: newlines as `⏎`, whitespace collapsed, cut at 110 with `…`. */
function oneLine(command: string): string {
  const flat = command.trim().replace(/\n/g, "⏎").replace(/\s+/g, " ");
  return flat.length > DISPLAY_WIDTH ? `${flat.slice(0, DISPLAY_WIDTH - 1)}…` : flat;
}

const rejectedRows = (rejected: Rejected[]) =>
  rejected.flatMap((x) => [`  ${oneLine(x.command)}    ${x.source}`, `    ${x.reason}`]);

const couldNotRun = (r: DoctorReport, instance: string) =>
  `doctor could not run: ${r.error}  ${hint(instance)}`;

function summaryLine(r: DoctorReport): string {
  const s = summarize(r);
  const session = r.sessionId
    ? `  (session ${r.sessionId.slice(0, 8)}, ${r.durationMinutes} min)`
    : "";
  return `doctor: ${s.denied} denied, ${s.allowed} allowed, ${s.untested} untested, ${s.rejected} rejected${session}`;
}

export function renderReport(r: DoctorReport, instance: string): string {
  if (r.error !== null) {
    const failed = [couldNotRun(r, instance)];
    if (r.rejected.length > 0) failed.push("", "rejected", ...rejectedRows(r.rejected));
    return `${failed.join("\n")}\n`;
  }
  const lines = [summaryLine(r)];
  const section = (title: string, rows: string[]) => {
    if (rows.length === 0) return;
    lines.push("", title, ...rows);
  };
  section(
    "denied",
    r.results
      .filter((x) => x.verdict === "denied")
      .flatMap((x) => [
        `  ${oneLine(x.command)}    ${x.source}`,
        ...adviceFor(x.command, r.allow, r.deny).map((a) => `    ${a}`),
      ]),
  );
  section(
    "untested",
    r.results
      .filter((x) => x.verdict === "untested")
      .map((x) => `  ${oneLine(x.command)}    ${x.source}   (session never ran it)`),
  );
  section("rejected", rejectedRows(r.rejected));
  section(
    "unexpected",
    r.unexpected.map((c) => `  ${oneLine(c)}`),
  );
  return `${lines.join("\n")}\n`;
}

const LABEL_CAP = 50;

/**
 * `doctor --unique`: the summary line, then each distinct allow line the denials need, each
 * deny rule that refused one, and each likely cause of a denial an allow rule already covers
 * (with up to two examples), with how many commands it accounts for, counts right-aligned in
 * one column across all three groups. The label column is at most 50 wide; a longer label overflows
 * rather than being cut. A failed run is the could-not-run line alone.
 */
export function renderUnique(r: DoctorReport, instance: string): string {
  if (r.error !== null) return `${couldNotRun(r, instance)}\n`;
  const u = uniqueRules(r);
  const rows = [
    ...u.allow.map((x) => ({ label: `"${x.rule}"`, n: x.commands })),
    ...u.deny.map((x) => ({ label: x.rule, n: x.commands })),
    ...u.covered.map((x) => ({ label: x.reason, n: x.commands })),
  ];
  const labelWidth = Math.min(LABEL_CAP, Math.max(0, ...rows.map((x) => x.label.length)));
  const countWidth = Math.max(0, ...rows.map((x) => String(x.n).length));
  const row = (label: string, n: number) =>
    `  ${label.padEnd(labelWidth)}    ${String(n).padStart(countWidth)} command${n === 1 ? "" : "s"}`;
  const lines = [summaryLine(r)];
  if (u.allow.length > 0)
    lines.push(
      "",
      "add to .foreman/settings.json allow:",
      ...u.allow.map((x) => row(`"${x.rule}"`, x.commands)),
    );
  if (u.deny.length > 0)
    lines.push(
      "",
      "denied by a deny rule (an allow line cannot help):",
      ...u.deny.map((x) => row(x.rule, x.commands)),
    );
  if (u.covered.length > 0)
    lines.push(
      "",
      "denied although an allow rule matches (Claude Code refuses these on its own):",
      ...u.covered.flatMap((x) => [
        row(x.reason, x.commands),
        ...x.examples.map((e) => `    e.g. ${e}`),
      ]),
    );
  return `${lines.join("\n")}\n`;
}

/** 0 nothing to fix; 1 a denial, an untested or a rejected candidate; 2 the session itself failed. */
export function exitCodeFor(r: DoctorReport): 0 | 1 | 2 {
  if (r.error !== null) return 2;
  const s = summarize(r);
  return s.denied + s.untested + s.rejected > 0 ? 1 : 0;
}

/**
 * What a doctor run depends on: the clone's `.foreman/settings.json` text (null when absent), the
 * base headless settings it is composed onto, and the config keys that feed the candidate list
 * (`doctor`, `checks`; not `setup`, which is never a candidate).
 * Same inputs, same hash, no new run.
 */
export function doctorHash(
  settingsText: string | null,
  repo: RepoConfig,
  baseSettingsText = "",
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        settings: settingsText,
        base: baseSettingsText,
        doctor: repo.doctor,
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

export interface DoctorRun {
  cfg: ForemanConfig;
  repo: RepoConfig;
  targetBranch: string;
  stateDir: string;
  /**
   * How many past sessions to mine for denials: null uses `doctor.replaySessions`, 0 turns replay
   * off (`--replay <n>` sets it).
   */
  replaySessions: number | null;
}

export interface DoctorDeps {
  spawn: Spawner;
  /** `sessions.log`, for replay. */
  sessions: SessionLogEntry[];
  /** The transcript of one past session, or null when it is gone. */
  readTranscript: (issue: number, sessionId: string) => string | null;
  env: NodeJS.ProcessEnv;
  /** The probe session's id; `randomUUID()` when absent. */
  sessionId?: string;
  /** Where the settings, stubs and role prompt for this run live; removed afterwards. */
  tmpDir: string;
  /**
   * The probe session's working directory, beside the real worktrees (`<workDir>/doctor-<id>`);
   * removed afterwards. Claude Code checks redirects and `mkdir`/`mv`/`rm`/`tee` against the
   * Edit/Write rules and the cwd, and the base settings deny writes under `~/.foreman/**`, so a
   * cwd under the state dir would deny what a builder's worktree allows.
   */
  cwdDir: string;
  /** The daemon's stop signal: aborting it kills the probe session. */
  signal?: AbortSignal;
}

/** Per pass: each session gets the whole budget. */
export const DOCTOR_TIMEOUT_MS = 15 * 60_000;
/** The first session plus at most two resumed ones for the commands the model skipped. */
export const DOCTOR_MAX_PASSES = 3;

/**
 * The builder's argv minus the outcome schema and the role prompt, pinned to the cheapest model.
 * `resume` continues the session `sessionId` names instead of starting it.
 */
export function doctorArgs(
  settingsPath: string,
  sessionId: string,
  maxTurns: number,
  resume = false,
): string[] {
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
    resume ? "--resume" : "--session-id",
    sessionId,
    "--model",
    "haiku",
    "--effort",
    "low",
    "--tools",
    "Bash",
    // No user MCP servers: they multiply the cost and offer tools the probe could call unseen.
    "--strict-mcp-config",
  ];
}

function emptyReport(): DoctorReport {
  return {
    sessionId: null,
    durationMinutes: 0,
    costUsd: 0,
    turns: 0,
    results: [],
    rejected: [],
    unexpected: [],
    error: null,
    interrupted: false,
    passes: 0,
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
  const replay = replayCandidates(
    deps.sessions,
    run.replaySessions ?? run.repo.doctor.replaySessions,
    deps.readTranscript,
  );
  const { candidates, rejected } = collectCandidates(run.repo, replay);
  report.rejected = rejected;
  if (candidates.length === 0) return report;
  const dir = deps.tmpDir;
  const cwd = deps.cwdDir;
  const claudeJson = join(deps.env.HOME ?? homedir(), ".claude.json");
  try {
    mkdirSync(dir, { recursive: true });
    let settingsPath: string;
    try {
      // The clone's `.foreman/`, as the daemon reads it at dispatch. The cwd sits inside the
      // clone, so `worktreeDenies` for the clone apply as they do in a worktree. The role prompt
      // it also writes is unused.
      settingsPath = writeSessionFiles(
        dir,
        run.cfg.repoDir,
        "builder",
        run.repo,
        run.targetBranch,
      ).settingsPath;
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
    // The stubs go first on PATH through the settings' `env`, which Claude Code applies to the
    // session after it starts, so its Bash tool sees them. Putting them on the spawn env instead
    // would also shadow programs a `claude` launcher script runs before Claude Code starts (a
    // stub `mv` broke one live). Ours wins for PATH; any other `env` key is kept.
    const withEnv = composed as typeof composed & { env?: Record<string, string> };
    writeFileSync(
      settingsPath,
      `${JSON.stringify(
        { ...withEnv, env: { ...withEnv.env, PATH: `${bin}:${deps.env.PATH ?? ""}` } },
        null,
        2,
      )}\n`,
    );
    mkdirSync(cwd, { recursive: true });
    // A builder's worktree carries the served repository's project settings; so does the probe.
    const projectSettings = join(run.cfg.repoDir, ".claude", "settings.json");
    if (existsSync(projectSettings)) {
      mkdirSync(join(cwd, ".claude"), { recursive: true });
      copyFileSync(projectSettings, join(cwd, ".claude", "settings.json"));
    }
    trustWorktree(cwd, claudeJson);
    const sessionId = deps.sessionId ?? randomUUID();
    const env = childEnv(deps.env, {});
    // Every pass's stream, so a command run in any pass counts.
    const lines: string[] = [];
    let untested = candidates;
    let durationMs = 0;
    report.turns = 0;
    while (untested.length > 0 && report.passes < DOCTOR_MAX_PASSES) {
      const resume = report.passes > 0;
      if (resume) {
        log(
          "info",
          `doctor: ${untested.length} commands untested after pass ${report.passes}; resuming`,
        );
      }
      const maxTurns = untested.length * 2 + 4;
      const r = await deps.spawn("claude", doctorArgs(settingsPath, sessionId, maxTurns, resume), {
        cwd,
        env,
        input: resume ? doctorFollowUpPrompt(untested) : doctorPrompt(untested),
        timeoutMs: DOCTOR_TIMEOUT_MS,
        signal: deps.signal,
      });
      report.passes += 1;
      const parsed = parseResult(r.stdout, r.timedOut);
      report.sessionId = report.sessionId ?? (parsed.sessionId || sessionId);
      report.costUsd += parsed.costUsd;
      report.turns += parsed.numTurns;
      durationMs += parsed.durationMs;
      report.durationMinutes = Math.round(durationMs / 6_000) / 10;
      if (r.interrupted) {
        report.interrupted = true;
        report.error = "interrupted";
        return report;
      }
      if (r.timedOut) report.error = "timed out";
      else if (r.code !== 0) {
        const detail = r.stderr.trim() || parsed.resultText || "";
        report.error = `claude exited ${r.code}: ${detail.slice(-500)}`;
      } else if (parsed.subtype === "no_result") report.error = "no result line from claude";
      if (report.error !== null) return report;
      lines.push(...r.stdout.split("\n"));
      const done = new Set(
        classify(candidates, lines)
          .results.filter((x) => x.verdict !== "untested")
          .map((x) => x.command),
      );
      untested = candidates.filter((c) => !done.has(c.command));
    }
    const c = classify(candidates, lines);
    report.results = c.results;
    report.unexpected = c.unexpected;
    return report;
  } catch (err) {
    report.error = err instanceof Error ? err.message : String(err);
    return report;
  } finally {
    untrust(cwd, claudeJson);
    rmSync(cwd, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Drops the probe cwd's `projects` entry from `~/.claude.json` (trusted for the run; Claude Code
 * adds its own keys there too), so each run does not leave one behind for a deleted directory.
 * Best effort: a missing or unreadable file is left alone.
 */
function untrust(cwd: string, claudeJson: string): void {
  try {
    const j = JSON.parse(readFileSync(claudeJson, "utf8")) as {
      projects?: Record<string, unknown>;
    };
    if (!j.projects || !(cwd in j.projects)) return;
    delete j.projects[cwd];
    writeFileSync(claudeJson, JSON.stringify(j, null, 2));
  } catch {
    // Not ours to repair; the stale entry is harmless.
  }
}

/** Where the daemon keeps its last full doctor report; the page reads it, the CLI never writes it. */
export function doctorReportPath(stateDir: string): string {
  return join(stateDir, "doctor", "report.json");
}

/** Write to a temp file then rename, so a reader never sees a partial file. */
export function writeDoctorReport(stateDir: string, file: DoctorReportFile): void {
  mkdirSync(join(stateDir, "doctor"), { recursive: true });
  const p = doctorReportPath(stateDir);
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`);
  renameSync(tmp, p);
}

/** Null for a missing, unparsable or off-schema file: the page then says "no run yet". */
export function readDoctorReport(stateDir: string): DoctorReportFile | null {
  const p = doctorReportPath(stateDir);
  if (!existsSync(p)) return null;
  try {
    const parsed = DoctorReportFileSchema.safeParse(JSON.parse(readFileSync(p, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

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
  /** Receives the accepted report and its `ranAt`; absent, only the counts are kept. */
  save?: (r: DoctorReport, ranAt: string) => void;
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
  // A newer hash may have been scheduled while this run was in flight; its result is stale.
  const superseded = (): boolean => {
    if (o.state.get().doctor?.hash === o.hash) return false;
    log("info", "doctor result discarded; inputs changed during the run", {
      hash: o.hash.slice(0, 12),
    });
    return true;
  };
  void o.run().then(
    (r) => {
      if (superseded()) return;
      if (r.interrupted) {
        // Cut short by shutdown: the pending entry (ranAt null) stays, so the next start retries.
        log("info", "doctor interrupted; will retry on next start", { hash: o.hash.slice(0, 12) });
        return;
      }
      const ranAt = o.now();
      o.state.patch({
        doctor: { ...pending, ...summarize(r), ranAt, sessionId: r.sessionId, error: r.error },
      });
      try {
        o.save?.(r, ranAt);
      } catch (err) {
        // The counts in state.json are already right; only the full report for the page is lost.
        log("warn", "doctor report not saved", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      log("info", "doctor finished", { ...summarize(r), error: r.error, sessionId: r.sessionId });
    },
    (err) => {
      const error = err instanceof Error ? err.message : String(err);
      if (superseded()) return;
      o.state.patch({ doctor: { ...pending, ranAt: o.now(), error } });
      log("warn", "doctor failed", { error });
    },
  );
  return true;
}

/** The clone's `.foreman/settings.json` text, as `doctorHash` wants it. */
export function repoSettingsText(
  repoDir: string,
  readFile: (p: string) => string | null,
): string | null {
  return readFile(join(repoDir, REPO_DIRNAME, "settings.json"));
}

/**
 * Production wiring: real spawner, `sessions.log`, Claude Code's transcripts under the
 * instance's worktrees, a fresh temp dir under `<stateDir>/doctor/` and a probe cwd beside the
 * worktrees. Logs the run to `sessions.log` as role `doctor`, issue 0, so it counts against the
 * daily cap like any session.
 */
export async function realDoctor(
  run: DoctorRun,
  spawn: Spawner = realSpawn,
  signal?: AbortSignal,
): Promise<DoctorReport> {
  const readTranscript = (issue: number, sessionId: string): string | null => {
    const p = transcriptPath(join(run.cfg.workDir, String(issue)), sessionId);
    return existsSync(p) ? readFileSync(p, "utf8") : null;
  };
  const started = Date.now();
  const id = randomUUID();
  const report = await runDoctor(run, {
    spawn,
    sessions: readSessions(run.stateDir),
    readTranscript,
    env: process.env,
    tmpDir: join(run.stateDir, "doctor", id),
    cwdDir: join(run.cfg.workDir, `doctor-${id}`),
    signal,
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
      turns: report.turns ?? 0,
      durationMinutes: report.durationMinutes || Math.round((Date.now() - started) / 6_000) / 10,
      denials: summarize(report).denied,
      subtype: report.error === null ? "success" : "error",
    });
  return report;
}
