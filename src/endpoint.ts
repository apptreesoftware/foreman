import { resolve, sep } from "node:path";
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

const normalUrl = (u: string) => u.toLowerCase().replace(/\/+$/, "");

/**
 * Every way this instance's endpoint collides with another instance's: one message per shared
 * port and per shared URL, naming both. Two applications behind one address or one port cannot
 * both be reached, and each session would find the other's.
 */
export function endpointClashes(mine: InstanceEndpoint, others: InstanceEndpoint[]): string[] {
  const out: string[] = [];
  if (!mine.endpoint) return out;
  for (const o of others) {
    if (!o.endpoint) continue;
    if (o.endpoint.port === mine.endpoint.port)
      out.push(
        `instances ${mine.name} and ${o.name} both declare endpoint port ${mine.endpoint.port}`,
      );
    if (normalUrl(o.endpoint.url) === normalUrl(mine.endpoint.url))
      out.push(
        `instances ${mine.name} and ${o.name} both declare endpoint URL ${normalUrl(mine.endpoint.url)}`,
      );
  }
  return out;
}
