import type { Comment } from "./types.ts";

const SESSION_LINE = /^session ([0-9a-f-]{36}) on \S+ role=\S+ attempt=\d+/;
const PS_LINE = /^\s*(\d+)\s+(.*)$/;

/** Every session id the issue's ledger names (`session <id> on <host> role=…`), once, in order. */
export function ledgerSessionIds(comments: Comment[]): string[] {
  const ids: string[] = [];
  for (const c of comments)
    for (const line of c.body.split("\n")) {
      const id = SESSION_LINE.exec(line)?.[1];
      if (id && !ids.includes(id)) ids.push(id);
    }
  return ids;
}

/**
 * Pids of the `claude` processes in `ps -axo pid=,command=` output whose command line carries
 * `--session-id <id>` or `--resume <id>` for one of `ids`. A line that merely mentions an id
 * (a `tail` on its log) is not a session.
 */
export function liveSessionPids(psOutput: string, ids: string[]): number[] {
  if (ids.length === 0) return [];
  const pids: number[] = [];
  for (const line of psOutput.split("\n")) {
    const m = PS_LINE.exec(line);
    if (!m) continue;
    const command = m[2] as string;
    if (!command.includes("claude")) continue;
    if (
      ids.some((id) => command.includes(`--session-id ${id}`) || command.includes(`--resume ${id}`))
    )
      pids.push(Number(m[1]));
  }
  return pids;
}
