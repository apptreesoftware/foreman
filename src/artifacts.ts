import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** One archived PR: `<artifactsDir>/<pr>/` and the file names in it. */
export interface ArchivedPr {
  pr: number;
  /** When the directory last changed: the validator's last archive into it. */
  modifiedAt: Date;
  files: string[];
}

/** More than this many PRs or files per PR are summarised, so the prompt stays bounded. */
const MAX_PRS = 60;
const MAX_FILES = 40;

/**
 * Every `<artifactsDir>/<pr>/` the foreman has archived, newest first. Anything that is not a
 * numbered directory is ignored, and so is a directory that cannot be read.
 */
export function readArchivedPrs(artifactsDir: string): ArchivedPr[] {
  if (!existsSync(artifactsDir)) return [];
  const out: ArchivedPr[] = [];
  for (const name of readdirSync(artifactsDir)) {
    if (!/^\d+$/.test(name)) continue;
    const dir = join(artifactsDir, name);
    try {
      const st = statSync(dir);
      if (!st.isDirectory()) continue;
      const files = readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
        .sort();
      out.push({ pr: Number(name), modifiedAt: st.mtime, files });
    } catch {}
  }
  return out.sort((a, b) => b.modifiedAt.getTime() - a.modifiedAt.getTime() || b.pr - a.pr);
}

/**
 * The phase-closer's index of validator artifacts, handed to it in the prompt's notes. A role
 * session cannot list a directory outside its worktree: Bash on the path is denied and headless
 * Claude Code has no Glob or Grep tool, so before this it tried `ls` on the archive and was
 * refused. Only PRs archived since the phase's plan was applied are listed (all of them, newest
 * first and bounded, when the epic has no such comment); the phase-closer still picks the ones that
 * belong to its merged PRs.
 */
export function artifactIndex(
  artifactsDir: string,
  archived: ArchivedPr[],
  since: string | null,
): string {
  const from = since === null ? 0 : new Date(since).getTime();
  const recent = archived.filter((a) => a.modifiedAt.getTime() >= from);
  const when = since === null ? "" : " since this phase's plan was applied";
  if (recent.length === 0) return `No validator artifacts were archived in ${artifactsDir}${when}.`;
  const shown = recent.slice(0, MAX_PRS);
  const lines = shown.map((a) => {
    const names = a.files.slice(0, MAX_FILES).join(", ");
    const more = a.files.length > MAX_FILES ? `, and ${a.files.length - MAX_FILES} more` : "";
    return `- #${a.pr}: ${names || "(empty)"}${more}`;
  });
  if (recent.length > shown.length)
    lines.push(`- and ${recent.length - shown.length} more PRs not listed`);
  return [
    `Validator artifacts archived in ${artifactsDir}/<pr>/${when}, newest first, by PR. This list is the only way to see them: Bash on that directory is denied and there is no Glob tool. Cite them as ${artifactsDir}/<pr>/<file>; open one with the Read tool if you need its contents.`,
    ...lines,
  ].join("\n");
}
