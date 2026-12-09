import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** One daemon per instance: the file holds the pid of the daemon that serves it. */
export const LOCK_FILENAME = "daemon.lock";

export type LockResult = { ok: true; release: () => void } | { ok: false; holder: number };

function holderOf(path: string): number | null {
  try {
    const n = Number(readFileSync(path, "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/**
 * Takes the instance's daemon lock for `pid`, or names the live process that holds it. A lock
 * whose holder is gone, or that holds no pid, is taken over: a daemon killed outright leaves its
 * file behind, and that must not keep the instance down. Two daemons on one instance each resume
 * the other's open claims, which started two builders in one worktree on 2026-12-01.
 */
export function acquireDaemonLock(
  dir: string,
  pid: number,
  pidAlive: (pid: number) => boolean,
): LockResult {
  const path = join(dir, LOCK_FILENAME);
  try {
    writeFileSync(path, `${pid}\n`, { flag: "wx" });
  } catch {
    const holder = holderOf(path);
    if (holder !== null && holder !== pid && pidAlive(holder)) return { ok: false, holder };
    writeFileSync(path, `${pid}\n`);
  }
  return {
    ok: true,
    release: () => {
      if (holderOf(path) !== pid) return;
      try {
        unlinkSync(path);
      } catch {
        // Already gone: nothing to release.
      }
    },
  };
}
