import { loadConfig } from "../config.ts";
import { exitCodeFor, realDoctor, renderReport } from "../doctor.ts";
import { realExec } from "../exec.ts";
import { GitHub } from "../github.ts";
import type { Instance } from "../instance.ts";
import { loadRepoConfigSafe, resolveTargetBranch } from "../repo-config.ts";

/**
 * `foreman -p <name> doctor`: one probe session in the foreground, the report on stdout, the
 * exit code from the report (0 clean, 1 something to fix, 2 the session failed). A bad
 * `.foreman/config.json` warns and falls back to defaults like every control command; the
 * target branch falls back to `main` when `gh` cannot say, because it only shapes deny rules.
 */
export async function runDoctorCommand(
  instance: Instance,
  o: { json: boolean; replay: boolean },
  out: (s: string) => void,
): Promise<number> {
  const cfg = loadConfig(instance.configPath);
  const { config: repo, error } = loadRepoConfigSafe(cfg.repoDir);
  if (error) process.stderr.write(`warning: ${error}; using defaults\n`);
  let targetBranch = "main";
  try {
    const gh = new GitHub(
      { repo: cfg.repo, owner: cfg.owner, project: cfg.project },
      realExec,
      true,
    );
    targetBranch = await resolveTargetBranch(repo, () => gh.defaultBranch());
  } catch {
    process.stderr.write("warning: could not resolve the target branch; assuming main\n");
  }
  const report = await realDoctor({
    cfg,
    repo,
    targetBranch,
    stateDir: instance.dir,
    replay: o.replay,
  });
  out(o.json ? JSON.stringify(report, null, 2) : renderReport(report, instance.name).trimEnd());
  return exitCodeFor(report);
}
