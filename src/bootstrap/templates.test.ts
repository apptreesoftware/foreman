import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scaffoldRepoDir } from "./scaffold.ts";

/** A scaffolded repository to run the shipped hook in, as a session's worktree would. */
function worktree(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "foreman-wt-")));
  scaffoldRepoDir(dir);
  return dir;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const hasLsof = spawnSync("sh", ["-c", "command -v lsof"]).status === 0;

describe.skipIf(!hasLsof)("after-session", () => {
  it("stops what runs inside the worktree and leaves everything else", async () => {
    const wt = worktree();
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "foreman-out-")));
    const inside = spawn("sleep", ["60"], { cwd: join(wt, ".foreman"), detached: true });
    const other = spawn("sleep", ["60"], { cwd: outside, detached: true });
    // A killed child stays visible to kill -0 until its parent (this test) reaps it.
    const insideExit = new Promise<NodeJS.Signals | null>((r) =>
      inside.on("exit", (_c, sig) => r(sig)),
    );
    try {
      // lsof sees a process's cwd only once it has exec'd.
      await new Promise((r) => setTimeout(r, 300));
      const r = spawnSync("sh", [".foreman/hooks/after-session"], {
        cwd: wt,
        encoding: "utf8",
        env: { ...process.env, FOREMAN_WORKTREE: wt },
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain(`stopped ${inside.pid}`);
      expect(await insideExit).toBe("SIGTERM");
      expect(alive(other.pid as number)).toBe(true);
    } finally {
      inside.kill("SIGKILL");
      other.kill("SIGKILL");
    }
  }, 15_000);

  it("is a quiet no-op without a worktree", () => {
    const r = spawnSync("sh", [join(worktree(), ".foreman/hooks/after-session")], {
      encoding: "utf8",
      env: { ...process.env, FOREMAN_WORKTREE: "" },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });
});
