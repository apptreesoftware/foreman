import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { Exec } from "./exec.ts";
import type { Endpoint } from "./repo-config.ts";

/** What one GET to the endpoint's URL came back with. */
export type TunnelAnswer =
  | { kind: "response"; status: number; headers: Record<string, string> }
  | { kind: "error"; message: string };

/**
 * Why the tunnel cannot be used, or null when it can. Any answer passes, a bad gateway included:
 * sessions start the application themselves, so nothing listening yet is the normal state. Only
 * the provider's own "no tunnel here" answer (when the repository says how to recognise it) or a
 * connection that never answered fails.
 */
export function tunnelVerdict(
  url: string,
  answer: TunnelAnswer,
  offline: Endpoint["offline"],
): string | null {
  if (answer.kind === "error") return `tunnel offline: ${url} (${answer.message})`;
  if (!offline) return null;
  const wanted = offline.header.toLowerCase();
  const got = Object.entries(answer.headers).find(([k]) => k.toLowerCase() === wanted)?.[1];
  return got === offline.value
    ? `tunnel offline: ${url} (${offline.header}: ${offline.value})`
    : null;
}

/** Pids from `lsof -Fp` output: one `p<pid>` line per process, repeated per descriptor. */
export function parseListenerPids(out: string): number[] {
  const pids = out
    .split("\n")
    .filter((l) => /^p\d+$/.test(l))
    .map((l) => Number(l.slice(1)));
  return [...new Set(pids)];
}

/** The working directory from `lsof -a -p <pid> -d cwd -Fn` output; null when it has none. */
export function parseCwd(out: string): string | null {
  const line = out.split("\n").find((l) => l.startsWith("n"));
  return line ? line.slice(1) : null;
}

/** True when `path` is `dir` or below it; a sibling that merely shares the prefix is not. */
export function isInside(path: string, dir: string): boolean {
  const p = resolve(path);
  const d = resolve(dir);
  return p === d || p.startsWith(d + sep);
}

/** One instance on this machine and the endpoint its repository declares, if any. */
export interface InstanceEndpoint {
  name: string;
  endpoint: Pick<Endpoint, "url" | "port"> | undefined;
}

/** The host (and any non-default port) a URL names; one that does not parse compares as written. */
function hostOf(u: string): string {
  try {
    return new URL(u).host.toLowerCase();
  } catch {
    return u.toLowerCase();
  }
}

/**
 * Every way this instance's endpoint collides with another instance's: one message per shared
 * port and per shared host, naming both. The host is what is compared, because a different path
 * or scheme is still the same address. Two applications behind one address or one port cannot
 * both be reached, and each session would find the other's.
 */
export function endpointClashes(mine: InstanceEndpoint, others: InstanceEndpoint[]): string[] {
  const out: string[] = [];
  if (!mine.endpoint) return out;
  const host = hostOf(mine.endpoint.url);
  for (const o of others) {
    if (!o.endpoint) continue;
    if (o.endpoint.port === mine.endpoint.port)
      out.push(
        `instances ${mine.name} and ${o.name} both declare endpoint port ${mine.endpoint.port}`,
      );
    if (hostOf(o.endpoint.url) === host)
      out.push(`instances ${mine.name} and ${o.name} both declare endpoint host ${host}`);
  }
  return out;
}

/**
 * What answers this instance's endpoint checks while it clashes with another instance: the clash
 * itself, with no probe made. Null when nothing clashes, so the real check runs.
 */
export function clashCheck(clashes: string[]): (() => Promise<string>) | null {
  if (clashes.length === 0) return null;
  const reason = clashes.join("; ");
  return async () => reason;
}

/** How long one GET to the tunnel may take before it counts as no answer. */
export const TUNNEL_TIMEOUT_MS = 5_000;

/** How long one read of the port's listeners may take; a read that hangs must not hang the tick. */
export const LSOF_TIMEOUT_MS = 5_000;

/** The canonical form of `p`, or `p` itself when it does not exist (yet). */
function realpathOrSame(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

export interface EndpointDeps {
  /** One GET to `url`; resolves with what came back, never rejects. */
  fetch: (url: string, timeoutMs: number) => Promise<TunnelAnswer>;
  exec: Exec;
  /** Where this instance's worktrees live: a listener started from inside it is ours. */
  worktreesDir: string;
  /** Resolves symlinks in `worktreesDir`, because the port read reports canonical paths. */
  realpath?: (p: string) => string;
}

/**
 * Why a session that needs the endpoint cannot start now, or null when it can: the tunnel must
 * answer, and the port must be free or held by a process started from one of this instance's
 * worktrees. Reads only: it never stops a process and never touches the tunnel.
 *
 * Known limit: a listener owned by another user is not visible to `lsof` without privileges, so
 * such a port reads as free; the session's own start then fails, as it does today.
 */
export async function checkEndpoint(e: Endpoint, d: EndpointDeps): Promise<string | null> {
  const tunnel = tunnelVerdict(e.url, await d.fetch(e.url, TUNNEL_TIMEOUT_MS), e.offline);
  if (tunnel) return tunnel;
  const lsof = { timeoutMs: LSOF_TIMEOUT_MS };
  const listening = await d.exec("lsof", ["-nP", `-iTCP:${e.port}`, "-sTCP:LISTEN", "-Fp"], lsof);
  const pids = parseListenerPids(listening.stdout);
  if (pids.length === 0) return null;
  const worktreesDir = (d.realpath ?? realpathOrSame)(d.worktreesDir);
  for (const pid of pids) {
    const cwd = parseCwd(
      (await d.exec("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], lsof)).stdout,
    );
    if (cwd && isInside(cwd, worktreesDir)) continue;
    return `port ${e.port} held by pid ${pid} (${cwd ?? "working directory unknown"})`;
  }
  return null;
}

/** The real GET: no redirects followed, header names lowercased, every failure an answer. */
export async function realTunnelFetch(url: string, timeoutMs: number): Promise<TunnelAnswer> {
  try {
    const r = await fetch(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const headers: Record<string, string> = {};
    r.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    await r.body?.cancel();
    return { kind: "response", status: r.status, headers };
  } catch (e) {
    return { kind: "error", message: fetchErrorMessage(e, timeoutMs) };
  }
}

/**
 * A failed GET in words an operator can act on: a timeout says how long was waited, and a
 * connection error carries the code of its cause, which the bare "fetch failed" hides.
 */
function fetchErrorMessage(e: unknown, timeoutMs: number): string {
  if (!(e instanceof Error)) return String(e);
  if (e.name === "TimeoutError") return `no answer in ${timeoutMs} ms`;
  const cause: unknown = e.cause;
  const code =
    typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
  return typeof code === "string" ? `${e.message} (${code})` : e.message;
}

/**
 * The endpoints the other instances on this machine declare. `readConfig` returns a
 * repository's config, or null when it cannot be read: an unreadable neighbour is that
 * instance's problem to report, and must not stop this one starting.
 */
export function otherEndpoints(
  self: string,
  instances: Array<{ name: string; repoDir: string | null }>,
  readConfig: (repoDir: string) => { endpoint?: Pick<Endpoint, "url" | "port"> } | null,
): InstanceEndpoint[] {
  const out: InstanceEndpoint[] = [];
  for (const i of instances) {
    if (i.name === self || i.repoDir === null) continue;
    const cfg = readConfig(i.repoDir);
    if (cfg) out.push({ name: i.name, endpoint: cfg.endpoint });
  }
  return out;
}
