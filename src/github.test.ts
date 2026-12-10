import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Exec, ExecResult } from "./exec.ts";
import {
  effortOf,
  GitHub,
  modelOf,
  parseChecks,
  parseClosesIssue,
  parseDependsOn,
  parseTouches,
  phaseOf,
  sizeOf,
  touchesOverlap,
} from "./github.ts";
import type { Issue } from "./types.ts";

const fx = (n: string) => readFileSync(join(import.meta.dirname, "../test/fixtures", n), "utf8");

interface GqlNode {
  number: number;
}
const gqlNodes = (): GqlNode[] =>
  (
    JSON.parse(fx("issues-graphql.json")) as {
      data: { repository: { issues: { nodes: GqlNode[] } } };
    }
  ).data.repository.issues.nodes;

/** The value of the `-f`/`-F` argument named `k`, as `gh api graphql` would receive it. */
function gqlVar(args: string[], k: string): string | null {
  const i = args.findIndex((a) => a.startsWith(`${k}=`));
  return i === -1 ? null : (args[i] as string).slice(k.length + 1);
}

function fakeExec(calls: string[][]): Exec {
  return async (cmd, args) => {
    calls.push([cmd, ...args]);
    const a = args.join(" ");
    if (args[1] === "graphql") {
      const query = gqlVar(args, "query") ?? "";
      if (query.includes("issues("))
        return { code: 0, stdout: fx("issues-graphql.json"), stderr: "" };
      if (query.includes("issue(number:")) {
        const n = Number(gqlVar(args, "number"));
        const one = gqlNodes().find((i) => i.number === n) ?? null;
        return {
          code: 0,
          stdout: JSON.stringify({ data: { repository: { issue: one } } }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    }
    if (a.startsWith("pr list")) return { code: 0, stdout: fx("prs.json"), stderr: "" };
    if (a.startsWith("project field-list"))
      return { code: 0, stdout: fx("fields.json"), stderr: "" };
    if (a.startsWith("project view"))
      return { code: 0, stdout: '{"id":"PVT_kwHOAIlXYM4BiXbz"}', stderr: "" };
    if (a.includes("/sub_issues"))
      return {
        code: 0,
        stdout: '[{"number":125,"title":"Add login"},{"number":126,"title":"Add logout"}]',
        stderr: "",
      };
    if (a.includes("/actions/runs?head_sha=")) return { code: 0, stdout: "77\n", stderr: "" };
    if (a.startsWith("api user"))
      return { code: 0, stdout: '{"login":"matthewtsmith"}', stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
}
const cfg = { repo: "acme/widgets", owner: "acme", project: 2 };

/** A minimal issue node in the shape the GraphQL query asks for. */
function node(number: number, projectItems: unknown[] = []) {
  return {
    number,
    title: `t${number}`,
    body: "",
    state: "OPEN",
    updatedAt: "2026-09-08T00:00:00Z",
    labels: { nodes: [] },
    assignees: { nodes: [] },
    comments: { nodes: [] },
    projectItems: { nodes: projectItems },
  };
}

function page(nodes: unknown[], endCursor: string | null): string {
  return JSON.stringify({
    data: {
      repository: { issues: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes } },
    },
  });
}

const oneIssue = (projectItems: unknown[]): Exec => {
  return async () => ({ code: 0, stdout: page([node(1, projectItems)], null), stderr: "" });
};

const offBoardExec = (): Exec => oneIssue([]);

const otherProjectExec = (): Exec =>
  oneIssue([
    { id: "PVTI_other", project: { number: 7 }, fieldValueByName: { name: "In Progress" } },
  ]);

function pagedExec(calls: string[][]): Exec {
  const pages = [page([node(1)], "c1"), page([node(2)], "c2"), page([node(3)], null)];
  let n = 0;
  return async (cmd, args) => {
    calls.push([cmd, ...args]);
    return { code: 0, stdout: pages[n++] as string, stderr: "" };
  };
}

/** The GraphQL query text a read sends, for asserting on the shape of the request itself. */
async function pickQuery(
  c: typeof cfg,
  run: (g: GitHub) => Promise<unknown> = (g) => g.listIssues(),
): Promise<string> {
  const calls: string[][] = [];
  await run(new GitHub(c, fakeExec(calls), false));
  const call = calls.find((x) => x[2] === "graphql") as string[];
  return gqlVar(call, "query") ?? "";
}

describe("pure parsers", () => {
  it("parseChecks", () => {
    expect(parseChecks([])).toBe("none");
    expect(parseChecks([{ status: "COMPLETED", conclusion: "SUCCESS" }])).toBe("success");
    expect(
      parseChecks([
        { status: "COMPLETED", conclusion: "SUCCESS" },
        { status: "IN_PROGRESS", conclusion: null },
      ]),
    ).toBe("pending");
    // A red check while others still run is not red yet: the run cannot be rerun until it
    // completes, and a rerun, fix round or block on it spends the budget on nothing (#36).
    expect(
      parseChecks([
        { status: "COMPLETED", conclusion: "FAILURE" },
        { status: "IN_PROGRESS", conclusion: null },
      ]),
    ).toBe("pending");
    expect(
      parseChecks([
        { status: "COMPLETED", conclusion: "FAILURE" },
        { status: "COMPLETED", conclusion: "SUCCESS" },
      ]),
    ).toBe("failure");
    expect(parseChecks([{ status: "COMPLETED", conclusion: "SKIPPED" }])).toBe("success");
  });
  it("parseClosesIssue", () => {
    expect(parseClosesIssue("Closes #142\n\n## What")).toBe(142);
    expect(parseClosesIssue("closes: #7")).toBe(7);
    expect(parseClosesIssue("Fixes #9")).toBe(9);
    expect(parseClosesIssue("no ref")).toBeNull();
  });
  it("parseTouches reads the comma-separated Touches section", () => {
    expect(
      parseTouches("## Touches\n\napps/web, tools/foreman, CLAUDE.md\n\n## Depends on"),
    ).toEqual(["apps/web", "tools/foreman", "CLAUDE.md"]);
    expect(parseTouches("## Touches\n- `packages/db/migrations`\n- apps/api/src\n")).toEqual([
      "packages/db/migrations",
      "apps/api/src",
    ]);
    expect(parseTouches("## Touches\nNone\n\n## Spec")).toEqual([]);
    expect(parseTouches("no section")).toEqual([]);
  });
  it("touchesOverlap is true when either path contains the other", () => {
    expect(touchesOverlap(["tools/foreman"], ["tools/foreman/src/loop.ts"])).toBe(true);
    expect(touchesOverlap(["tools/foreman/src/loop.ts"], ["tools/foreman"])).toBe(true);
    expect(touchesOverlap(["tools/foreman"], ["tools/foreman-web"])).toBe(false);
    expect(touchesOverlap(["apps/web"], ["apps/api"])).toBe(false);
    expect(touchesOverlap([], ["apps/api"])).toBe(false);
  });
  it("parseDependsOn", () => {
    expect(parseDependsOn("## Depends on\n#12, #14\n\n## Spec\nx")).toEqual([12, 14]);
    expect(parseDependsOn("## Depends on\nNone\n\n## Spec")).toEqual([]);
    expect(parseDependsOn("no section")).toEqual([]);
  });
  it("phaseOf and sizeOf", () => {
    expect(phaseOf(["epic", "phase:3"])).toBe(3);
    expect(phaseOf(["size:M"])).toBeNull();
    expect(sizeOf(["size:M"])).toBe("M");
    expect(sizeOf([])).toBeNull();
  });
  it("effortOf reads an effort:<level> label and ignores anything that is not a Claude Code level", () => {
    expect(effortOf(["phase:1", "effort:high"])).toBe("high");
    expect(effortOf(["effort:max"])).toBe("max");
    expect(effortOf(["effort:ultra"])).toBeNull();
    expect(effortOf(["effort:--dangerously-skip-permissions"])).toBeNull();
    expect(effortOf(["effort:"])).toBeNull();
    expect(effortOf(["size:M"])).toBeNull();
  });
  it("modelOf reads a model:<name> label and ignores anything that is not a plain model name", () => {
    expect(modelOf(["phase:1", "model:sonnet"])).toBe("sonnet");
    expect(modelOf(["model:claude-haiku-4-5-20251001"])).toBe("claude-haiku-4-5-20251001");
    // It reaches `claude` as argv, so a label that is not a plain name is treated as absent.
    expect(modelOf(["model:--dangerously-skip-permissions"])).toBeNull();
    expect(modelOf(["model:"])).toBeNull();
    expect(modelOf(["size:M"])).toBeNull();
  });
});

describe("GitHub reads", () => {
  it("lists issues with the board status and item id from their own project items", async () => {
    const calls: string[][] = [];
    const gh = new GitHub(cfg, fakeExec(calls), false);
    const issues = await gh.listIssues();
    expect(issues.length).toBeGreaterThan(0);
    const withStatus = issues.find((i) => i.status !== null);
    expect(withStatus?.itemId).toMatch(/^PVTI_/);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.slice(0, 3)).toEqual(["gh", "api", "graphql"]);
  });
  it("never reads the whole project board", async () => {
    const calls: string[][] = [];
    const gh = new GitHub(cfg, fakeExec(calls), false);
    await gh.listIssues();
    await gh.getIssue(93);
    await gh.listIssues("all");
    expect(calls.some((c) => c[2] === "item-list")).toBe(false);
  });
  it("keeps the ledger window gh itself used, so no comment is lost", async () => {
    const q = await pickQuery(cfg);
    expect(q).toContain("comments(last: 100)");
    expect(q).toContain("labels(first: 100)");
    expect(q).toContain("assignees(first: 100)");
    expect(q).toContain("orderBy: { field: CREATED_AT, direction: DESC }");
  });
  it("asks for open issues only, unless asked for all", async () => {
    expect(await pickQuery(cfg, (g) => g.listIssues())).toContain("states: OPEN");
    expect(await pickQuery(cfg, (g) => g.listIssues("all"))).not.toContain("states:");
  });
  it("an issue with no item on this board reads as off the board", async () => {
    const gh = new GitHub(cfg, offBoardExec(), false);
    const [i] = await gh.listIssues();
    expect(i?.status).toBeNull();
    expect(i?.itemId).toBeNull();
  });
  it("ignores a project item belonging to a different project", async () => {
    const gh = new GitHub(cfg, otherProjectExec(), false);
    const [i] = await gh.listIssues();
    expect(i?.status).toBeNull();
    expect(i?.itemId).toBeNull();
  });
  it("pages until GitHub says there is no next page", async () => {
    const calls: string[][] = [];
    const gh = new GitHub(cfg, pagedExec(calls), false);
    expect((await gh.listIssues()).map((i) => i.number)).toEqual([1, 2, 3]);
    expect(calls).toHaveLength(3);
    expect(gqlVar(calls[0] as string[], "cursor")).toBeNull();
    expect(gqlVar(calls[1] as string[], "cursor")).toBe("c1");
    expect(gqlVar(calls[2] as string[], "cursor")).toBe("c2");
  });
  it("stops paging when hasNextPage is true but the cursor is empty", async () => {
    const exec: Exec = async () => ({
      code: 0,
      stdout: JSON.stringify({
        data: {
          repository: {
            issues: { pageInfo: { hasNextPage: true, endCursor: null }, nodes: [node(1)] },
          },
        },
      }),
      stderr: "",
    });
    expect(await new GitHub(cfg, exec, false).listIssues()).toHaveLength(1);
  });
  it("lists PRs with parsed checks and issue", async () => {
    const gh = new GitHub(cfg, fakeExec([]), false);
    const prs = await gh.listOpenPRs();
    for (const pr of prs) {
      expect(["success", "pending", "failure", "none"]).toContain(pr.checks);
      expect(pr.issue === null || Number.isInteger(pr.issue)).toBe(true);
    }
    // GitHub's own verdict, so a conflicting branch gets a rebase job instead of a merge.
    expect(prs[0]?.mergeable).toBe("CONFLICTING");
    // The head commit: a CI rerun is budgeted per sha.
    expect(prs[0]?.headSha).toMatch(/^[0-9a-f]{40}$/);
    // The base, so a PR aimed at another branch than the target is ignored.
    expect(prs[0]?.baseRefName).toBe("main");
  });
  it("asks for each PR's base, and reads a missing one as no base rather than crashing", async () => {
    const calls: string[][] = [];
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args]);
      return {
        code: 0,
        stdout: JSON.stringify([
          {
            number: 1,
            title: "t",
            body: "Closes #2",
            headRefName: "feat/2-x",
            isDraft: false,
            updatedAt: "2026-09-03T20:00:00Z",
            labels: [],
            statusCheckRollup: [],
          },
        ]),
        stderr: "",
      };
    };
    const prs = await new GitHub(cfg, exec, false).listOpenPRs();
    expect(calls[0]?.join(" ")).toMatch(/--json \S*\bbaseRefName\b/);
    expect(prs[0]?.baseRefName).toBe("");
  });
  it("prRefs reads one PR's base and head, and nothing else", async () => {
    const calls: string[][] = [];
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args]);
      return {
        code: 0,
        stdout: JSON.stringify({ baseRefName: "main", headRefName: "feat/2-x" }),
        stderr: "",
      };
    };
    expect(await new GitHub(cfg, exec, false).prRefs(7)).toEqual({
      baseRefName: "main",
      headRefName: "feat/2-x",
    });
    expect(calls).toEqual([
      ["gh", "pr", "view", "7", "--repo", cfg.repo, "--json", "baseRefName,headRefName"],
    ]);
  });
  it("resolves status option ids from field-list", async () => {
    const gh = new GitHub(cfg, fakeExec([]), false);
    const f = await gh.statusField();
    expect(f.fieldId).toMatch(/^PVTSSF_/);
    expect(Object.keys(f.options)).toEqual(
      expect.arrayContaining(["Backlog", "Ready", "In Progress", "In Review", "Done"]),
    );
  });
  it("getIssue reads one issue, not the whole repo, and carries its board status", async () => {
    const calls: string[][] = [];
    const gh = new GitHub(cfg, fakeExec(calls), false);
    const fromList = (await gh.listIssues()).find((x) => x.number === 93) as Issue;
    calls.length = 0;
    const i = await gh.getIssue(93);
    expect(i.number).toBe(93);
    expect(i.itemId).toBe(fromList.itemId);
    expect(i.status).toBe(fromList.status);
    expect(calls).toHaveLength(1);
    expect(gqlVar(calls[0] as string[], "query")).toContain("issue(number:");
  });
  it("getIssue says which issue is missing rather than returning a blank one", async () => {
    const exec: Exec = async () => ({
      code: 0,
      stdout: JSON.stringify({ data: { repository: { issue: null } } }),
      stderr: "",
    });
    await expect(new GitHub(cfg, exec, false).getIssue(4242)).rejects.toThrow("#4242");
  });
  it("every read is live, so a hand board edit is seen by the next one", async () => {
    const statuses = ["Backlog", "Ready"];
    let n = 0;
    const exec: Exec = async () => ({
      code: 0,
      stdout: page(
        [
          node(1, [
            { id: "PVTI_1", project: { number: 2 }, fieldValueByName: { name: statuses[n++] } },
          ]),
        ],
        null,
      ),
      stderr: "",
    });
    const gh = new GitHub(cfg, exec, false);
    expect((await gh.listIssues())[0]?.status).toBe("Backlog");
    expect((await gh.listIssues())[0]?.status).toBe("Ready");
  });
  it("listMergedPRs reads up to 1000 merged PRs", async () => {
    const calls: string[][] = [];
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args]);
      return {
        code: 0,
        stdout:
          '[{"number":40,"body":"Closes #2","headRefName":"feat/2-x","title":"t"},{"number":41,"body":"","headRefName":"feat/5-y"}]',
        stderr: "",
      };
    };
    const gh = new GitHub(cfg, exec, false);
    expect(await gh.listMergedPRs()).toEqual([
      { number: 40, body: "Closes #2", headRefName: "feat/2-x" },
      { number: 41, body: "", headRefName: "feat/5-y" },
    ]);
    expect(calls).toEqual([
      [
        "gh",
        "pr",
        "list",
        "--repo",
        cfg.repo,
        "--state",
        "merged",
        "--limit",
        "1000",
        "--json",
        "number,body,headRefName",
      ],
    ]);
  });
  it("reads sub-issues", async () => {
    const gh = new GitHub(cfg, fakeExec([]), false);
    expect(await gh.subIssues(124)).toEqual([
      { number: 125, title: "Add login" },
      { number: 126, title: "Add logout" },
    ]);
  });
});

describe("GitHub writes", () => {
  it("dry-run performs no gh write calls", async () => {
    const calls: string[][] = [];
    const gh = new GitHub(cfg, fakeExec(calls), true);
    await gh.comment("issue", 1, "hi");
    await gh.addLabels("pr", 2, ["reviewer:approved"]);
    await gh.mergePR(2);
    expect(calls).toEqual([]);
  });
  it("mergePR uses squash and deletes the branch", async () => {
    const calls: string[][] = [];
    await new GitHub(cfg, fakeExec(calls), false).mergePR(9);
    expect(calls[0]).toEqual([
      "gh",
      "pr",
      "merge",
      "9",
      "--repo",
      cfg.repo,
      "--squash",
      "--delete-branch",
    ]);
  });
  it("rerunFailedChecks posts to the newest failed run for the sha", async () => {
    const calls: string[][] = [];
    const gh = new GitHub(cfg, fakeExec(calls), false);
    const sha = "aaaa1111bbbb2222cccc3333dddd4444eeee5555";
    expect(await gh.rerunFailedChecks(sha)).toBe(77);
    expect(calls[0]).toEqual([
      "gh",
      "api",
      `repos/${cfg.repo}/actions/runs?head_sha=${sha}&status=failure&per_page=1`,
      "--jq",
      ".workflow_runs[0].id // empty",
    ]);
    expect(calls[1]).toEqual([
      "gh",
      "api",
      "--method",
      "POST",
      `repos/${cfg.repo}/actions/runs/77/rerun-failed-jobs`,
    ]);
  });
  it("rerunFailedChecks answers null when the commit has no failed run, and reruns nothing", async () => {
    const calls: string[][] = [];
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { code: 0, stdout: "", stderr: "" };
    };
    expect(await new GitHub(cfg, exec, false).rerunFailedChecks("deadbeef")).toBeNull();
    expect(calls).toHaveLength(2);
    expect(calls.some((c) => c.includes("POST"))).toBe(false);
  });
  it("rerunFailedChecks answers running when a run for the sha has not completed, and reruns nothing", async () => {
    const calls: string[][] = [];
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args]);
      const running = args[1]?.includes("status=failure") ? "" : "1";
      return { code: 0, stdout: running, stderr: "" };
    };
    expect(await new GitHub(cfg, exec, false).rerunFailedChecks("deadbeef")).toBe("running");
    expect(calls[1]).toEqual([
      "gh",
      "api",
      `repos/${cfg.repo}/actions/runs?head_sha=deadbeef&per_page=100`,
      "--jq",
      '[.workflow_runs[] | select(.status != "completed")] | length',
    ]);
    expect(calls.some((c) => c.includes("POST"))).toBe(false);
  });
  it("setStatus edits the project item with the option id", async () => {
    const calls: string[][] = [];
    const gh = new GitHub(cfg, fakeExec(calls), false);
    await gh.setStatus("PVTI_x", "In Review");
    const edit = calls.find((c) => c[2] === "item-edit");
    expect(edit).toContain("--single-select-option-id");
    expect(edit).toContain("PVTI_x");
  });
});

describe("GitHub bootstrap calls", () => {
  const exec = (r: Partial<ExecResult>, calls: string[][] = []): Exec => {
    return async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { code: 0, stdout: "", stderr: "", ...r };
    };
  };

  it("tokenScopes reads the scopes off gh auth status", async () => {
    const gh = new GitHub(cfg, exec({ stderr: "  - Token scopes: 'project', 'repo'\n" }), false);
    expect(await gh.tokenScopes()).toEqual(["project", "repo"]);
    expect(await new GitHub(cfg, exec({ stdout: "" }), false).tokenScopes()).toEqual([]);
  });

  it("listLabels asks the repo for names only", async () => {
    const calls: string[][] = [];
    const gh = new GitHub(cfg, exec({ stdout: "epic\nblocked\n\n" }, calls), false);
    expect(await gh.listLabels()).toEqual(["epic", "blocked"]);
    expect(calls[0]).toEqual([
      "gh",
      "label",
      "list",
      "--repo",
      cfg.repo,
      "--limit",
      "200",
      "--json",
      "name",
      "--jq",
      ".[].name",
    ]);
  });

  it("createLabel passes name, color and description", async () => {
    const calls: string[][] = [];
    const gh = new GitHub(cfg, exec({}, calls), false);
    await gh.createLabel({ name: "epic", color: "5319E7", description: "A phase's parent issue" });
    expect(calls[0]).toEqual([
      "gh",
      "label",
      "create",
      "epic",
      "--repo",
      cfg.repo,
      "--color",
      "5319E7",
      "--description",
      "A phase's parent issue",
    ]);
  });

  it("createProject answers the new project's number", async () => {
    const calls: string[][] = [];
    const gh = new GitHub(cfg, exec({ stdout: '{"number":12,"id":"PVT_x"}' }, calls), false);
    expect(await gh.createProject("acme", "widgets")).toBe(12);
    expect(calls[0]).toEqual([
      "gh",
      "project",
      "create",
      "--owner",
      "acme",
      "--title",
      "widgets",
      "--format",
      "json",
    ]);
  });

  it("linkProject links the board to the repository", async () => {
    const calls: string[][] = [];
    await new GitHub(cfg, exec({}, calls), false).linkProject(12, "acme");
    expect(calls[0]).toEqual([
      "gh",
      "project",
      "link",
      "12",
      "--owner",
      "acme",
      "--repo",
      cfg.repo,
    ]);
  });

  it("projectFields answers the project id and the Status field", async () => {
    const calls: string[][] = [];
    const gh = new GitHub(cfg, fakeExec(calls), false);
    const f = await gh.projectFields(2, "acme");
    expect(f.projectId).toBe("PVT_kwHOAIlXYM4BiXbz");
    expect(f.status?.options.map((o) => o.name)).toEqual([
      "Backlog",
      "Ready",
      "In Progress",
      "In Review",
      "Done",
    ]);
  });

  it("projectFields answers a null status when the board has no Status field", async () => {
    const gh = new GitHub(cfg, exec({ stdout: '{"id":"P","fields":[]}' }), false);
    expect((await gh.projectFields(2, "acme")).status).toBeNull();
  });

  it("setStatusOptions sends one mutation naming the field and every option", async () => {
    const calls: string[][] = [];
    await new GitHub(cfg, exec({}, calls), false).setStatusOptions("F1", ["A", "B"]);
    expect(calls[0]?.slice(0, 4)).toEqual(["gh", "api", "graphql", "-f"]);
    const query = calls[0]?.[4] as string;
    expect(query).toContain('fieldId: "F1"');
    expect(query).toContain('{name: "A", color: GRAY');
    expect(query).toContain('{name: "B", color: GRAY');
  });

  it("hasWriteAccess is true for admin or write, false for read, none or not found", async () => {
    const calls: string[][] = [];
    expect(
      await new GitHub(cfg, exec({ stdout: "admin\n" }, calls), false).hasWriteAccess("jane"),
    ).toBe(true);
    expect(calls[0]).toEqual([
      "gh",
      "api",
      `repos/${cfg.repo}/collaborators/jane/permission`,
      "--jq",
      ".permission",
    ]);
    const answer = async (r: Partial<ExecResult>) =>
      new GitHub(cfg, exec(r), false).hasWriteAccess("jane");
    expect(await answer({ stdout: "write\n" })).toBe(true);
    expect(await answer({ stdout: "read\n" })).toBe(false);
    expect(await answer({ stdout: "none\n" })).toBe(false);
    expect(
      await answer({
        code: 1,
        stdout: '{"message":"jane is not a user","status":"404"}',
        stderr: "gh: jane is not a user (HTTP 404)",
      }),
    ).toBe(false);
  });

  it("hasWriteAccess is unknown when the lookup fails for any other reason", async () => {
    const answer = async (r: Partial<ExecResult>) =>
      new GitHub(cfg, exec(r), false).hasWriteAccess("jane");
    expect(await answer({ code: 1, stderr: "gh: Server Error (HTTP 502)" })).toBe("unknown");
    expect(await answer({ code: 1, stderr: "gh: API rate limit exceeded (HTTP 403)" })).toBe(
      "unknown",
    );
    expect(await answer({ code: 1, stderr: "error connecting to api.github.com" })).toBe("unknown");
    expect(
      await answer({
        code: 1,
        stderr: "gh: You have exceeded a secondary rate limit. Please wait (HTTP 403)",
      }),
    ).toBe("unknown");
  });

  it("hasWriteAccess is false, with a warning, on a 403 that is not a rate limit", async () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const r = { code: 1, stderr: "gh: Resource not accessible by integration (HTTP 403)" };
      expect(await new GitHub(cfg, exec(r), false).hasWriteAccess("jane")).toBe(false);
      const logged = out.mock.calls.map((c) => String(c[0])).join("");
      expect(logged).toContain('"level":"warn"');
      expect(logged).toContain("token or configuration");
      expect(logged).toContain('"login":"jane"');
    } finally {
      out.mockRestore();
    }
  });

  it("hasWriteAccess asks nothing for a login that cannot name a user", async () => {
    const calls: string[][] = [];
    const gh = new GitHub(cfg, exec({ stdout: "admin\n" }, calls), false);
    expect(await gh.hasWriteAccess("")).toBe(false);
    expect(await gh.hasWriteAccess("../../orgs/acme")).toBe(false);
    expect(calls).toEqual([]);
  });

  it("fileOnDefaultBranch is the contents API's exit code", async () => {
    const calls: string[][] = [];
    const gh = new GitHub(cfg, exec({ stdout: "abc\n" }, calls), false);
    expect(await gh.fileOnDefaultBranch("docs/a.md")).toBe(true);
    expect(calls[0]).toEqual(["gh", "api", `repos/${cfg.repo}/contents/docs/a.md`, "--jq", ".sha"]);
    expect(await new GitHub(cfg, exec({ code: 1 }), false).fileOnDefaultBranch("docs/a.md")).toBe(
      false,
    );
  });
  it("fileOnDefaultBranch checks a named branch instead when given a ref", async () => {
    const calls: string[][] = [];
    const gh = new GitHub(cfg, exec({ stdout: "abc\n" }, calls), false);
    expect(await gh.fileOnDefaultBranch("docs/a.md", "v2")).toBe(true);
    expect(await gh.fileOnDefaultBranch("docs/a.md", "release/v2")).toBe(true);
    expect(calls.map((c) => c[2])).toEqual([
      `repos/${cfg.repo}/contents/docs/a.md?ref=v2`,
      `repos/${cfg.repo}/contents/docs/a.md?ref=release%2Fv2`,
    ]);
  });
});

describe("listClosedDecisions", () => {
  it("reads closed decision issues since a date and maps their comments", async () => {
    const calls: string[][] = [];
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args]);
      return {
        code: 0,
        stderr: "",
        stdout: JSON.stringify([
          {
            number: 40,
            author: { login: "acme" },
            body: "## Question\nX?\n\nBlocks: #5",
            stateReason: "COMPLETED",
            createdAt: "2026-09-02T09:00:00Z",
            closedAt: "2026-09-03T11:00:00Z",
            comments: [
              { author: { login: "jane" }, body: "Settled: B", createdAt: "2026-09-03T10:59:00Z" },
            ],
          },
          {
            number: 41,
            author: null,
            body: null,
            stateReason: "",
            createdAt: "2026-09-01T09:00:00Z",
            closedAt: "2026-09-02T11:00:00Z",
            comments: [{ author: null, body: "noted", createdAt: "2026-09-02T10:00:00Z" }],
          },
        ]),
      };
    };
    const out = await new GitHub(cfg, exec, false).listClosedDecisions("2026-08-27");
    expect(calls).toEqual([
      [
        "gh",
        "issue",
        "list",
        "--repo",
        "acme/widgets",
        "--label",
        "decision",
        "--state",
        "closed",
        "--search",
        "closed:>=2026-08-27",
        "--limit",
        "100",
        "--json",
        "number,author,body,stateReason,createdAt,closedAt,comments",
      ],
    ]);
    expect(out).toEqual([
      {
        number: 40,
        author: "acme",
        body: "## Question\nX?\n\nBlocks: #5",
        stateReason: "COMPLETED",
        createdAt: "2026-09-02T09:00:00Z",
        closedAt: "2026-09-03T11:00:00Z",
        comments: [{ author: "jane", body: "Settled: B", createdAt: "2026-09-03T10:59:00Z" }],
      },
      {
        number: 41,
        author: "",
        body: "",
        stateReason: null,
        createdAt: "2026-09-01T09:00:00Z",
        closedAt: "2026-09-02T11:00:00Z",
        comments: [{ author: "", body: "noted", createdAt: "2026-09-02T10:00:00Z" }],
      },
    ]);
  });

  it("reads every decision closed as not planned, with no date bound", async () => {
    const calls: string[][] = [];
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { code: 0, stderr: "", stdout: "[]" };
    };
    const gh = new GitHub(cfg, exec, false);
    expect(await gh.listClosedDecisions("2026-08-27", { notPlanned: true })).toEqual([]);
    expect(calls).toEqual([
      [
        "gh",
        "issue",
        "list",
        "--repo",
        "acme/widgets",
        "--label",
        "decision",
        "--state",
        "closed",
        "--search",
        'reason:"not planned" sort:created-desc',
        "--limit",
        "100",
        "--json",
        "number,author,body,stateReason,createdAt,closedAt,comments",
      ],
    ]);
  });
});
