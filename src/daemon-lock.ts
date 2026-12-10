import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/** One daemon per instance: the file holds the pid of the daemon that serves it. */
export const LOCK_FILENAME = "daemon.lock";

/** `holder` is null only when the lock is held but its file names no pid. */
export type LockResult =
  | { ok: true; release: () => void }
  | { ok: false; holder: number | null; takingOver?: true };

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

/** True when a `ps -o command=` line is a foreman daemon: `foreman … run`, from any install. */
export function isForemanDaemonCommand(command: string): boolean {
  return command.includes("foreman") && /\srun(\s|$)/.test(command);
}

/**
 * Whether the live process `pid` is a foreman daemon, by its command line. A pid is reused once
 * its process exits, so a stale lock can name an unrelated process that must not keep the
 * instance down. When `ps` cannot say (timeout, no `ps`), it counts as a daemon: refusing costs
 * one launchd retry, while a wrong takeover is two daemons on one instance.
 */
export function isForemanDaemon(pid: number): boolean {
  try {
    const out = execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return isForemanDaemonCommand(out.trim());
  } catch (e) {
    // `ps -p` exits 1 with nothing printed when the process has gone since it was seen alive.
    const err = e as { status?: number | null; stdout?: string };
    return !(err.status === 1 && !err.stdout?.trim());
  }
}

/** The line `foreman run` exits with when another daemon holds the instance. */
export function lockRefusal(
  instance: string,
  holder: number | null,
  lockPath: string,
  takingOver = false,
): string {
  if (takingOver)
    return `foreman: instance ${instance} is being taken over by another start; try again`;
  if (holder === null)
    return `foreman: instance ${instance} is being taken by another process (${lockPath}); try again, or delete the lock file if no foreman daemon serves it`;
  return `foreman: instance ${instance} is already served by pid ${holder} (${lockPath}); stop it, or delete the lock file if pid ${holder} is not a foreman daemon`;
}

/** Test seams: `pause` is called at named points inside a takeover; `wait` is the post-takeover delay. */
export type LockDeps = {
  pause?: (point: string) => void;
  wait?: (ms: number) => void;
  breakWaitMs?: number;
};

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** How long after a takeover the lock is read again to confirm it is still ours. */
const CONFIRM_MS = 100;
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
function takeOver(
  path: string,
  temp: string,
  seen: number | null,
  pause: (point: string) => void,
  waitMs: number,
): "taken" | "lost" | "gave-up" {
  const breakPath = `${path}.break`;
  const deadline = Date.now() + waitMs;
  while (!tryLink(temp, breakPath)) {
    // A process killed inside its takeover leaves the file behind; it must not block for ever.
    try {
      const before = identify(breakPath);
      if (before && Date.now() - before.mtimeMs > BREAK_ABANDONED_MS) {
        pause("abandon");
        // Another starter may have cleared it and linked its own since: remove only the file we
        // judged abandoned, never a live takeover's.
        removeIfSame(breakPath, before);
      }
    } catch {
      // Gone already: try again.
    }
    if (Date.now() > deadline) return "gave-up";
    sleepMs(5);
  }
  // The break file is a hard link of our temp file: same inode and contents (our pid), and no
  // window to read it gone.
  const mine = identify(temp);
  try {
    pause("takeover");
    if (existsSync(path) && holderOf(path) === seen) removeIfExists(path);
    return tryLink(temp, path) ? "taken" : "lost";
  } finally {
    if (mine) removeIfSame(breakPath, mine);
  }
}

function removeIfExists(path: string): void {
  try {
    unlinkSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

/**
 * Which file is at `path` now: its inode, device, age and contents, all read through one open
 * descriptor so they describe the same file. The inode alone is not enough: Linux hands a
 * just-deleted file's inode to the next file created, so a break file another starter linked a
 * moment later can carry the inode of the one it replaced. The contents are the creator's pid,
 * which two live starters never share. Null when the file is gone.
 */
interface FileIdentity {
  ino: number;
  dev: number;
  mtimeMs: number;
  body: string;
}

function identify(path: string): FileIdentity | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  try {
    const st = fstatSync(fd);
    return { ino: st.ino, dev: st.dev, mtimeMs: st.mtimeMs, body: readFileSync(fd, "utf8") };
  } finally {
    closeSync(fd);
  }
}

/** Unlinks `path` only while it is still the file `was` describes; already gone is success. */
function removeIfSame(path: string, was: FileIdentity): void {
  const now = identify(path);
  if (now && now.ino === was.ino && now.dev === was.dev && now.body === was.body) {
    removeIfExists(path);
  }
}

/**
 * Takes the instance's daemon lock for `pid`, or names the live process that holds it. The file
 * is written whole under a temporary name and hard-linked into place, so it is never seen empty
 * and two processes can never both create it. A lock whose holder is gone, or that holds no pid,
 * is taken over: a daemon killed outright leaves its file behind, and that must not keep the
 * instance down. Two daemons on one instance each resume the other's open claims, which started
 * two builders in one worktree on 2026-12-01. `isDaemon` is asked only about a live holder; a
 * live holder it rejects (a reused pid) is stale too. Absent, every live holder holds the lock.
 */
export function acquireDaemonLock(
  dir: string,
  pid: number,
  pidAlive: (pid: number) => boolean,
  isDaemon: (pid: number) => boolean = () => true,
  deps: LockDeps = {},
): LockResult {
  const pause = deps.pause ?? (() => {});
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
    if (seen !== null && pidAlive(seen) && isDaemon(seen)) return { ok: false, holder: seen };
    const outcome = takeOver(path, temp, seen, pause, deps.breakWaitMs ?? BREAK_WAIT_MS);
    if (outcome === "taken") {
      // A takeover that raced another one can still have been undone: look again before
      // anything is started on the strength of this lock.
      (deps.wait ?? sleepMs)(CONFIRM_MS);
      const now = holderOf(path);
      return now === pid ? held : { ok: false, holder: now };
    }
    const now = holderOf(path);
    // Gave up on someone else's takeover and nobody live holds the lock: say so, rather than
    // naming a dead pid as if it served the instance.
    if (outcome === "gave-up" && (now === null || !pidAlive(now)))
      return { ok: false, holder: now, takingOver: true };
    return { ok: false, holder: now };
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // Never created or already gone.
    }
  }
}
