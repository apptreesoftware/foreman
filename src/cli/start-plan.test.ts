import { describe, expect, it } from "vitest";
import { startPlan } from "./start-plan.ts";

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
