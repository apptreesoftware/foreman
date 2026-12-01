import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RepoConfig } from "./repo-config.ts";
import type { SessionLogEntry } from "./sessions.ts";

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
      } else if (
        j.type === "user" &&
        b.type === "tool_result" &&
        typeof b.tool_use_id === "string"
      ) {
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
    'A denied command is an expected result: note it and move on to the next one. After the last command, reply with the single word "done".',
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
