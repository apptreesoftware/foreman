import { type ChildProcess, spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  acquireDaemonLock,
  isForemanDaemon,
  isForemanDaemonCommand,
  LOCK_FILENAME,
  lockRefusal,
} from "./daemon-lock.ts";

const dir = () => mkdtempSync(join(tmpdir(), "lock-"));

describe("acquireDaemonLock", () => {
  it("takes a free lock, writing its own pid, and releases it", () => {
    const d = dir();
    const r = acquireDaemonLock(d, 100, () => false);
    expect(r.ok).toBe(true);
    expect(readFileSync(join(d, LOCK_FILENAME), "utf8").trim()).toBe("100");
    if (r.ok) r.release();
    expect(existsSync(join(d, LOCK_FILENAME))).toBe(false);
  });
  it("refuses while another live process holds it, naming that pid", () => {
    const d = dir();
    writeFileSync(join(d, LOCK_FILENAME), "200\n");
    expect(acquireDaemonLock(d, 100, (pid) => pid === 200)).toEqual({ ok: false, holder: 200 });
    expect(readFileSync(join(d, LOCK_FILENAME), "utf8").trim()).toBe("200");
  });
  it("takes over a lock whose holder is gone, or that holds no pid", () => {
    for (const stale of ["200\n", "", "not a pid"]) {
      const d = dir();
      writeFileSync(join(d, LOCK_FILENAME), stale);
      const r = acquireDaemonLock(d, 100, () => false);
      expect(r.ok).toBe(true);
      expect(readFileSync(join(d, LOCK_FILENAME), "utf8").trim()).toBe("100");
    }
  });
  it("takes over a lock naming a live pid that is not a foreman daemon (a reused pid)", () => {
    const d = dir();
    writeFileSync(join(d, LOCK_FILENAME), "200\n");
    const asked: number[] = [];
    const r = acquireDaemonLock(
      d,
      100,
      () => true,
      (pid) => {
        asked.push(pid);
        return false;
      },
    );
    expect(r.ok).toBe(true);
    expect(asked).toEqual([200]);
    expect(readFileSync(join(d, LOCK_FILENAME), "utf8").trim()).toBe("100");
  });
  it("refuses while a live foreman daemon holds it", () => {
    const d = dir();
    writeFileSync(join(d, LOCK_FILENAME), "200\n");
    expect(
      acquireDaemonLock(
        d,
        100,
        () => true,
        () => true,
      ),
    ).toEqual({ ok: false, holder: 200 });
  });
  it("does not ask whether a dead holder is a daemon", () => {
    const d = dir();
    writeFileSync(join(d, LOCK_FILENAME), "200\n");
    let asked = 0;
    const r = acquireDaemonLock(
      d,
      100,
      () => false,
      () => {
        asked++;
        return true;
      },
    );
    expect(r.ok).toBe(true);
    expect(asked).toBe(0);
  });
  it("treats its own pid in the file as its own lock", () => {
    const d = dir();
    writeFileSync(join(d, LOCK_FILENAME), "100\n");
    expect(acquireDaemonLock(d, 100, () => true).ok).toBe(true);
  });
  it("release leaves a lock another process has since taken", () => {
    const d = dir();
    const r = acquireDaemonLock(d, 100, () => false);
    writeFileSync(join(d, LOCK_FILENAME), "300\n");
    if (r.ok) r.release();
    expect(readFileSync(join(d, LOCK_FILENAME), "utf8").trim()).toBe("300");
  });
});

describe("acquireDaemonLock and the break file", () => {
  const staleBreak = (d: string) => {
    const b = join(d, `${LOCK_FILENAME}.break`);
    writeFileSync(b, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(b, old, old);
    return b;
  };
  it("does not throw when the break file is cleared under it, and still takes the lock", () => {
    const d = dir();
    writeFileSync(join(d, LOCK_FILENAME), "200\n");
    const b = join(d, `${LOCK_FILENAME}.break`);
    const r = acquireDaemonLock(
      d,
      100,
      () => false,
      () => true,
      { pause: (p) => p === "takeover" && unlinkSync(b), wait: () => {} },
    );
    expect(r.ok).toBe(true);
    expect(readFileSync(join(d, LOCK_FILENAME), "utf8").trim()).toBe("100");
  });
  it("leaves a break file another starter linked after it judged the old one abandoned", () => {
    const d = dir();
    writeFileSync(join(d, LOCK_FILENAME), "200\n");
    const b = staleBreak(d);
    const r = acquireDaemonLock(
      d,
      100,
      () => false,
      () => true,
      {
        pause: (p) => {
          if (p !== "abandon") return;
          unlinkSync(b);
          writeFileSync(b, "other takeover\n");
        },
        wait: () => {},
      },
    );
    expect(r.ok).toBe(false);
    expect(readFileSync(b, "utf8")).toBe("other takeover\n");
  }, 10000);
});

describe("acquireDaemonLock confirming a takeover", () => {
  const never = () => false;
  const yes = () => true;
  it("waits and re-reads the lock after a takeover, and refuses naming a different holder", () => {
    const d = dir();
    writeFileSync(join(d, LOCK_FILENAME), "200\n");
    const waits: number[] = [];
    const r = acquireDaemonLock(d, 100, never, yes, {
      wait: (ms) => {
        waits.push(ms);
        unlinkSync(join(d, LOCK_FILENAME));
        writeFileSync(join(d, LOCK_FILENAME), "300\n");
      },
    });
    expect(waits).toEqual([100]);
    expect(r).toEqual({ ok: false, holder: 300 });
  });
  it("keeps the lock when it still names this pid after the wait", () => {
    const d = dir();
    writeFileSync(join(d, LOCK_FILENAME), "200\n");
    expect(acquireDaemonLock(d, 100, never, yes, { wait: () => {} }).ok).toBe(true);
  });
  it("does not wait after a plain free-lock acquisition", () => {
    const d = dir();
    let waited = false;
    expect(acquireDaemonLock(d, 100, never, yes, { wait: () => (waited = true) }).ok).toBe(true);
    expect(waited).toBe(false);
  });
});

describe("acquireDaemonLock giving up on another takeover", () => {
  const give = (holderAlive: boolean) => {
    const d = dir();
    writeFileSync(join(d, LOCK_FILENAME), "200\n");
    // Someone else's takeover is in progress: a fresh break file that never goes away.
    writeFileSync(join(d, `${LOCK_FILENAME}.break`), "");
    return acquireDaemonLock(
      d,
      100,
      (pid) => pid === 200 && holderAlive,
      () => true,
      { breakWaitMs: 50 },
    );
  };
  it("says it is being taken over when the old holder is dead", () => {
    expect(give(false)).toEqual({ ok: false, holder: 200, takingOver: true });
  });
  it("names the live holder when there is one, as before", () => {
    // seen is live here, so it never reaches takeover: the plain refusal.
    expect(give(true)).toEqual({ ok: false, holder: 200 });
  });
  it("words the refusal", () => {
    expect(lockRefusal("widgets", 200, "/x/daemon.lock", true)).toBe(
      "foreman: instance widgets is being taken over by another start; try again",
    );
  });
  it("starts the abandonment clock at the break file's mtime, not at the start of the attempt", () => {
    const d = dir();
    writeFileSync(join(d, LOCK_FILENAME), "200\n");
    const b = join(d, `${LOCK_FILENAME}.break`);
    writeFileSync(b, "");
    const old = new Date(Date.now() - 11_000);
    utimesSync(b, old, old);
    const t = Date.now();
    expect(acquireDaemonLock(d, 100, () => false, undefined, { wait: () => {} }).ok).toBe(true);
    expect(Date.now() - t).toBeLessThan(1000);
  });
});

describe("isForemanDaemonCommand", () => {
  it("is true for a foreman daemon's command line, from launchd, start or a clone", () => {
    expect(
      isForemanDaemonCommand(
        "/opt/homebrew/bin/node /usr/local/lib/node_modules/@apptreesoftware/foreman/dist/cli/main.js -p widgets run",
      ),
    ).toBe(true);
    expect(isForemanDaemonCommand("node /Users/me/foreman/src/cli/main.ts -p widgets run")).toBe(
      true,
    );
  });
  it("is false for any other process that now has the pid", () => {
    expect(isForemanDaemonCommand("/Applications/Safari.app/Contents/MacOS/Safari")).toBe(false);
    expect(isForemanDaemonCommand("node /usr/local/bin/foreman -p widgets status")).toBe(false);
    expect(isForemanDaemonCommand("")).toBe(false);
  });
});

describe("isForemanDaemon", () => {
  it("reads a live process's command line, and calls a gone pid not a daemon", async () => {
    const other = spawn("sleep", ["30"]);
    const daemon = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", "foreman", "run"]);
    try {
      await new Promise((r) => setTimeout(r, 200));
      expect(isForemanDaemon(other.pid as number)).toBe(false);
      expect(isForemanDaemon(daemon.pid as number)).toBe(true);
      // Above macOS's pid range; on a host where it is alive, it is still not a foreman daemon.
      expect(isForemanDaemon(999999)).toBe(false);
    } finally {
      other.kill("SIGKILL");
      daemon.kill("SIGKILL");
    }
  });
});

describe("lockRefusal", () => {
  it("names the holder and the lock file, and how to clear a lock a non-daemon holds", () => {
    expect(lockRefusal("widgets", 4242, "/h/.foreman/widgets/daemon.lock")).toBe(
      "foreman: instance widgets is already served by pid 4242 (/h/.foreman/widgets/daemon.lock); stop it, or delete the lock file if pid 4242 is not a foreman daemon",
    );
  });
});

// Real processes, not workers: the lock is between daemons, and process.kill(pid, 0) is how a
// holder is judged alive. Each child loads the module through tsx, says it is ready, spins until
// the go file appears so all of them call acquireDaemonLock at once, reports, and stays alive
// (so its lock stays live) until the test ends it.
const CHILD = `
import { existsSync } from "node:fs";
const [, , mod, dir, go, pauseMs] = process.argv;
const pause = Number(pauseMs) > 0 ? () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(pauseMs)) : undefined;
const { acquireDaemonLock } = await import(mod);
const alive = (p) => { try { process.kill(p, 0); return true; } catch { return false; } };
setTimeout(() => process.exit(3), 30000).unref();
process.stdout.write("ready\\n");
while (!existsSync(go)) {}
let out;
try {
  const r = acquireDaemonLock(dir, process.pid, alive, () => true, { pause });
  out = { pid: process.pid, ok: r.ok, holder: r.ok ? null : r.holder };
} catch (e) {
  out = { pid: process.pid, error: String(e) };
}
process.stdout.write(JSON.stringify(out) + "\\n");
setInterval(() => {}, 1000);
`;
const ROOT = resolve(import.meta.dirname, "..");
const MOD = pathToFileURL(join(import.meta.dirname, "daemon-lock.ts")).href;

type Report = { pid: number; ok?: boolean; holder?: number | null; error?: string };

async function race(
  n: number,
  seed: string | null,
  opts: { staleBreak?: boolean; pauseMs?: number } = {},
): Promise<{ reports: Report[]; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), "lock-race-"));
  const scratch = mkdtempSync(join(tmpdir(), "lock-race-bin-"));
  const script = join(scratch, "child.mjs");
  const go = join(scratch, "go");
  writeFileSync(script, CHILD);
  if (seed !== null) writeFileSync(join(dir, LOCK_FILENAME), seed);
  if (opts.staleBreak) {
    // What a takeover killed mid-way leaves behind: a break file well past its abandonment time.
    const b = join(dir, `${LOCK_FILENAME}.break`);
    writeFileSync(b, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(b, old, old);
  }
  const children: ChildProcess[] = [];
  try {
    const lines = await Promise.all(
      Array.from({ length: n }, () => {
        const c = spawn(
          process.execPath,
          ["--import", "tsx", script, MOD, dir, go, String(opts.pauseMs ?? 0)],
          {
            cwd: ROOT,
            stdio: ["ignore", "pipe", "inherit"],
          },
        );
        children.push(c);
        return new Promise<{ ready: Promise<void>; report: Promise<Report> }>((ok) => {
          let buf = "";
          let readyFn: () => void = () => {};
          let reportFn: (r: Report) => void = () => {};
          const ready = new Promise<void>((r) => {
            readyFn = r;
          });
          const report = new Promise<Report>((r) => {
            reportFn = r;
          });
          c.stdout?.on("data", (d: Buffer) => {
            buf += d.toString();
            const parts = buf.split("\n");
            buf = parts.pop() ?? "";
            for (const line of parts) {
              if (line === "ready") readyFn();
              else if (line.startsWith("{")) reportFn(JSON.parse(line) as Report);
            }
          });
          c.on("exit", (code) => reportFn({ pid: c.pid ?? -1, error: `exited ${code}` }));
          ok({ ready, report });
        });
      }),
    );
    await Promise.all(lines.map((l) => l.ready));
    writeFileSync(go, "");
    const reports = await Promise.all(lines.map((l) => l.report));
    return { reports, dir };
  } finally {
    for (const c of children) c.kill("SIGKILL");
  }
}

describe("acquireDaemonLock across real processes", () => {
  const check = ({ reports, dir }: { reports: Report[]; dir: string }) => {
    expect(reports.filter((r) => r.error)).toEqual([]);
    const winners = reports.filter((r) => r.ok);
    expect(winners).toHaveLength(1);
    const winner = winners[0]?.pid;
    // Every loser names the process that actually holds it, and no temp file is left behind.
    expect(reports.filter((r) => !r.ok).every((r) => r.holder === winner)).toBe(true);
    expect(readFileSync(join(dir, LOCK_FILENAME), "utf8").trim()).toBe(String(winner));
    expect(readdirSync(dir)).toEqual([LOCK_FILENAME]);
  };
  it("lets exactly one of 20 racing processes take a free lock", async () => {
    check(await race(20, null));
  }, 60000);
  it("lets exactly one of 20 racing processes take over a stale lock", async () => {
    check(await race(20, "999999\n"));
  }, 60000);
  it("lets exactly one of 20 take over a stale lock when a killed takeover left its break file", async () => {
    check(await race(20, "999999\n", { staleBreak: true, pauseMs: 30 }));
  }, 90000);
});
