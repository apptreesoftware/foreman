import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WORKTREES_DIRNAME } from "../config.ts";
import { defaultRepoConfig, REPO_DIRNAME } from "../repo-config.ts";
import { AFTER_SESSION, RULES } from "./templates.ts";

/** Writes what a repository needs under `.foreman/`, skipping anything already there. */
export function scaffoldRepoDir(repoDir: string): { written: string[] } {
  const dir = join(repoDir, REPO_DIRNAME);
  const written: string[] = [];
  const put = (rel: string, body: string, mode = 0o644) => {
    const p = join(dir, rel);
    if (existsSync(p)) return;
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, body, { mode });
    written.push(`${REPO_DIRNAME}/${rel}`);
  };
  put("config.json", `${JSON.stringify(defaultRepoConfig(), null, 2)}\n`);
  put("rules.md", RULES);
  put("settings.json", `${JSON.stringify({ allow: [], deny: [] }, null, 2)}\n`);
  put("hooks/after-session", AFTER_SESSION, 0o755);
  return { written };
}

/**
 * `.worktrees/` in the repository's `.gitignore`. Worktrees live inside the clone by default, and
 * a role session's own `git add -A` will otherwise stage them as gitlinks — four nested
 * repositories in a docs PR, and a `git status` nobody can read.
 */
export function ensureWorktreesIgnored(repoDir: string): boolean {
  const p = join(repoDir, ".gitignore");
  const line = `${WORKTREES_DIRNAME}/`;
  const body = existsSync(p) ? readFileSync(p, "utf8") : "";
  if (body.split("\n").some((l) => l.trim() === line || l.trim() === WORKTREES_DIRNAME))
    return false;
  appendFileSync(p, `${body.length > 0 && !body.endsWith("\n") ? "\n" : ""}${line}\n`);
  return true;
}
