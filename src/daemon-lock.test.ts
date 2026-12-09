import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
