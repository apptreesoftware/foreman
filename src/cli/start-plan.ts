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

/**
 * What `restart` says of a launchd-managed instance. `ctl stop` gives up waiting after a while
 * and says so; a daemon still finishing its bookkeeping then has not stopped yet.
 */
export function launchdRestartMessage(name: string, exited: boolean): string {
  return exited
    ? `stopped; launchd starts ${name} again within a minute`
    : `stop requested; launchd starts ${name} again once it has exited`;
}
