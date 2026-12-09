import { randomBytes } from "node:crypto";
import { existsSync, linkSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** One daemon per instance: the file holds the pid of the daemon that serves it. */
export const LOCK_FILENAME = "daemon.lock";

/** `holder` is null only when the lock is held but its file names no pid. */
export type LockResult = { ok: true; release: () => void } | { ok: false; holder: number | null };

function parsePid(text: string): number | null {
  const n = Number(text.trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

function holderOf(path: string): number | null {
  try {
    return parsePid(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** Creates `path` as a hard link to `temp`: atomic, and EEXIST (false) while anyone holds it. */
function tryLink(temp: string, path: string): boolean {
  try {
    linkSync(temp, path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** How long a takeover may hold `daemon.lock.break` before another process may clear it. */
const BREAK_ABANDONED_MS = 10_000;
/** How long a process waits for another's takeover to finish before it gives up and refuses. */
const BREAK_WAIT_MS = 3_000;

/**
 * Replaces a stale lock that named `seen` with ours, under `daemon.lock.break` so that only one
 * process at a time checks and removes it: without that, one process could delete the lock
 * another had just taken in its place (two of twenty racing processes both won, in the test).
 * The lock is removed only if it still names `seen`; true when ours is now linked in place.
 */
function takeOver(path: string, temp: string, seen: number | null): boolean {
  const breakPath = `${path}.break`;
  const deadline = Date.now() + BREAK_WAIT_MS;
  while (!tryLink(temp, breakPath)) {
    // A process killed inside its takeover leaves the file behind; it must not block for ever.
    try {
      if (Date.now() - statSync(breakPath).mtimeMs > BREAK_ABANDONED_MS) unlinkSync(breakPath);
    } catch {
      // Gone already: try again.
    }
    if (Date.now() > deadline) return false;
    sleepMs(5);
  }
  try {
    if (existsSync(path) && holderOf(path) === seen) unlinkSync(path);
    return tryLink(temp, path);
  } finally {
    unlinkSync(breakPath);
  }
}

/**
 * Takes the instance's daemon lock for `pid`, or names the live process that holds it. The file
 * is written whole under a temporary name and hard-linked into place, so it is never seen empty
 * and two processes can never both create it. A lock whose holder is gone, or that holds no pid,
 * is taken over: a daemon killed outright leaves its file behind, and that must not keep the
 * instance down. Two daemons on one instance each resume the other's open claims, which started
 * two builders in one worktree on 2026-12-01.
 */
export function acquireDaemonLock(
  dir: string,
  pid: number,
  pidAlive: (pid: number) => boolean,
): LockResult {
  const path = join(dir, LOCK_FILENAME);
  const temp = join(dir, `${LOCK_FILENAME}.${pid}.${randomBytes(6).toString("hex")}`);
  writeFileSync(temp, `${pid}\n`, { flag: "wx" });
  const held: LockResult = {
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
  try {
    if (tryLink(temp, path)) return held;
    const seen = holderOf(path);
    if (seen === pid) return held;
    if (seen !== null && pidAlive(seen)) return { ok: false, holder: seen };
    if (takeOver(path, temp, seen)) return held;
    return { ok: false, holder: holderOf(path) };
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // Never created or already gone.
    }
  }
}
