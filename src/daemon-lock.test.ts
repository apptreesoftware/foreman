import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { acquireDaemonLock, LOCK_FILENAME } from "./daemon-lock.ts";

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

// Real processes, not workers: the lock is between daemons, and process.kill(pid, 0) is how a
// holder is judged alive. Each child loads the module through tsx, says it is ready, spins until
// the go file appears so all of them call acquireDaemonLock at once, reports, and stays alive
// (so its lock stays live) until the test ends it.
const CHILD = `
import { existsSync } from "node:fs";
const [, , mod, dir, go] = process.argv;
const { acquireDaemonLock } = await import(mod);
const alive = (p) => { try { process.kill(p, 0); return true; } catch { return false; } };
setTimeout(() => process.exit(3), 30000).unref();
process.stdout.write("ready\\n");
while (!existsSync(go)) {}
let out;
try {
  const r = acquireDaemonLock(dir, process.pid, alive);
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

async function race(n: number, seed: string | null): Promise<{ reports: Report[]; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), "lock-race-"));
  const scratch = mkdtempSync(join(tmpdir(), "lock-race-bin-"));
  const script = join(scratch, "child.mjs");
  const go = join(scratch, "go");
  writeFileSync(script, CHILD);
  if (seed !== null) writeFileSync(join(dir, LOCK_FILENAME), seed);
  const children: ChildProcess[] = [];
  try {
    const lines = await Promise.all(
      Array.from({ length: n }, () => {
        const c = spawn(process.execPath, ["--import", "tsx", script, MOD, dir, go], {
          cwd: ROOT,
          stdio: ["ignore", "pipe", "inherit"],
        });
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
});
