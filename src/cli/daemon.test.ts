import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { LOCK_FILENAME } from "../daemon-lock.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();

// A real `foreman run`, isolated: HOME is a temp directory (so no real instance, gh login or
// ~/.foreman is visible), the config lives in it, and its repoDir is a temp clone one commit
// behind its temp origin. The lock is held by a live process whose command line is a foreman
// daemon's, so the run must refuse.
describe("foreman run with the instance already served (issue #22)", () => {
  it("refuses before pulling the clone", async () => {
    const home = mkdtempSync(join(tmpdir(), "daemon-home-"));
    const origin = join(home, "origin.git");
    const seed = join(home, "seed");
    const clone = join(home, "clone");
    execFileSync("git", ["init", "-q", "--bare", origin]);
    execFileSync("git", ["clone", "-q", origin, seed], { stdio: "ignore" });
    git(seed, "commit", "-q", "--allow-empty", "-m", "one");
    git(seed, "push", "-q", "origin", "HEAD");
    execFileSync("git", ["clone", "-q", origin, clone], { stdio: "ignore" });
    git(seed, "commit", "-q", "--allow-empty", "-m", "two");
    git(seed, "push", "-q", "origin", "HEAD");
    const before = git(clone, "rev-parse", "HEAD");

    const dir = join(home, ".foreman", "t");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "foreman.json"),
      JSON.stringify({
        repo: "acme/widgets",
        project: 1,
        host: "test",
        repoDir: clone,
        webPort: 1,
      }),
    );
    const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", "foreman", "run"]);
    try {
      writeFileSync(join(dir, LOCK_FILENAME), `${holder.pid}\n`);
      const run = spawn(
        process.execPath,
        ["--import", "tsx", "src/cli/main.ts", "-p", "t", "run"],
        {
          cwd: ROOT,
          env: { PATH: process.env.PATH, HOME: home },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const killer = setTimeout(() => run.kill("SIGKILL"), 20000);
      let stderr = "";
      run.stderr?.on("data", (d: Buffer) => {
        stderr += d.toString();
      });
      const code = await new Promise<number | null>((r) => run.on("exit", r));
      clearTimeout(killer);
      expect(code).toBe(2);
      expect(stderr).toContain(`instance t is already served by pid ${holder.pid}`);
      expect(git(clone, "rev-parse", "HEAD")).toBe(before);
    } finally {
      holder.kill("SIGKILL");
    }
  }, 30000);
});
