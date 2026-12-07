import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type ArchivedPr, artifactIndex, readArchivedPrs } from "./artifacts.ts";

const at = (iso: string) => new Date(iso);

describe("readArchivedPrs", () => {
  it("lists numbered PR directories with their files, newest first", () => {
    const dir = mkdtempSync(join(tmpdir(), "artifacts-"));
    mkdirSync(join(dir, "640", "nested"), { recursive: true });
    writeFileSync(join(dir, "640", "02-b.png"), "");
    writeFileSync(join(dir, "640", "01-a.txt"), "");
    writeFileSync(join(dir, "640", "nested", "03-c.txt"), "");
    mkdirSync(join(dir, "652"));
    writeFileSync(join(dir, "652", "01-x.png"), "");
    mkdirSync(join(dir, "not-a-pr"));
    writeFileSync(join(dir, "README"), "");
    utimesSync(join(dir, "640"), at("2026-12-01T00:00:00Z"), at("2026-12-01T00:00:00Z"));
    utimesSync(join(dir, "652"), at("2026-12-05T00:00:00Z"), at("2026-12-05T00:00:00Z"));
    const prs = readArchivedPrs(dir);
    expect(prs.map((p) => p.pr)).toEqual([652, 640]);
    expect(prs[1]?.files).toEqual(["01-a.txt", "02-b.png", join("nested", "03-c.txt")]);
  });
  it("is empty when nothing was ever archived", () => {
    expect(readArchivedPrs(join(tmpdir(), "foreman-no-such-dir-xyz"))).toEqual([]);
  });
});

describe("artifactIndex", () => {
  const dir = "/home/u/.foreman/mc/artifacts";
  const archived: ArchivedPr[] = [
    { pr: 652, modifiedAt: at("2026-12-05T00:00:00Z"), files: ["01-x.png", "02-y.txt"] },
    { pr: 640, modifiedAt: at("2026-12-01T00:00:00Z"), files: ["01-a.txt"] },
    { pr: 500, modifiedAt: at("2026-10-01T00:00:00Z"), files: ["01-old.png"] },
  ];
  it("lists only PRs archived since the plan was applied, with the path to cite and how to read", () => {
    const text = artifactIndex(dir, archived, "2026-11-30T00:00:00Z");
    expect(text).toContain("- #652: 01-x.png, 02-y.txt");
    expect(text).toContain("- #640: 01-a.txt");
    expect(text).not.toContain("#500");
    expect(text).toContain(`${dir}/<pr>/<file>`);
    expect(text).toContain("Read tool");
    expect(text).toContain("Bash on that directory is denied");
  });
  it("says so when nothing was archived during the phase", () => {
    expect(artifactIndex(dir, archived, "2026-12-06T00:00:00Z")).toBe(
      `No validator artifacts were archived in ${dir} since this phase's plan was applied.`,
    );
  });
  it("lists everything, newest first, when the epic never had a plan applied", () => {
    const text = artifactIndex(dir, archived, null);
    expect(text).toContain("#500");
    expect(text.indexOf("#652")).toBeLessThan(text.indexOf("#500"));
  });
  it("stays bounded however much was archived", () => {
    const many: ArchivedPr[] = Array.from({ length: 70 }, (_, i) => ({
      pr: 1000 + i,
      modifiedAt: at("2026-12-05T00:00:00Z"),
      files: Array.from({ length: 45 }, (_, j) => `${j}.png`),
    }));
    const text = artifactIndex(dir, many, "2026-12-01T00:00:00Z");
    expect(text).toContain("and 5 more");
    expect(text).toContain("- and 10 more PRs not listed");
    expect(text.split("\n")).toHaveLength(1 + 60 + 1);
  });
});
