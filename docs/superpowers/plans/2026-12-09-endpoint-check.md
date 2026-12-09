# Endpoint Check Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A served repository may declare the public URL and local port its sessions need; foreman starts no session of a role that needs them while the tunnel is offline or the port is held by a foreign process, and refuses to start when another instance on the machine declares the same URL or port (issue #21; design `docs/superpowers/specs/2026-12-08-builder-blockers-design.md` §2, PR #30).

**Architecture:** A new module `src/endpoint.ts` holds the pure parts (verdict on a tunnel answer, `lsof` output parsers, the cross-instance clash check) and `checkEndpoint`, which takes its network and process calls as injected functions. `runOnce` runs the check only on a tick whose plan would start a session of a role that needs the endpoint; on failure it re-plans with those roles excluded and passes the reason to the board. Foreman only reads: it never starts, stops or repoints a tunnel, and never stops a process.

**Tech Stack:** TypeScript (ESM, `.ts` import extensions), Zod, Vitest, Biome. Node's global `fetch`. `lsof` through the existing `Exec`.

**Facts this plan rests on** (captured 2026-12-09, not inferred):
- A tunnel whose endpoint is online and reaches an application answers with the application's own response (captured: `HTTP/2 404`, `x-powered-by: Express`, no tunnel header).
- A tunnel endpoint that is offline answers `HTTP/2 404` with the header `ngrok-error-code: ERR_NGROK_3200`.
- So "offline" cannot be told from an HTTP status alone, and the header is the provider's. Foreman's source must name no product (`CLAUDE.md`), so the header and value come from the served repository's config (`endpoint.offline`). With none configured, only a failed connection (DNS, refused, timeout) counts as offline.

**Narrower than the design in two places, both stated in the PR:** the port is "ours" when the listener's working directory is inside this instance's worktrees directory (any worktree, not only the issue being started), because the check runs before an issue is chosen; and `foreman doctor`'s report is unchanged, the clash is refused at daemon start only.

**Before starting:** work in `/Users/coreys/apptree/upgrade/wt-foreman-endpoint` (branch `feat/endpoint-check`, cut from `origin/main`). Run `pnpm install --frozen-lockfile` once. To run one test file use `pnpm exec vitest run <file>`. Every commit leaves `pnpm lint && pnpm typecheck && pnpm test` green (lint has 16 pre-existing warnings and exits 0; add none). Add this trailer to every commit message after a blank line: `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`

---

## File structure

| File | Responsibility |
|---|---|
| `src/repo-config.ts` | The optional `endpoint` block of `.foreman/config.json` |
| `src/endpoint.ts` (new) | Tunnel verdict, `lsof` parsers, `checkEndpoint`, `realTunnelFetch`, `endpointClashes` |
| `src/endpoint.test.ts` (new) | Tests for all of the above |
| `src/pick.ts`, `src/state.ts` | `plan` can leave out the roles that are waiting on the endpoint |
| `src/loop.ts` | `Ctx.checkEndpoint`; `runOnce` checks and re-plans; the session request carries the endpoint |
| `src/dispatch.ts` | One prompt line naming the URL and port |
| `src/state-file.ts`, `src/waiting.ts`, `src/web.html` | The `endpoint` wait kind and its row |
| `src/cli/daemon.ts` | Refuses to start on a clash with another instance |
| `README.md` | The config block and the behaviour |

---

### Task 1: The `endpoint` config block

**Files:**
- Modify: `src/repo-config.ts`
- Test: `src/repo-config.test.ts`

- [ ] **Step 1: Write the failing tests**

Add inside `describe("repo config", …)` in `src/repo-config.test.ts`:

```ts
  it("has no endpoint unless the repository declares one", () => {
    expect(defaultRepoConfig().endpoint).toBeUndefined();
  });
  it("reads an endpoint, defaulting the roles that need it", () => {
    const c = loadRepoConfig(repo('{"endpoint": {"url": "https://app.example.dev", "port": 3101}}'));
    expect(c.endpoint).toEqual({
      url: "https://app.example.dev",
      port: 3101,
      roles: ["builder", "validator"],
    });
  });
  it("reads the provider's offline marker and a role list", () => {
    const c = loadRepoConfig(
      repo(
        '{"endpoint": {"url": "https://app.example.dev", "port": 3101, "roles": ["validator"], "offline": {"header": "x-tunnel-error", "value": "OFFLINE"}}}',
      ),
    );
    expect(c.endpoint?.roles).toEqual(["validator"]);
    expect(c.endpoint?.offline).toEqual({ header: "x-tunnel-error", value: "OFFLINE" });
  });
  it("refuses an endpoint that is not an http(s) URL, a port out of range, or an unknown role", () => {
    for (const bad of [
      '{"endpoint": {"url": "app.example.dev", "port": 3101}}',
      '{"endpoint": {"url": "ftp://app.example.dev", "port": 3101}}',
      '{"endpoint": {"url": "https://app.example.dev", "port": 0}}',
      '{"endpoint": {"url": "https://app.example.dev", "port": 3101, "roles": ["janitor"]}}',
      '{"endpoint": {"url": "https://app.example.dev"}}',
    ])
      expect(() => loadRepoConfig(repo(bad))).toThrow(/endpoint/);
  });
```

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm exec vitest run src/repo-config.test.ts`
Expected: FAIL. The schema is strict, so the three tests that load an `endpoint` throw "Unrecognized key"; the refusal test passes for the wrong reason until the schema exists, which Step 4 confirms by the others passing.

- [ ] **Step 3: Write the implementation**

In `src/repo-config.ts`, add directly above `export const RepoConfigSchema`:

```ts
/**
 * The public URL and local port a repository's sessions need to reach the application they
 * start: a tunnel address and the port it forwards to. The foreman only checks them; it never
 * starts, stops or repoints a tunnel.
 */
const EndpointSchema = z
  .object({
    url: z
      .string()
      .url()
      .refine((u) => /^https?:\/\//i.test(u), "must be an http or https URL"),
    port: z.number().int().min(1).max(65535),
    /** The roles that need the endpoint; a session of any other role starts regardless. */
    roles: z
      .array(z.enum(["builder", "reviewer", "validator", "phase-closer", "planner"]))
      .min(1)
      .default(["builder", "validator"]),
    /**
     * How the tunnel provider says "this address has no tunnel behind it": a response header and
     * its value. Without it only a failed connection counts as offline, because an offline
     * address and an application's own 404 are otherwise the same answer.
     */
    offline: z.object({ header: z.string().min(1), value: z.string().min(1) }).strict().optional(),
  })
  .strict();
export type Endpoint = z.infer<typeof EndpointSchema>;
```

and add this key to `RepoConfigSchema`, directly after `targetBranch: BranchNameSchema.optional(),`:

```ts
    /** Absent means the repository's sessions need no endpoint and nothing is checked. */
    endpoint: EndpointSchema.optional(),
```

- [ ] **Step 4: Run to verify they pass**

Run: `pnpm exec vitest run src/repo-config.test.ts && pnpm typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/repo-config.ts src/repo-config.test.ts
git commit -m "feat(config): an optional endpoint block in .foreman/config.json (#21)"
```

---

### Task 2: Verdict, parsers and the clash check

**Files:**
- Create: `src/endpoint.ts`
- Test: `src/endpoint.test.ts`

- [ ] **Step 1: Write the failing tests**

Create `src/endpoint.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  endpointClashes,
  isInside,
  parseCwd,
  parseListenerPids,
  type TunnelAnswer,
  tunnelVerdict,
} from "./endpoint.ts";

const URL = "https://app.example.dev";
const OFFLINE = { header: "X-Tunnel-Error", value: "OFFLINE_3200" };

describe("tunnelVerdict", () => {
  it("passes any answer from an application, whatever its status", () => {
    // Captured 2026-12-09 from a live tunnel with an application behind it.
    const app: TunnelAnswer = {
      kind: "response",
      status: 404,
      headers: { "content-type": "application/json; charset=utf-8", "x-powered-by": "Express" },
    };
    expect(tunnelVerdict(URL, app, OFFLINE)).toBeNull();
    expect(tunnelVerdict(URL, { kind: "response", status: 502, headers: {} }, OFFLINE)).toBeNull();
  });
  it("fails the provider's offline answer, matching the header name without regard to case", () => {
    // Captured 2026-12-09 from an address with no tunnel behind it; the header name and value
    // are the provider's and are configured, never hardcoded.
    const offline: TunnelAnswer = {
      kind: "response",
      status: 404,
      headers: { "content-type": "text/html", "x-tunnel-error": "OFFLINE_3200" },
    };
    expect(tunnelVerdict(URL, offline, OFFLINE)).toBe(
      "tunnel offline: https://app.example.dev (X-Tunnel-Error: OFFLINE_3200)",
    );
  });
  it("cannot tell an offline address from an application's 404 without a configured marker", () => {
    const offline: TunnelAnswer = {
      kind: "response",
      status: 404,
      headers: { "x-tunnel-error": "OFFLINE_3200" },
    };
    expect(tunnelVerdict(URL, offline, undefined)).toBeNull();
  });
  it("fails a connection that never answered", () => {
    expect(tunnelVerdict(URL, { kind: "error", message: "getaddrinfo ENOTFOUND" }, OFFLINE)).toBe(
      "tunnel offline: https://app.example.dev (getaddrinfo ENOTFOUND)",
    );
  });
});

describe("lsof parsers", () => {
  it("reads listener pids from -Fp output, each once", () => {
    expect(parseListenerPids("p4021\nf23\np4021\nf24\np977\nf8\n")).toEqual([4021, 977]);
    expect(parseListenerPids("")).toEqual([]);
  });
  it("reads a process's working directory from -Fn output", () => {
    expect(parseCwd("p4021\nfcwd\nn/work/clone/.worktrees/12\n")).toBe("/work/clone/.worktrees/12");
    expect(parseCwd("p4021\n")).toBeNull();
  });
  it("knows a path inside a directory from a sibling that shares its prefix", () => {
    expect(isInside("/work/clone/.worktrees/12", "/work/clone/.worktrees")).toBe(true);
    expect(isInside("/work/clone/.worktrees", "/work/clone/.worktrees")).toBe(true);
    expect(isInside("/work/clone/.worktrees-old/12", "/work/clone/.worktrees")).toBe(false);
    expect(isInside("/work/clone", "/work/clone/.worktrees")).toBe(false);
  });
});

describe("endpointClashes", () => {
  const mine = { name: "a", endpoint: { url: "https://a.example.dev/", port: 3101 } };
  it("is empty when no other instance declares the same URL or port", () => {
    expect(
      endpointClashes(mine, [
        { name: "b", endpoint: { url: "https://b.example.dev", port: 3102 } },
        { name: "c", endpoint: undefined },
      ]),
    ).toEqual([]);
  });
  it("names both instances for a shared port and for a shared URL, ignoring case and a trailing slash", () => {
    expect(
      endpointClashes(mine, [
        { name: "b", endpoint: { url: "https://b.example.dev", port: 3101 } },
        { name: "c", endpoint: { url: "HTTPS://A.example.dev", port: 3103 } },
      ]),
    ).toEqual([
      "instances a and b both declare endpoint port 3101",
      "instances a and c both declare endpoint URL https://a.example.dev",
    ]);
  });
  it("is empty when this instance declares none", () => {
    expect(
      endpointClashes({ name: "a", endpoint: undefined }, [
        { name: "b", endpoint: { url: "https://b.example.dev", port: 3101 } },
      ]),
    ).toEqual([]);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm exec vitest run src/endpoint.test.ts`
Expected: FAIL, cannot resolve `./endpoint.ts`.

- [ ] **Step 3: Write the implementation**

Create `src/endpoint.ts`:

```ts
import { resolve, sep } from "node:path";
import type { Endpoint } from "./repo-config.ts";

/** What one GET to the endpoint's URL came back with. */
export type TunnelAnswer =
  | { kind: "response"; status: number; headers: Record<string, string> }
  | { kind: "error"; message: string };

/**
 * Why the tunnel cannot be used, or null when it can. Any answer passes, a bad gateway included:
 * sessions start the application themselves, so nothing listening yet is the normal state. Only
 * the provider's own "no tunnel here" answer (when the repository says how to recognise it) or a
 * connection that never answered fails.
 */
export function tunnelVerdict(
  url: string,
  answer: TunnelAnswer,
  offline: Endpoint["offline"],
): string | null {
  if (answer.kind === "error") return `tunnel offline: ${url} (${answer.message})`;
  if (!offline) return null;
  const wanted = offline.header.toLowerCase();
  const got = Object.entries(answer.headers).find(([k]) => k.toLowerCase() === wanted)?.[1];
  return got === offline.value ? `tunnel offline: ${url} (${offline.header}: ${offline.value})` : null;
}

/** Pids from `lsof -Fp` output: one `p<pid>` line per process, repeated per descriptor. */
export function parseListenerPids(out: string): number[] {
  const pids = out
    .split("\n")
    .filter((l) => /^p\d+$/.test(l))
    .map((l) => Number(l.slice(1)));
  return [...new Set(pids)];
}

/** The working directory from `lsof -a -p <pid> -d cwd -Fn` output; null when it has none. */
export function parseCwd(out: string): string | null {
  const line = out.split("\n").find((l) => l.startsWith("n"));
  return line ? line.slice(1) : null;
}

/** True when `path` is `dir` or below it; a sibling that merely shares the prefix is not. */
export function isInside(path: string, dir: string): boolean {
  const p = resolve(path);
  const d = resolve(dir);
  return p === d || p.startsWith(d + sep);
}

/** One instance on this machine and the endpoint its repository declares, if any. */
export interface InstanceEndpoint {
  name: string;
  endpoint: Pick<Endpoint, "url" | "port"> | undefined;
}

const normalUrl = (u: string) => u.toLowerCase().replace(/\/+$/, "");

/**
 * Every way this instance's endpoint collides with another instance's: one message per shared
 * port and per shared URL, naming both. Two applications behind one address or one port cannot
 * both be reached, and each session would find the other's.
 */
export function endpointClashes(mine: InstanceEndpoint, others: InstanceEndpoint[]): string[] {
  const out: string[] = [];
  if (!mine.endpoint) return out;
  for (const o of others) {
    if (!o.endpoint) continue;
    if (o.endpoint.port === mine.endpoint.port)
      out.push(
        `instances ${mine.name} and ${o.name} both declare endpoint port ${mine.endpoint.port}`,
      );
    if (normalUrl(o.endpoint.url) === normalUrl(mine.endpoint.url))
      out.push(
        `instances ${mine.name} and ${o.name} both declare endpoint URL ${normalUrl(mine.endpoint.url)}`,
      );
  }
  return out;
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `pnpm exec vitest run src/endpoint.test.ts && pnpm typecheck`
Expected: PASS, 10 tests.

- [ ] **Step 5: Commit**

```bash
git add src/endpoint.ts src/endpoint.test.ts
git commit -m "feat(endpoint): tunnel verdict, listener parsers and the cross-instance clash check (#21)"
```

---

### Task 3: `checkEndpoint`

**Files:**
- Modify: `src/endpoint.ts`
- Test: `src/endpoint.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to `src/endpoint.test.ts` (extend the import from `./endpoint.ts` with `checkEndpoint` and `type EndpointDeps`; add `import type { Endpoint } from "./repo-config.ts";`):

```ts
describe("checkEndpoint", () => {
  const endpoint: Endpoint = {
    url: URL,
    port: 3101,
    roles: ["builder", "validator"],
    offline: OFFLINE,
  };
  const up: TunnelAnswer = { kind: "response", status: 502, headers: {} };
  /** `listeners` maps a pid on the port to its working directory. */
  const deps = (answer: TunnelAnswer, listeners: Record<number, string> = {}) => {
    const ran: string[] = [];
    const d: EndpointDeps = {
      fetch: async (url, timeoutMs) => {
        ran.push(`GET ${url} ${timeoutMs}`);
        return answer;
      },
      exec: async (cmd, args) => {
        ran.push(`${cmd} ${args.join(" ")}`);
        if (args.includes("-sTCP:LISTEN")) {
          const out = Object.keys(listeners)
            .map((p) => `p${p}\nf9\n`)
            .join("");
          // lsof exits 1 when nothing matches.
          return { code: out ? 0 : 1, stdout: out, stderr: "" };
        }
        const pid = Number(args[args.indexOf("-p") + 1]);
        return { code: 0, stdout: `p${pid}\nfcwd\nn${listeners[pid]}\n`, stderr: "" };
      },
      worktreesDir: "/work/clone/.worktrees",
    };
    return { d, ran };
  };

  it("passes when the tunnel answers and nothing listens on the port", async () => {
    const { d, ran } = deps(up);
    expect(await checkEndpoint(endpoint, d)).toBeNull();
    expect(ran).toEqual([
      "GET https://app.example.dev 5000",
      "lsof -nP -iTCP:3101 -sTCP:LISTEN -Fp",
    ]);
  });
  it("passes when the listener was started from one of this instance's worktrees", async () => {
    const { d } = deps(up, { 4021: "/work/clone/.worktrees/12" });
    expect(await checkEndpoint(endpoint, d)).toBeNull();
  });
  it("fails, naming the process and where it runs, when something else holds the port", async () => {
    const { d } = deps(up, { 4021: "/work/clone/.worktrees/12", 977: "/Users/someone/other" });
    expect(await checkEndpoint(endpoint, d)).toBe(
      "port 3101 held by pid 977 (/Users/someone/other)",
    );
  });
  it("fails on an offline tunnel without looking at the port", async () => {
    const { d, ran } = deps({ kind: "error", message: "timed out" }, { 977: "/elsewhere" });
    expect(await checkEndpoint(endpoint, d)).toBe(
      "tunnel offline: https://app.example.dev (timed out)",
    );
    expect(ran).toEqual(["GET https://app.example.dev 5000"]);
  });
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm exec vitest run src/endpoint.test.ts`
Expected: FAIL, `checkEndpoint` is not exported.

- [ ] **Step 3: Write the implementation**

In `src/endpoint.ts`, add `import type { Exec } from "./exec.ts";` to the imports and append:

```ts
/** How long one GET to the tunnel may take before it counts as no answer. */
export const TUNNEL_TIMEOUT_MS = 5_000;

export interface EndpointDeps {
  /** One GET to `url`; resolves with what came back, never rejects. */
  fetch: (url: string, timeoutMs: number) => Promise<TunnelAnswer>;
  exec: Exec;
  /** Where this instance's worktrees live: a listener started from inside it is ours. */
  worktreesDir: string;
}

/**
 * Why a session that needs the endpoint cannot start now, or null when it can: the tunnel must
 * answer, and the port must be free or held by a process started from one of this instance's
 * worktrees. Reads only: it never stops a process and never touches the tunnel.
 */
export async function checkEndpoint(e: Endpoint, d: EndpointDeps): Promise<string | null> {
  const tunnel = tunnelVerdict(e.url, await d.fetch(e.url, TUNNEL_TIMEOUT_MS), e.offline);
  if (tunnel) return tunnel;
  const listening = await d.exec("lsof", ["-nP", `-iTCP:${e.port}`, "-sTCP:LISTEN", "-Fp"]);
  for (const pid of parseListenerPids(listening.stdout)) {
    const cwd = parseCwd(
      (await d.exec("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"])).stdout,
    );
    if (cwd && isInside(cwd, d.worktreesDir)) continue;
    return `port ${e.port} held by pid ${pid} (${cwd ?? "working directory unknown"})`;
  }
  return null;
}

/** The real GET: no redirects followed, header names lowercased, every failure an answer. */
export async function realTunnelFetch(url: string, timeoutMs: number): Promise<TunnelAnswer> {
  try {
    const r = await fetch(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const headers: Record<string, string> = {};
    r.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    await r.body?.cancel();
    return { kind: "response", status: r.status, headers };
  } catch (e) {
    return { kind: "error", message: e instanceof Error ? e.message : String(e) };
  }
}
```

- [ ] **Step 4: Run to verify they pass**

Run: `pnpm exec vitest run src/endpoint.test.ts && pnpm typecheck`
Expected: PASS, 14 tests.

- [ ] **Step 5: Commit**

```bash
git add src/endpoint.ts src/endpoint.test.ts
git commit -m "feat(endpoint): checkEndpoint reads the tunnel and the port, and changes neither (#21)"
```

---

### Task 4: `plan` can leave out the roles that are waiting

**Files:**
- Modify: `src/pick.ts` (`pick`), `src/state.ts` (`plan`)
- Test: `src/state.test.ts`

- [ ] **Step 1: Write the failing tests**

Add inside `describe("plan", …)` in `src/state.test.ts` (it already imports `plan` and the helpers `issue`, `pr`, `snapshot`, `comment`, `hoursAgo` and `fmt` as the neighbouring tests show; add any that are missing from `../test/helpers.ts` and `./ledger.ts`):

```ts
  it("claims the next candidate of another role when the best one's role is waiting", () => {
    const s = snapshot({ issues: [issue({ number: 10 })] });
    expect(plan(s).filter((a) => a.type === "claim")).toEqual([
      { type: "claim", issue: 10, role: "builder", pr: null, round: 1 },
    ]);
    expect(plan(s, undefined, new Set(["builder"])).filter((a) => a.type === "claim")).toEqual([]);
  });
  it("does not resume a session whose role is waiting, and plans the rest of the tick", () => {
    const claimed = issue({
      number: 11,
      status: "In Progress",
      comments: [comment(fmt.claimed("mac-a", hoursAgo(1), "builder", 1))],
    });
    const s = snapshot({ issues: [claimed] });
    expect(plan(s).map((a) => a.type)).toEqual(["resume"]);
    expect(plan(s, undefined, new Set(["builder"])).some((a) => a.type === "resume")).toBe(false);
  });
```

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm exec vitest run src/state.test.ts`
Expected: FAIL: with the third argument ignored, the first test still finds the builder claim and the second still finds the resume. (If the second test's `plan(s)` does not yield exactly `["resume"]` because the fixture needs more to count as an open claim on this host, copy the fixture from the existing test "resume wins over everything" in the same file and keep the two assertions.)

- [ ] **Step 3: Write the implementation**

In `src/pick.ts`, replace `pick`:

```ts
export function pick(
  s: Snapshot,
  repo: RepoConfig = defaultRepoConfig(),
  skip: (c: Candidate) => boolean = () => false,
): Candidate | null {
  return (
    prioritize([...jobCandidates(s, repo), ...buildCandidates(s, repo)]).filter((c) => !skip(c))[0] ??
    null
  );
}
```

In `src/state.ts`, replace the signature and the first three lines of `plan`, and the `pick` call:

```ts
/**
 * Order matters: the loop executes in order and stops after the first action that starts a
 * session. `waiting` names roles that cannot start a session this tick (their endpoint is not
 * reachable): nothing is claimed or resumed for them, and everything else is planned as usual.
 */
export function plan(
  s: Snapshot,
  repo: RepoConfig = defaultRepoConfig(),
  waiting: ReadonlySet<Role> = new Set(),
): Action[] {
  const resume = resumeAction(s);
  if (resume && !waiting.has(resume.role)) return [resume];
```

and

```ts
  const c = pick(s, repo, (x) => waiting.has(roleFor(x.kind)));
```

Leave the rest of `plan` as it is. Remove the old one-line comment above `plan` that the new doc comment replaces.

- [ ] **Step 4: Run to verify they pass**

Run: `pnpm exec vitest run src/state.test.ts src/pick.test.ts && pnpm typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/pick.ts src/state.ts src/state.test.ts
git commit -m "feat(plan): roles waiting on an endpoint are neither claimed nor resumed (#21)"
```

---

### Task 5: The `endpoint` wait kind and its row

**Files:**
- Modify: `src/state-file.ts` (`WAIT_KINDS`), `src/waiting.ts` (`WaitingInput`, `describeWaiting`), `src/web.html` (`WAIT_GROUPS`)
- Test: `src/waiting.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `src/waiting.test.ts`, at top level:

```ts
describe("endpoint in Waiting", () => {
  const INPUT = { host: "mac-a", preflight: null, stopPresent: false, todayCount: 0, cap: 10 };
  it("lists the reason sessions of some roles are not starting", () => {
    const items = describeWaiting(snapshot(), {
      ...INPUT,
      endpoint: "tunnel offline: https://app.example.dev (timed out)",
    });
    expect(items.filter((i) => i.kind === "endpoint")).toEqual([
      {
        kind: "endpoint",
        subject: "endpoint",
        detail: "tunnel offline: https://app.example.dev (timed out)",
        since: null,
      },
    ]);
  });
  it("lists nothing when the endpoint is fine or the repository has none", () => {
    expect(describeWaiting(snapshot(), { ...INPUT, endpoint: null })).toEqual(
      describeWaiting(snapshot(), INPUT),
    );
    expect(describeWaiting(snapshot(), INPUT).some((i) => i.kind === "endpoint")).toBe(false);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm exec vitest run src/waiting.test.ts`
Expected: FAIL: TypeScript rejects `endpoint` on `WaitingInput` and `"endpoint"` as a kind (vitest reports the first test failing with no `endpoint` item).

- [ ] **Step 3: Write the implementation**

In `src/state-file.ts`, add `"endpoint",` to `WAIT_KINDS` directly after `"cap",`.

In `src/waiting.ts`, add to `WaitingInput`:

```ts
  /** Why roles that need the repository's endpoint cannot start a session; null or absent when they can. */
  endpoint?: string | null;
```

and in `describeWaiting`, directly after `const out: WaitItem[] = [...liveWaits(i)];`:

```ts
  if (i.endpoint)
    out.push({ kind: "endpoint", subject: "endpoint", detail: i.endpoint, since: null });
```

In `src/web.html`, change the `WAIT_GROUPS` line so its array starts with the new group:

```js
  const WAIT_GROUPS = [["endpoint", "Endpoint"], ["ci", "CI"], ["review_cycle", "Review cycle"], ["dependency", "Dependencies"], ["other_host", "Another Mac"], ["phase_gate", "Phase gate"], ["human", "Fix on GitHub"]];
```

- [ ] **Step 4: Run to verify it passes**

Run: `pnpm exec vitest run src/waiting.test.ts src/attention.test.ts src/web.test.ts && pnpm typecheck`
Expected: PASS. `endpoint` is not in `BANNER_KINDS` (`src/attention.ts`), so it is a Waiting row, not a banner: sessions of other roles still start.

- [ ] **Step 5: Commit**

```bash
git add src/state-file.ts src/waiting.ts src/waiting.test.ts src/web.html
git commit -m "feat(waiting): an unreachable endpoint is a row under Waiting (#21)"
```

---

### Task 6: The tick checks the endpoint and re-plans

**Files:**
- Modify: `src/loop.ts` (`Ctx`, the real context builder, `runOnce`)
- Test: `src/loop.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to `src/loop.test.ts`, at top level near the other `runOnce` tests. `runOnce` and `defaultRepoConfig` are already imported there; `fakeGh`, `ctx`, `issue` and `memState` are the file's own helpers:

```ts
describe("runOnce and the endpoint", () => {
  const repoWithEndpoint = {
    ...defaultRepoConfig(),
    endpoint: {
      url: "https://app.example.dev",
      port: 3101,
      roles: ["builder" as const, "validator" as const],
    },
  };
  const ready = () => fakeGh([issue({ number: 10 })]);

  it("starts no builder while the endpoint is unreachable, and says why on the board", async () => {
    const { gh, calls } = ready();
    const state = memState();
    let checks = 0;
    const out = await runOnce(
      ctx({
        gh,
        repo: repoWithEndpoint,
        state: state.store,
        checkEndpoint: async () => {
          checks++;
          return "tunnel offline: https://app.example.dev (timed out)";
        },
      }),
    );
    expect(checks).toBe(1);
    expect(calls.some((c) => c.startsWith("comment issue 10 claimed by"))).toBe(false);
    expect(out.didWork).toBe(false);
    const waiting = (state.store.get().board?.waiting ?? []) as Array<{ kind: string; detail: string }>;
    expect(waiting.filter((w) => w.kind === "endpoint").map((w) => w.detail)).toEqual([
      "tunnel offline: https://app.example.dev (timed out)",
    ]);
  });

  it("starts the builder when the endpoint is reachable", async () => {
    const { gh, calls } = ready();
    await runOnce(ctx({ gh, repo: repoWithEndpoint, checkEndpoint: async () => null }));
    expect(calls.some((c) => c.startsWith("comment issue 10 claimed by"))).toBe(true);
  });

  it("does not check on a tick that would start no session needing it, or with no endpoint declared", async () => {
    let checks = 0;
    const check = async () => {
      checks++;
      return null;
    };
    await runOnce(ctx({ gh: fakeGh([]).gh, repo: repoWithEndpoint, checkEndpoint: check }));
    await runOnce(ctx({ gh: ready().gh, checkEndpoint: check }));
    expect(checks).toBe(0);
  });

  it("treats a check that throws as unreachable rather than starting blind", async () => {
    const { gh, calls } = ready();
    await runOnce(
      ctx({
        gh,
        repo: repoWithEndpoint,
        checkEndpoint: async () => {
          throw new Error("lsof: not found");
        },
      }),
    );
    expect(calls.some((c) => c.startsWith("comment issue 10 claimed by"))).toBe(false);
  });
});
```

If `memState()` in this file returns its store under a different property name than `store`, or `state.store.get()` is spelled differently, use the names the file's existing `runOnce` tests use; the assertions stay the same. If the claim comment in this repository does not start with `claimed by`, take the exact prefix from `fmt.claimed` in `src/ledger.ts`.

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm exec vitest run src/loop.test.ts -t "endpoint"`
Expected: FAIL: `checkEndpoint` is not a property of `Ctx`, the check is never called and the builder is claimed.

- [ ] **Step 3: Write the implementation**

In `src/loop.ts`:

1. Add to the imports:

```ts
import { checkEndpoint, realTunnelFetch } from "./endpoint.ts";
import type { Endpoint } from "./repo-config.ts";
```

(If `./repo-config.ts` is already imported for other names, add `type Endpoint` to that import instead of adding a second one.)

2. Add to the `Ctx` interface, after `readPlanFile`:

```ts
  /**
   * Why a session that needs the repository's endpoint cannot start now, or null when it can.
   * Absent means nothing is checked, which is every repository that declares no endpoint.
   */
  checkEndpoint?: (e: Endpoint) => Promise<string | null>;
```

3. In the function that builds the real `Ctx` (the object literal containing `exec: realExec,` and `spawn: realSpawn,`), add after the `readPlanFile:` line:

```ts
    checkEndpoint: (e) =>
      checkEndpoint(e, { fetch: realTunnelFetch, exec: realExec, worktreesDir: cfg.workDir }),
```

4. In `runOnce`, replace:

```ts
  const actions = plan(snapshot, ctx.repo);
```

with:

```ts
  let actions = plan(snapshot, ctx.repo);
  // Checked only on a tick that would start a session needing it, so an idle board makes no
  // request. A dry run starts nothing and so checks nothing.
  let endpointWait: string | null = null;
  const endpoint = ctx.repo.endpoint;
  const needsEndpoint = (a: Action) =>
    (a.type === "claim" || a.type === "resume") &&
    endpoint !== undefined &&
    endpoint.roles.includes(a.role);
  if (endpoint && ctx.checkEndpoint && !ctx.dryRun && actions.some(needsEndpoint)) {
    try {
      endpointWait = await ctx.checkEndpoint(endpoint);
    } catch (e) {
      // Starting a session blind is the failure this exists to prevent.
      endpointWait = `endpoint check failed: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (endpointWait) {
      log("info", "endpoint not reachable; holding the roles that need it", {
        reason: endpointWait,
        roles: endpoint.roles,
      });
      actions = plan(snapshot, ctx.repo, new Set(endpoint.roles));
    }
  }
```

5. In the same function, in the object passed as the second argument to `describeBoard`, add after `cap: capFor(ctx),`:

```ts
      endpoint: endpointWait,
```

- [ ] **Step 4: Run to verify they pass**

Run: `pnpm exec vitest run src/loop.test.ts && pnpm typecheck`
Expected: PASS, including every existing `runOnce` test (their `ctx()` has no `checkEndpoint` and no `endpoint`, so nothing changes for them).

- [ ] **Step 5: Commit**

```bash
git add src/loop.ts src/loop.test.ts
git commit -m "feat(loop): no session of a role that needs the endpoint starts while it is unreachable (#21)"
```

---

### Task 7: The session is told the URL and port

**Files:**
- Modify: `src/dispatch.ts` (`DispatchRequest`, `buildPrompt`), `src/loop.ts` (where the `DispatchRequest` is built)
- Test: `src/dispatch.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `src/dispatch.test.ts`, next to the existing `buildPrompt` tests, reusing the request fixture and config that file already passes to `buildPrompt` (named `req`/`cfg` or built by a helper there; use what is there):

```ts
  it("names the endpoint beside the worktree when the role needs one", () => {
    const withEndpoint = buildPrompt(
      { ...req, endpoint: { url: "https://app.example.dev", port: 3101 } },
      cfg,
      ["check"],
      "main",
    );
    expect(withEndpoint).toContain(
      "Endpoint: https://app.example.dev reaches local port 3101 on this machine.",
    );
    const lines = withEndpoint.split("\n");
    expect(lines.findIndex((l) => l.startsWith("Endpoint:"))).toBe(
      lines.findIndex((l) => l.startsWith("Worktree (your cwd):")) + 1,
    );
    expect(buildPrompt(req, cfg, ["check"], "main")).not.toContain("Endpoint:");
  });
```

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm exec vitest run src/dispatch.test.ts -t "endpoint"`
Expected: FAIL, the prompt has no `Endpoint:` line.

- [ ] **Step 3: Write the implementation**

In `src/dispatch.ts`, add to `DispatchRequest`, after `effort?: EffortLevel;`:

```ts
  /** The repository's endpoint, when this role needs it: named in the prompt, never checked here. */
  endpoint?: { url: string; port: number };
```

In `buildPrompt`, replace the worktree line in the `lines` array:

```ts
    `Worktree (your cwd): ${req.worktree}. Branch: ${req.branch}. Never touch ${targetBranch}.`,
```

with:

```ts
    `Worktree (your cwd): ${req.worktree}. Branch: ${req.branch}. Never touch ${targetBranch}.`,
    ...(req.endpoint
      ? [`Endpoint: ${req.endpoint.url} reaches local port ${req.endpoint.port} on this machine.`]
      : []),
```

In `src/loop.ts`, in the `const req: DispatchRequest = {` literal, add after the `effort:` line:

```ts
    ...(ctx.repo.endpoint?.roles.includes(r.role)
      ? { endpoint: { url: ctx.repo.endpoint.url, port: ctx.repo.endpoint.port } }
      : {}),
```

- [ ] **Step 4: Run to verify it passes**

Run: `pnpm exec vitest run src/dispatch.test.ts src/loop.test.ts && pnpm typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/dispatch.ts src/dispatch.test.ts src/loop.ts
git commit -m "feat(prompt): a session that needs the endpoint is told its URL and port (#21)"
```

---

### Task 8: The daemon refuses to start on a clash

**Files:**
- Modify: `src/cli/daemon.ts`
- Test: `src/endpoint.test.ts` (the pure check is already covered in Task 2; this task adds the gathering function and its test)

- [ ] **Step 1: Write the failing test**

Add to `src/endpoint.test.ts` (extend the import with `otherEndpoints`):

```ts
describe("otherEndpoints", () => {
  it("reads each other instance's repository config, skipping this one and any it cannot read", () => {
    const configs: Record<string, { endpoint?: { url: string; port: number } } | null> = {
      "/clones/b": { endpoint: { url: "https://b.example.dev", port: 3102 } },
      "/clones/c": {},
      "/clones/d": null,
    };
    const got = otherEndpoints(
      "a",
      [
        { name: "a", repoDir: "/clones/a" },
        { name: "b", repoDir: "/clones/b" },
        { name: "c", repoDir: "/clones/c" },
        { name: "d", repoDir: "/clones/d" },
        { name: "e", repoDir: null },
      ],
      (dir) => configs[dir] ?? null,
    );
    expect(got).toEqual([
      { name: "b", endpoint: { url: "https://b.example.dev", port: 3102 } },
      { name: "c", endpoint: undefined },
    ]);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm exec vitest run src/endpoint.test.ts -t "otherEndpoints"`
Expected: FAIL, `otherEndpoints` is not exported.

- [ ] **Step 3: Write the implementation**

Append to `src/endpoint.ts`:

```ts
/**
 * The endpoints the other instances on this machine declare. `readConfig` returns a
 * repository's config, or null when it cannot be read: an unreadable neighbour is that
 * instance's problem to report, and must not stop this one starting.
 */
export function otherEndpoints(
  self: string,
  instances: Array<{ name: string; repoDir: string | null }>,
  readConfig: (repoDir: string) => { endpoint?: Pick<Endpoint, "url" | "port"> } | null,
): InstanceEndpoint[] {
  const out: InstanceEndpoint[] = [];
  for (const i of instances) {
    if (i.name === self || i.repoDir === null) continue;
    const cfg = readConfig(i.repoDir);
    if (cfg) out.push({ name: i.name, endpoint: cfg.endpoint });
  }
  return out;
}
```

In `src/cli/daemon.ts`:

1. Add to the imports (extend the existing `../instance.ts` import with `repoDirOfInstance`):

```ts
import { endpointClashes, otherEndpoints } from "../endpoint.ts";
```

2. Directly after the block that exits when `repoError` is set (the `if (repoError) { … process.exit(2); }` that follows `loadRepoConfigSafe(cfg.repoDir)`), insert:

```ts
  // Two applications behind one address or one port cannot both be reached, and each instance's
  // sessions would find the other's. Refused here, naming both, rather than found mid-session.
  const clashes = endpointClashes(
    { name: instance.name, endpoint: repo.endpoint },
    otherEndpoints(
      instance.name,
      listInstances().map((i) => ({ name: i.name, repoDir: repoDirOfInstance(i) })),
      (dir) => {
        const other = loadRepoConfigSafe(dir);
        return other.error ? null : other.config;
      },
    ),
  );
  if (clashes.length > 0) {
    process.stderr.write(`foreman: ${clashes.join("; ")}\n`);
    process.exit(2);
  }
```

- [ ] **Step 4: Run everything**

Run: `pnpm lint && pnpm typecheck && pnpm test`
Expected: all green.

- [ ] **Step 5: Commit**

```bash
git add src/endpoint.ts src/endpoint.test.ts src/cli/daemon.ts
git commit -m "feat(daemon): refuse to start when another instance declares the same endpoint (#21)"
```

---

### Task 9: Document it and open the pull request

**Files:**
- Modify: `README.md`

- [ ] **Step 1: Document the block**

In `README.md`, in the table of `.foreman/config.json` keys (the table with the rows `plans.dir` and `plans.specGlob`), add after the last row:

```markdown
| `endpoint` | none | `{ "url", "port", "roles", "offline" }`: the public URL and local port this repository's sessions need. See "Endpoint" below. |
```

and add this section directly after that table:

```markdown
### Endpoint

When sessions start an application that something outside this machine must reach, declare where:

```json
"endpoint": {
  "url": "https://app.example.dev",
  "port": 3101,
  "roles": ["builder", "validator"],
  "offline": { "header": "x-tunnel-error", "value": "OFFLINE" }
}
```

Before a session of a role in `roles` (default: builder and validator), the foreman makes one GET to `url` and looks at who listens on `port`. The session starts when the tunnel answers at all (a bad gateway is fine: the session starts the application itself) and the port is free or held by a process started from one of this instance's worktrees. Otherwise no session of those roles starts; the status page shows the reason under Waiting and the next tick checks again. Sessions of other roles start as usual. The session's prompt names the URL and port.

`offline` is how your tunnel provider answers for an address with no tunnel behind it: a response header and its value. Without it only a connection that never answers counts as offline, because an offline address and an application's own 404 otherwise look the same.

The foreman only looks. It never starts, stops or repoints a tunnel, and never stops a process: a leftover listener is the `after-session` hook's job.

Two instances on one machine may not declare the same `url` or the same `port`: the second daemon refuses to start and names both.
```

- [ ] **Step 2: Run everything**

Run: `pnpm lint && pnpm typecheck && pnpm test` and `grep -rniE "pnpm|supabase|docker|playwright|ngrok" src roles settings --include="*.ts" --include="*.md" --include="*.json" --include="*.html" | grep -v "\.test\.ts" | grep -v "src/repo-config.ts"`
Expected: green; the grep prints nothing.

- [ ] **Step 3: Commit, push, open the PR**

```bash
git add README.md
git commit -m "docs(endpoint): the config block and what the foreman checks (#21)"
git push -u origin feat/endpoint-check
gh pr create --repo apptreesoftware/foreman --base main --title "feat: a live endpoint per repository (#21)" --body "$(cat <<'EOF'
Implements §2 of the builder-blockers design (#30). Closes #21. No lease: each served repository declares its own URL and port, and the foreman checks them.

## What changes
- `.foreman/config.json` may carry `endpoint: { url, port, roles?, offline? }`.
- On a tick that would start a session of a role in `endpoint.roles`, the foreman makes one GET to the URL and reads who listens on the port (`lsof`). If the tunnel does not answer, or the port is held by a process not started from this instance's worktrees, it re-plans without those roles: nothing is claimed or resumed for them, other roles carry on, and Waiting shows the reason.
- The session's prompt names the URL and port.
- A daemon refuses to start when another instance on the machine declares the same URL or port, naming both.

A repository with no `endpoint` block behaves exactly as before; nothing is checked.

## The foreman only reads
It never starts, stops or repoints a tunnel and never stops a process. Stopping a leftover listener stays with the `after-session` hook (#28).

## Telling "offline" from an application's 404
Captured from real responses: an address with no tunnel behind it answers 404 with a provider header; a tunnel with an application behind it answers with the application's own 404. Status alone cannot tell them apart, and the header is the provider's, so it is configured (`endpoint.offline`), not hardcoded. No product is named in `src/`.

## Changes to the fixed process
None to labels, issue lines, outcomes or the ledger. One new wait kind (`endpoint`) in `state.json`'s board, shown as a row under Waiting.

## Narrower than the design in two places
- The port counts as ours when the listener runs from any of this instance's worktrees, not only the issue about to start: the check runs before an issue is chosen.
- `foreman doctor`'s report is unchanged; the clash is refused at daemon start only.

## Verification
`pnpm lint && pnpm typecheck && pnpm test` green. The tunnel verdict is tested against the two captured answers. **Not exercised with a live daemon against a real tunnel.**

🤖 Generated with [Claude Code](https://claude.com/claude-code)
EOF
)"
```

Expected: the PR URL is printed.
