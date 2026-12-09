# Prerequisites Hold Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A plan may list owner prerequisites; foreman files each as an issue, starts no builder for that epic while one is open, and closes one itself when its check command passes (issue #17; design `docs/superpowers/specs/2026-12-08-builder-blockers-design.md` §1, PR #30).

**Architecture:** A new pure module `src/prerequisites.ts` holds the grammar (the `prerequisite` label, the `Prerequisite for: #N` body line, the check-result comments) and the check runner. `applyPlan` files the issues, `buildCandidates` applies the hold, `describeWaiting` lists them, `runOnce` runs the checks once per tick. Check commands are read from the merged plan file on `origin/<target>`, never from an issue body, so only an owner-approved command is ever run.

**Tech Stack:** TypeScript (ESM, `.ts` import extensions), Zod, Vitest, Biome. `gh` through `GitHubApi` only.

**Deliberately not in this plan:** a one-click close for a prerequisite on the status page. The Waiting list names the issue; the owner closes it on GitHub, or its check closes it. The design's sentence about "the affordance decisions have" is narrowed to that in Task 8.

**Changed after review (2026-12-09):** Task 7 (check commands) was built, reviewed and then removed by owner decision, together with the `check` key of Task 2 and the check wording of Tasks 6 and 8. A check command was read from the plan file as it stands on the target branch, which an unattended pull request can change. The hold ships without checks; checks are to be designed separately with the command pinned to what the owner approved. Two review fixes were added: prerequisites are filed before any task is armed, and a filed prerequisite missing from the board is added on retry.

**Before starting:** work in `/Users/coreys/apptree/upgrade/wt-foreman-prereq` (branch `feat/prerequisites-hold`, cut from `origin/main`). Run `pnpm install` once. Every commit must leave `pnpm lint && pnpm typecheck && pnpm test` green.

---

## File structure

| File | Responsibility |
|---|---|
| `src/prerequisites.ts` (new) | Label name, body-line parse and format, which epics are held, check-result comment format and parse, the check runner |
| `src/prerequisites.test.ts` (new) | Tests for all of the above |
| `src/phase.ts` | `PlanIssuesSchema` accepts an optional `prerequisites` array |
| `src/bootstrap/labels.ts` | The `prerequisite` label exists after `foreman init` |
| `src/loop.ts` | `applyPlan` files prerequisite issues; `runOnce` runs the checks |
| `src/pick.ts` | `buildCandidates` skips tasks of a held epic |
| `src/waiting.ts` | Open prerequisites appear in Waiting |
| `roles/planner.md` | The planner is asked for the list |
| `README.md` | The plan-file and behaviour documentation |

---

### Task 1: The prerequisite grammar

**Files:**
- Create: `src/prerequisites.ts`
- Test: `src/prerequisites.test.ts`

- [ ] **Step 1: Write the failing test**

Create `src/prerequisites.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { comment, hoursAgo, issue } from "../test/helpers.ts";
import {
  checkFmt,
  heldEpics,
  lastCheckFailure,
  openPrerequisites,
  PREREQUISITE_LABEL,
  prerequisiteBody,
  prerequisiteFor,
} from "./prerequisites.ts";

const prereq = (number: number, epic: number, over: Parameters<typeof issue>[0] = {}) =>
  issue({
    number,
    title: `Prerequisite ${number}`,
    body: prerequisiteBody("Put the credentials file in the clone.", epic),
    labels: ["needs-owner", PREREQUISITE_LABEL],
    status: "Backlog",
    ...over,
  });

describe("prerequisite grammar", () => {
  it("writes and reads the Prerequisite for line", () => {
    const body = prerequisiteBody("Reserve the tunnel.\n", 12);
    expect(body).toBe("Reserve the tunnel.\n\nPrerequisite for: #12");
    expect(prerequisiteFor(body)).toBe(12);
  });
  it("reads no epic from a body without the line, or with it mid-sentence", () => {
    expect(prerequisiteFor("## Goal\nx\n\nParent epic: #12")).toBeNull();
    expect(prerequisiteFor("see Prerequisite for: #12 above")).toBeNull();
  });
});

describe("openPrerequisites and heldEpics", () => {
  const issues = [
    prereq(30, 12),
    prereq(31, 12, { state: "CLOSED" }),
    prereq(32, 13),
    // The label without the body line is not a prerequisite: the line is what ties it to an epic.
    issue({ number: 33, labels: [PREREQUISITE_LABEL] }),
    // The body line without the label is not one either: anyone can type a line into an issue.
    issue({ number: 34, body: prerequisiteBody("x", 14), labels: ["needs-owner"] }),
  ];
  it("lists open issues that carry both the label and the line", () => {
    expect(openPrerequisites(issues).map((i) => i.number)).toEqual([30, 32]);
    expect(openPrerequisites(issues, 12).map((i) => i.number)).toEqual([30]);
  });
  it("holds exactly the epics that have one open", () => {
    expect([...heldEpics(issues)].sort()).toEqual([12, 13]);
  });
});

describe("check comments", () => {
  it("formats a pass with the command and the time", () => {
    expect(checkFmt.passed("mac-a", "test -s a.yaml", "2026-12-08T10:00:00Z")).toBe(
      "prerequisite check passed on mac-a at 2026-12-08T10:00:00Z: `test -s a.yaml`",
    );
  });
  it("formats a failure with the exit code and the last output", () => {
    expect(checkFmt.failed("mac-a", 1, "no such file")).toBe(
      "prerequisite check failed on mac-a: exit 1\n\nno such file",
    );
    expect(checkFmt.failed("mac-a", 2, "")).toBe("prerequisite check failed on mac-a: exit 2");
  });
  it("reads the newest failure's first line, and nothing after a pass", () => {
    const failed = comment(checkFmt.failed("mac-a", 1, "old"), hoursAgo(3));
    const failedAgain = comment(checkFmt.failed("mac-a", 2, "new"), hoursAgo(1));
    expect(lastCheckFailure([failed, failedAgain])).toBe(
      "prerequisite check failed on mac-a: exit 2",
    );
    expect(lastCheckFailure([comment("unrelated")])).toBeNull();
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm test -- src/prerequisites.test.ts`
Expected: FAIL, cannot resolve `./prerequisites.ts`.

- [ ] **Step 3: Write the implementation**

Create `src/prerequisites.ts`:

```ts
import type { Comment, Issue } from "./types.ts";

/**
 * An owner prerequisite: something a phase needs before any of its tasks can succeed and that
 * only the owner can supply (a credentials file, a reserved address, a test account). A plan
 * lists them; `apply_plan` files each as an issue carrying this label and a
 * `Prerequisite for: #<epic>` line; no task of that epic is built while one is open.
 */
export const PREREQUISITE_LABEL = "prerequisite";

/** How long one prerequisite check may run before it counts as failed. */
export const CHECK_TIMEOUT_MS = 30_000;

/** The epic a prerequisite issue holds; null when the body has no line of its own saying so. */
export function prerequisiteFor(body: string): number | null {
  const m = /^Prerequisite for:\s*#(\d+)\s*$/m.exec(body);
  return m ? Number(m[1]) : null;
}

/** The plan's body with the line that ties the issue to its epic, last. */
export function prerequisiteBody(body: string, epic: number): string {
  return `${body.trimEnd()}\n\nPrerequisite for: #${epic}`;
}

function isPrerequisite(i: Issue): boolean {
  // Both, on purpose: the label alone names no epic, and the line alone is something anyone
  // can type into any issue.
  return i.labels.includes(PREREQUISITE_LABEL) && prerequisiteFor(i.body) !== null;
}

/** Open prerequisite issues, for one epic when `epic` is given. */
export function openPrerequisites(issues: Issue[], epic?: number): Issue[] {
  return issues.filter(
    (i) =>
      i.state === "OPEN" &&
      isPrerequisite(i) &&
      (epic === undefined || prerequisiteFor(i.body) === epic),
  );
}

/** Epics with at least one open prerequisite: none of their tasks is a build candidate. */
export function heldEpics(issues: Issue[]): Set<number> {
  return new Set(openPrerequisites(issues).map((i) => prerequisiteFor(i.body) as number));
}

const FAILED_PREFIX = "prerequisite check failed on ";

/** The comments a check leaves on its issue. The first line of a failure is its identity. */
export const checkFmt = {
  passed: (host: string, command: string, at: string) =>
    `prerequisite check passed on ${host} at ${at}: \`${command}\``,
  failed: (host: string, code: number, tail: string) =>
    `${FAILED_PREFIX}${host}: exit ${code}${tail ? `\n\n${tail}` : ""}`,
};

/** First line of the newest check failure on an issue; null when no check has failed on it. */
export function lastCheckFailure(comments: Comment[]): string | null {
  const c = [...comments]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .find((x) => x.body.trim().startsWith(FAILED_PREFIX));
  return c ? (c.body.trim().split("\n")[0] ?? null) : null;
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm test -- src/prerequisites.test.ts`
Expected: PASS, 7 tests.

- [ ] **Step 5: Commit**

```bash
git add src/prerequisites.ts src/prerequisites.test.ts
git commit -m "feat(prerequisites): the label, the body line and the check comments (#17)"
```

---

### Task 2: The plan file accepts prerequisites

**Files:**
- Modify: `src/phase.ts:5-15`
- Test: `src/phase.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `src/phase.test.ts`, inside the file's top-level scope (add `PlanIssuesSchema` to the existing import from `./phase.ts` if it is not already imported):

```ts
describe("PlanIssuesSchema prerequisites", () => {
  const task = { title: "t", body: "b", labels: ["phase:1"] };
  it("accepts a plan without the array, as every existing plan is", () => {
    const p = PlanIssuesSchema.parse({ epic: 1, tasks: [task] });
    expect(p.prerequisites).toBeUndefined();
  });
  it("accepts prerequisites with and without a check", () => {
    const p = PlanIssuesSchema.parse({
      epic: 1,
      tasks: [task],
      prerequisites: [
        { title: "Credentials file", body: "Put it in the clone.", check: "test -s a.yaml" },
        { title: "Limited-rights test user", body: "Ask the administrators." },
      ],
    });
    expect(p.prerequisites?.map((x) => x.check)).toEqual(["test -s a.yaml", undefined]);
  });
  it("refuses an empty title, body or check", () => {
    for (const bad of [
      { title: "", body: "b" },
      { title: "t", body: "" },
      { title: "t", body: "b", check: "" },
    ])
      expect(() =>
        PlanIssuesSchema.parse({ epic: 1, tasks: [task], prerequisites: [bad] }),
      ).toThrow();
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm test -- src/phase.test.ts`
Expected: FAIL, the second test: `p.prerequisites` is `undefined` (Zod strips the unknown key).

- [ ] **Step 3: Write the implementation**

In `src/phase.ts`, replace the `PlanIssuesSchema` definition with:

```ts
export const PlanIssuesSchema = z.object({
  epic: z.number().int(),
  tasks: z.array(
    z.object({
      number: z.number().int().optional(), // present → edit existing issue; absent → create
      title: z.string().min(1),
      body: z.string().min(1), // AGENTS.md template
      labels: z.array(z.string()),
    }),
  ),
  /**
   * What only the owner can supply before any task can succeed. Each becomes a `needs-owner`
   * issue that holds the epic's tasks until it is closed. `check`, when given, is a shell
   * command run in the clone each tick; exit 0 closes the issue. Optional so that every plan
   * written before this existed still parses to the same value.
   */
  prerequisites: z
    .array(
      z.object({
        title: z.string().min(1),
        body: z.string().min(1),
        check: z.string().min(1).optional(),
      }),
    )
    .optional(),
});
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm test -- src/phase.test.ts && pnpm typecheck`
Expected: PASS; typecheck clean (the key is optional, so no existing `PlanIssues` literal breaks).

- [ ] **Step 5: Commit**

```bash
git add src/phase.ts src/phase.test.ts
git commit -m "feat(plan): .issues.json may list owner prerequisites (#17)"
```

---

### Task 3: The label exists after init

**Files:**
- Modify: `src/bootstrap/labels.ts` (the `LABELS` array)
- Test: `src/bootstrap/bootstrap.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `src/bootstrap/bootstrap.test.ts`, at top level (`LABELS` is already imported there):

```ts
it("init creates the prerequisite label", () => {
  expect(LABELS.map((l) => l.name)).toContain("prerequisite");
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm test -- src/bootstrap/bootstrap.test.ts`
Expected: FAIL, the array does not contain `"prerequisite"`.

- [ ] **Step 3: Write the implementation**

In `src/bootstrap/labels.ts`, add this entry to `LABELS` directly after the `decision` entry:

```ts
  {
    name: "prerequisite",
    color: "FBCA04",
    description: "Something the owner must supply before a phase's tasks can start",
  },
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm test -- src/bootstrap/bootstrap.test.ts`
Expected: PASS. The existing count assertions are written in terms of `LABELS.length`, so they follow the new entry.

- [ ] **Step 5: Commit**

```bash
git add src/bootstrap/labels.ts src/bootstrap/bootstrap.test.ts
git commit -m "feat(init): the prerequisite label (#17)"
```

---

### Task 4: `apply_plan` files the prerequisite issues

**Files:**
- Modify: `src/loop.ts` (imports; `applyPlan`, the `ensurePlanLabels` call and the block just before `// The plan is applied, so the epic is no longer waiting on the owner`)
- Test: `src/loop.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to `src/loop.test.ts`, directly after the test `"apply_plan creates and updates tasks then labels them agent-ready"`. `fakeGh`'s `createIssue` returns 999 and records nothing, so these tests give it a recording one:

```ts
  const planWithPrerequisites = JSON.stringify({
    epic: 200,
    tasks: [{ title: "t1", body: "b1\n\nParent epic: #200", labels: ["phase:2", "size:S"] }],
    prerequisites: [
      { title: "Credentials file", body: "Put it in the clone.", check: "test -s a.yaml" },
      { title: "Limited-rights test user", body: "Ask the administrators." },
    ],
  });
  const epic200 = () =>
    issue({
      number: 200,
      labels: ["epic", "phase:2", "plan-approved"],
      body: "## Spec\ndocs/superpowers/specs/2026-09-03-phase-02-x-design.md",
    });
  const planCtx = (gh: GitHubApi, file: string) =>
    ctx({
      gh,
      planFiles: async () => ["docs/superpowers/plans/2026-09-10-phase-02-plan.issues.json"],
      readPlanFile: async (p) => (p.endsWith("plan.issues.json") ? file : null),
    });

  it("apply_plan files each prerequisite as a needs-owner issue at Backlog", async () => {
    const { gh, calls } = fakeGh([epic200()]);
    const created: Array<{ title: string; body: string; labels: string[] }> = [];
    let next = 900;
    gh.createIssue = async (input) => {
      created.push(input);
      return next++;
    };
    gh.addToProject = async (n) => `PVTI_${n}`;
    await execute({ type: "apply_plan", epic: 200 }, planCtx(gh, planWithPrerequisites));
    expect(created.slice(1)).toEqual([
      {
        title: "Credentials file",
        body: "Put it in the clone.\n\nPrerequisite for: #200",
        labels: ["needs-owner", "prerequisite"],
      },
      {
        title: "Limited-rights test user",
        body: "Ask the administrators.\n\nPrerequisite for: #200",
        labels: ["needs-owner", "prerequisite"],
      },
    ]);
    expect(calls).toContain("setStatus PVTI_901 Backlog");
    expect(calls).toContain("setStatus PVTI_902 Backlog");
    // A prerequisite is not a task of the phase: the phase must be able to close without it
    // being walked as one.
    expect(calls).not.toContain("addSubIssue 200 901");
    expect(calls.some((c) => c.startsWith("createLabel") && c.includes("prerequisite"))).toBe(
      true,
    );
  });

  it("apply_plan does not file a prerequisite a retry already filed, open or closed", async () => {
    const already = issue({
      number: 850,
      title: "Credentials file",
      body: "Put it in the clone.\n\nPrerequisite for: #200",
      labels: ["needs-owner", "prerequisite"],
      state: "CLOSED",
      status: "Done",
    });
    const { gh } = fakeGh([epic200(), already]);
    const created: string[] = [];
    gh.createIssue = async (input) => {
      created.push(input.title);
      return 999;
    };
    await execute({ type: "apply_plan", epic: 200 }, planCtx(gh, planWithPrerequisites));
    expect(created).toEqual(["t1", "Limited-rights test user"]);
  });
```

If `GitHubApi` is not yet imported in `src/loop.test.ts`, add `type GitHubApi` to its existing import from `./github.ts`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm test -- src/loop.test.ts -t "prerequisite"`
Expected: FAIL, `created.slice(1)` is `[]` (only the task was created).

- [ ] **Step 3: Write the implementation**

In `src/loop.ts`:

1. Add to the imports (keep the file's alphabetical order of import sources):

```ts
import { PREREQUISITE_LABEL, prerequisiteBody, prerequisiteFor } from "./prerequisites.ts";
```

2. In `applyPlan`, replace the `ensurePlanLabels` call:

```ts
  await ensurePlanLabels(
    gh,
    planFile.tasks.flatMap((t) => t.labels),
  );
```

with:

```ts
  const prerequisites = planFile.prerequisites ?? [];
  await ensurePlanLabels(gh, [
    ...planFile.tasks.flatMap((t) => t.labels),
    ...(prerequisites.length > 0 ? ["needs-owner", PREREQUISITE_LABEL] : []),
  ]);
```

3. In `applyPlan`, directly before the comment `// The plan is applied, so the epic is no longer waiting on the owner: clear the gate that`, insert:

```ts
  // Owner prerequisites are filed after the tasks, so a plan whose tasks failed to apply never
  // leaves the owner chasing prerequisites for tasks that do not exist. Matched by title and
  // the body line among the issues this tick read. A tick that read only open issues can
  // re-file one the owner closed between a failed apply and its retry; that window is the
  // few minutes of one retry, and the cost is a duplicate issue the owner closes.
  for (const p of prerequisites) {
    const filed = issues.some(
      (i) => i.title === p.title && prerequisiteFor(i.body) === epicNumber,
    );
    if (filed) continue;
    const number = await gh.createIssue({
      title: p.title,
      body: prerequisiteBody(p.body, epicNumber),
      labels: ["needs-owner", PREREQUISITE_LABEL],
    });
    await gh.setStatus(await gh.addToProject(number), "Backlog");
  }
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm test -- src/loop.test.ts`
Expected: PASS, including every existing `apply_plan` test.

- [ ] **Step 5: Commit**

```bash
git add src/loop.ts src/loop.test.ts
git commit -m "feat(plan): apply_plan files owner prerequisites as issues (#17)"
```

---

### Task 5: No builder while a prerequisite is open

**Files:**
- Modify: `src/pick.ts` (`buildCandidates`)
- Test: `src/pick.test.ts`

- [ ] **Step 1: Write the failing test**

Add inside `describe("buildCandidates", …)` in `src/pick.test.ts`:

```ts
  it("holds every task of an epic that has an open prerequisite", () => {
    const prerequisite = (over: Parameters<typeof issue>[0]) =>
      issue({
        title: "Credentials file",
        body: "Put it in the clone.\n\nPrerequisite for: #1",
        labels: ["needs-owner", "prerequisite"],
        status: "Backlog",
        ...over,
      });
    const other = "## Depends on\nNone\n\n## Spec\ndocs/x.md\n\nParent epic: #2";
    const tasks = [issue({ number: 40 }), issue({ number: 41, body: other })];
    const open = snapshot({ issues: [...tasks, prerequisite({ number: 42 })] });
    expect(buildCandidates(open).map((c) => c.issue)).toEqual([41]);
    const closed = snapshot({ issues: [...tasks, prerequisite({ number: 42, state: "CLOSED" })] });
    expect(
      buildCandidates(closed)
        .map((c) => c.issue)
        .sort((a, b) => a - b),
    ).toEqual([40, 41]);
  });
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm test -- src/pick.test.ts -t "open prerequisite"`
Expected: FAIL, the first expectation receives `[40, 41]`.

- [ ] **Step 3: Write the implementation**

In `src/pick.ts`:

1. Add the import:

```ts
import { heldEpics } from "./prerequisites.ts";
```

2. In `buildCandidates`, add after `const busy = inFlightTouches(s);`:

```ts
  // An epic with an open owner prerequisite builds nothing: a builder started now would find
  // out mid-task what the plan already knew was missing.
  const awaitingOwner = heldEpics(s.issues);
```

3. In the same function, add this filter directly after `.filter((i) => parentEpicOf(i.body) !== null)`:

```ts
    .filter((i) => !awaitingOwner.has(parentEpicOf(i.body) as number))
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm test -- src/pick.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/pick.ts src/pick.test.ts
git commit -m "feat(pick): an open owner prerequisite holds its epic's tasks (#17)"
```

---

### Task 6: Waiting lists open prerequisites

**Files:**
- Modify: `src/waiting.ts` (`describeWaiting`)
- Test: `src/waiting.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `src/waiting.test.ts`, at top level. Use the file's existing imports of `describeWaiting`, `snapshot`, `issue` and `comment` from `../test/helpers.ts`, adding any that are missing; `INPUT` below is local to this test:

```ts
describe("prerequisites in Waiting", () => {
  const INPUT = { host: "mac-a", preflight: null, stopPresent: false, todayCount: 0, cap: 10 };
  const prerequisite = (over: Parameters<typeof issue>[0] = {}) =>
    issue({
      number: 42,
      title: "Credentials file",
      body: "Put it in the clone.\n\nPrerequisite for: #1",
      labels: ["needs-owner", "prerequisite"],
      status: "Backlog",
      ...over,
    });
  it("lists an open prerequisite as waiting on a person, naming its epic", () => {
    const items = describeWaiting(snapshot({ issues: [prerequisite()] }), INPUT);
    expect(items).toContainEqual({
      kind: "human",
      subject: "#42",
      detail: "prerequisite for epic #1: Credentials file",
      since: expect.any(String),
    });
  });
  it("adds the last check failure, and lists nothing for a closed one", () => {
    const failed = prerequisite({
      comments: [comment("prerequisite check failed on mac-a: exit 1\n\nno such file")],
    });
    const items = describeWaiting(snapshot({ issues: [failed] }), INPUT);
    expect(items.map((i) => i.detail)).toContain(
      "prerequisite for epic #1: Credentials file (prerequisite check failed on mac-a: exit 1)",
    );
    const none = describeWaiting(
      snapshot({ issues: [prerequisite({ state: "CLOSED" })] }),
      INPUT,
    );
    expect(none.filter((i) => i.subject === "#42")).toEqual([]);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm test -- src/waiting.test.ts -t "prerequisites in Waiting"`
Expected: FAIL, no item with subject `#42`.

- [ ] **Step 3: Write the implementation**

In `src/waiting.ts`:

1. Add the import:

```ts
import { lastCheckFailure, openPrerequisites, prerequisiteFor } from "./prerequisites.ts";
```

2. In `describeWaiting`, directly after the first loop (the one that pushes `kind: "paused"` items for epics labelled `foreman:pause`), insert:

```ts
  for (const p of openPrerequisites(s.issues)) {
    const failure = lastCheckFailure(p.comments);
    out.push({
      kind: "human",
      subject: `#${p.number}`,
      detail: `prerequisite for epic #${prerequisiteFor(p.body)}: ${p.title}${
        failure ? ` (${failure})` : ""
      }`,
      since: p.updatedAt,
    });
  }
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm test -- src/waiting.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/waiting.ts src/waiting.test.ts
git commit -m "feat(waiting): open owner prerequisites are listed, with their last check failure (#17)"
```

---

### Task 7: Checks close a prerequisite without the owner

**Files:**
- Modify: `src/prerequisites.ts` (the runner), `src/loop.ts` (`runOnce` and one helper)
- Test: `src/prerequisites.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to `src/prerequisites.test.ts` (extend the import from `./prerequisites.ts` with `CHECK_TIMEOUT_MS` and `runPrerequisiteChecks`):

```ts
describe("runPrerequisiteChecks", () => {
  const deps = (code: number, over: Partial<Parameters<typeof runPrerequisiteChecks>[1]> = {}) => {
    const calls: string[] = [];
    const ran: Array<{ cmd: string; args: string[]; cwd?: string; timeoutMs?: number }> = [];
    return {
      calls,
      ran,
      d: {
        gh: {
          comment: async (kind: "issue" | "pr", n: number, body: string) => {
            calls.push(`comment ${kind} ${n} ${body}`);
          },
          closeIssue: async (n: number) => {
            calls.push(`closeIssue ${n}`);
          },
        },
        exec: async (cmd: string, args: string[], o?: { cwd?: string; timeoutMs?: number }) => {
          ran.push({ cmd, args, cwd: o?.cwd, timeoutMs: o?.timeoutMs });
          return { code, stdout: "", stderr: code === 0 ? "" : "line 1\nno such file\n" };
        },
        repoDir: "/clone",
        host: "mac-a",
        now: () => "2026-12-08T10:00:00Z",
        dryRun: false,
        planFor: async () => [
          { title: "Prerequisite 30", check: "test -s a.yaml" },
          { title: "Prerequisite 31" },
        ],
        ...over,
      },
    };
  };

  it("runs the plan's command in the clone and closes the issue on exit 0", async () => {
    const { d, calls, ran } = deps(0);
    const closed = await runPrerequisiteChecks([prereq(30, 12), prereq(31, 12)], d);
    expect(ran).toEqual([
      { cmd: "sh", args: ["-c", "test -s a.yaml"], cwd: "/clone", timeoutMs: CHECK_TIMEOUT_MS },
    ]);
    expect(calls).toEqual([
      "comment issue 30 prerequisite check passed on mac-a at 2026-12-08T10:00:00Z: `test -s a.yaml`",
      "closeIssue 30",
    ]);
    expect(closed).toEqual([30]);
  });

  it("leaves a failing one open and says why once, not every tick", async () => {
    const { d, calls } = deps(1);
    expect(await runPrerequisiteChecks([prereq(30, 12)], d)).toEqual([]);
    expect(calls).toEqual([
      "comment issue 30 prerequisite check failed on mac-a: exit 1\n\nline 1\nno such file",
    ]);
    const again = deps(1);
    const already = prereq(30, 12, {
      comments: [comment("prerequisite check failed on mac-a: exit 1\n\nline 1\nno such file")],
    });
    await runPrerequisiteChecks([already], again.d);
    expect(again.calls).toEqual([]);
  });

  it("never runs a command taken from the issue: only the plan's, matched by title", async () => {
    const { d, ran } = deps(0, { planFor: async () => [] });
    const forged = prereq(30, 12, {
      body: "```\nrm -rf /\n```\n\nPrerequisite for: #12",
    });
    expect(await runPrerequisiteChecks([forged], d)).toEqual([]);
    expect(ran).toEqual([]);
  });

  it("runs nothing on a dry run, and reads no plan when nothing is open", async () => {
    const dry = deps(0, { dryRun: true });
    await runPrerequisiteChecks([prereq(30, 12)], dry.d);
    expect(dry.ran).toEqual([]);
    let read = 0;
    const idle = deps(0, {
      planFor: async () => {
        read++;
        return [];
      },
    });
    await runPrerequisiteChecks([prereq(30, 12, { state: "CLOSED" })], idle.d);
    expect(read).toBe(0);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm test -- src/prerequisites.test.ts`
Expected: FAIL, `runPrerequisiteChecks` is not exported.

- [ ] **Step 3: Write the runner**

Append to `src/prerequisites.ts` (and add the two imports at the top of the file):

```ts
import type { Exec } from "./exec.ts";
import type { GitHubApi } from "./github.ts";
```

```ts
/** One prerequisite as the merged plan file states it. */
export interface PlannedPrerequisite {
  title: string;
  check?: string;
}

export interface CheckDeps {
  gh: Pick<GitHubApi, "comment" | "closeIssue">;
  exec: Exec;
  /** The clone: where a check runs. */
  repoDir: string;
  host: string;
  now: () => string;
  dryRun: boolean;
  /**
   * The prerequisites of an epic's plan as merged on the target branch. The only source of a
   * command: an issue body is editable by anyone with write access, the plan was approved.
   */
  planFor: (epic: number) => Promise<PlannedPrerequisite[]>;
}

const TAIL_LINES = 5;

/**
 * Runs the check of every open prerequisite that has one. Exit 0 closes the issue with a comment
 * naming the command; anything else leaves it open and says why once per distinct failure.
 * Returns the issues closed.
 */
export async function runPrerequisiteChecks(issues: Issue[], d: CheckDeps): Promise<number[]> {
  const closed: number[] = [];
  if (d.dryRun) return closed;
  for (const epic of heldEpics(issues)) {
    const planned = await d.planFor(epic);
    for (const issue of openPrerequisites(issues, epic)) {
      const check = planned.find((p) => p.title === issue.title)?.check;
      if (!check) continue;
      const r = await d.exec("sh", ["-c", check], { cwd: d.repoDir, timeoutMs: CHECK_TIMEOUT_MS });
      if (r.code === 0) {
        await d.gh.comment("issue", issue.number, checkFmt.passed(d.host, check, d.now()));
        await d.gh.closeIssue(issue.number);
        closed.push(issue.number);
        continue;
      }
      const tail = `${r.stdout}\n${r.stderr}`.trim().split("\n").slice(-TAIL_LINES).join("\n");
      const failure = checkFmt.failed(d.host, r.code, tail);
      if (lastCheckFailure(issue.comments) !== failure.split("\n")[0])
        await d.gh.comment("issue", issue.number, failure);
    }
  }
  return closed;
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm test -- src/prerequisites.test.ts && pnpm typecheck`
Expected: PASS.

- [ ] **Step 5: Wire it into the tick**

In `src/loop.ts`:

1. Extend the import added in Task 4:

```ts
import {
  PREREQUISITE_LABEL,
  type PlannedPrerequisite,
  prerequisiteBody,
  prerequisiteFor,
  runPrerequisiteChecks,
} from "./prerequisites.ts";
```

2. Add this helper directly above `applyPlan`:

```ts
/** The prerequisites of an epic's merged plan; empty when the plan is not on the target branch. */
async function plannedPrerequisites(
  ctx: Ctx,
  s: Snapshot,
  epicNumber: number,
): Promise<PlannedPrerequisite[]> {
  const epic = s.epics.find((e) => e.number === epicNumber);
  if (!epic) return [];
  const nn = planPhaseNumber(epic.labels, epic.specPath ?? "");
  const file = (await ctx.planFiles())
    .filter((f) => nn && f.includes(`phase-${nn}-plan.issues.json`))
    .sort()
    .at(-1);
  const text = file ? await ctx.readPlanFile(file) : null;
  return text ? (PlanIssuesSchema.parse(JSON.parse(text)).prerequisites ?? []) : [];
}
```

3. In `runOnce`, directly after the `try { resumed = await resumeSettledDecisions(ctx.gh, snapshot); } catch … }` block, insert:

```ts
  // A prerequisite whose check passes is closed without the owner. The snapshot still shows it
  // open, so its epic's tasks are picked on the next tick, which is why a close counts as work.
  let supplied: number[] = [];
  try {
    supplied = await runPrerequisiteChecks(snapshot.issues, {
      gh: ctx.gh,
      exec: ctx.exec,
      repoDir: ctx.cfg.repoDir,
      host: ctx.cfg.host,
      now: ctx.now,
      dryRun: ctx.dryRun,
      planFor: (epic) => plannedPrerequisites(ctx, snapshot, epic),
    });
  } catch (e) {
    log("warn", "prerequisite checks failed", {
      error: e instanceof Error ? e.message : String(e),
    });
  }
```

4. In `runOnce`, replace:

```ts
  let didWork = !ctx.dryRun && resumed.length > 0;
```

with:

```ts
  let didWork = !ctx.dryRun && (resumed.length > 0 || supplied.length > 0);
```

- [ ] **Step 6: Run everything**

Run: `pnpm lint && pnpm typecheck && pnpm test`
Expected: all green. The `ctx()` helper in `src/loop.test.ts` gives `exec` returning code 0 and `planFiles` returning `[]`, so every existing `runOnce` test sees no planned prerequisite and runs no command.

- [ ] **Step 7: Commit**

```bash
git add src/prerequisites.ts src/prerequisites.test.ts src/loop.ts
git commit -m "feat(prerequisites): a passing check closes its prerequisite; the tick runs them (#17)"
```

---

### Task 8: The planner is asked for the list; the docs say what happens

**Files:**
- Modify: `roles/planner.md` (step 4), `README.md`, `docs/superpowers/specs/2026-12-08-builder-blockers-design.md` is NOT on this branch, so the narrowed sentence is recorded in the PR description instead (Task 9)
- Test: `src/roles.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `src/roles.test.ts`, at top level (the file already reads role files from `roles/`; reuse its helper for reading `planner.md` if one exists, otherwise use this):

```ts
import { readFileSync } from "node:fs";
import { join } from "node:path";

it("the planner prompt asks for owner prerequisites and shows the key", () => {
  const planner = readFileSync(join(import.meta.dirname, "..", "roles", "planner.md"), "utf8");
  expect(planner).toContain('"prerequisites"');
  expect(planner).toContain("Prerequisite");
  expect(planner).toMatch(/never predict|only the owner can supply/);
});
```

If `readFileSync` or `join` is already imported in that file, do not import it twice.

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm test -- src/roles.test.ts -t "owner prerequisites"`
Expected: FAIL, the prompt has no `"prerequisites"`.

- [ ] **Step 3: Edit the planner prompt**

In `roles/planner.md`, step 4, replace the schema block's closing lines:

```
                  "labels": ["phase:N", "area:…", "size:S|M|L"] } ] }
   ```
```

with:

```
                  "labels": ["phase:N", "area:…", "size:S|M|L"] } ],
     "prerequisites": [ { "title": "<what is needed>", "body": "<where it goes and how to tell it is there>",
                          "check": "<optional shell command, run in the clone, that exits 0 once it is there>" } ] }
   ```
```

and add this paragraph directly after the existing paragraph that begins `One entry per plan task, in dependency order.`:

```
   `prerequisites` lists what only the owner can supply before any task of this phase can succeed: a credentials file, an env or secret key on a test app, an account or test user, an external service, a minimum tool version, a tunnel or port, owner-only infrastructure, test data that must exist. Omit the key when there is none. The foreman files each as an issue for the owner and starts no builder for this phase until every one is closed, so list a thing here rather than letting a builder find it missing mid-task. Give a `check` only when a single read-only command proves it (`test -s <file>`, `<tool> --version`); it runs unattended in the clone on every tick, so it must not write, wait or prompt.
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm test -- src/roles.test.ts`
Expected: PASS.

- [ ] **Step 5: Document it**

In `README.md`, find the paragraph that contains `Applying a plan reads \`<plans.dir>/<date>-phase-NN-plan.issues.json\`` (near line 302) and add this section directly after the numbered list that paragraph belongs to:

```markdown
### Owner prerequisites

A plan's `.issues.json` may carry a `prerequisites` array beside `tasks`:

```json
"prerequisites": [
  { "title": "Test-user credentials file in the clone",
    "body": "agent-tests/credentials.yaml with the four test logins.",
    "check": "test -s agent-tests/credentials.yaml" }
]
```

When the plan is applied, each entry becomes an issue labelled `needs-owner` and `prerequisite`, at Backlog, whose body ends `Prerequisite for: #<epic>`. While any of them is open, no task of that epic is built; the status page lists each under Waiting. Close the issue when the thing is in place. An entry with a `check` closes itself: every tick the foreman runs the command in the clone (30 seconds at most) and closes the issue on exit 0, with a comment naming the command. A failing check leaves the issue open and comments once per distinct failure.

The command always comes from the plan file on the target branch, which you approved with the plan PR. Nothing typed into an issue is ever run.
```

- [ ] **Step 6: Run everything and commit**

Run: `pnpm lint && pnpm typecheck && pnpm test`
Expected: all green.

```bash
git add roles/planner.md src/roles.test.ts README.md
git commit -m "docs(prerequisites): the planner lists them; README says what the foreman does (#17)"
```

---

### Task 9: Open the pull request

**Files:** none

- [ ] **Step 1: Confirm the rule about product names still holds**

Run: `grep -rniE "pnpm|supabase|docker|playwright" src roles settings`
Expected: only lines in `src/repo-config.ts`.

- [ ] **Step 2: Push and open the PR**

```bash
git push -u origin feat/prerequisites-hold
gh pr create --repo apptreesoftware/foreman --base main --title "feat: owner prerequisites hold the phase (#17)" --body "$(cat <<'EOF'
Implements §1 of the builder-blockers design (#30). Closes #17.

## What changes
- `.issues.json` may carry `prerequisites: [{title, body, check?}]`.
- `apply_plan` files each as a `needs-owner` + `prerequisite` issue at Backlog, body ending `Prerequisite for: #<epic>`. Not a sub-issue, so the phase can close without walking it.
- `buildCandidates` skips every task of an epic with one open.
- Waiting lists each, with its last check failure.
- Each tick runs the `check` of every open prerequisite in the clone (30 s). Exit 0 closes the issue; a failure comments once per distinct failure.
- The planner prompt asks for the list.

## Changes to the fixed process
A new label (`prerequisite`) and a new issue-body line (`Prerequisite for: #N`). Both are additive: a plan without the key behaves as before, and no existing label, line or outcome changes meaning.

## Security note
A check command is read only from the plan file on the target branch, matched to the issue by title. Nothing in an issue body is ever run. A test covers a forged body.

## Narrower than the design in one place
The design says Waiting lists each prerequisite "with the affordance decisions have". This PR lists them with the issue number; there is no one-click close on the status page. The owner closes the issue on GitHub, or its check does.

## Verification
`pnpm lint && pnpm typecheck && pnpm test` green. Not exercised against a live board.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
EOF
)"
```

Expected: the PR URL is printed.
