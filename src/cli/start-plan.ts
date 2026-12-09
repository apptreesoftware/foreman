export type StartPlan = "refuse-running" | "refuse-launchd" | "spawn";

/**
 * What `foreman start` does. A live daemon is refused first. Then an instance whose launchd agent
 * is installed is left to launchd: it restarts its own daemon (`KeepAlive`), so a second one from
 * `start` would race it for the instance (issue #22, 2026-12-01).
 */
export function startPlan(launchd: boolean, running: number | null): StartPlan {
  if (running !== null) return "refuse-running";
  return launchd ? "refuse-launchd" : "spawn";
}
