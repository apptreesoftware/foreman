import { describe, expect, it } from "vitest";
import { launchdRestartMessage, startPlan } from "./start-plan.ts";

describe("startPlan", () => {
  it("spawns only when nothing is running and launchd does not manage the instance", () => {
    expect(startPlan(false, null)).toBe("spawn");
  });
  it("refuses while a daemon is running, launchd or not", () => {
    expect(startPlan(false, 123)).toBe("refuse-running");
    expect(startPlan(true, 123)).toBe("refuse-running");
  });
  it("leaves a launchd-managed instance to launchd, which starts it itself", () => {
    expect(startPlan(true, null)).toBe("refuse-launchd");
  });
});

describe("launchdRestartMessage", () => {
  it("says stopped only when the stop saw the daemon exit", () => {
    expect(launchdRestartMessage("widgets", true)).toBe(
      "stopped; launchd starts widgets again within a minute",
    );
  });
  it("says only that the stop was requested when the daemon is still finishing", () => {
    expect(launchdRestartMessage("widgets", false)).toBe(
      "stop requested; launchd starts widgets again once it has exited",
    );
  });
});
