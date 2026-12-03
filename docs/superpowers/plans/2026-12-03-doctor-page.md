# Doctor Page Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The red doctor bar on the status page links to a Doctor tab that shows the daemon's last doctor report in full: rules to add first, then every command with verdict, source and advice.

**Architecture:** The daemon's doctor scheduler gains a `save` callback that writes the full `DoctorReport` to `~/.foreman/<name>/doctor/report.json` with the configuration hash. A pure `describeDoctorPage` joins that file with `state.doctor` and adds the rolled-up rules and per-command advice. `GET /api/doctor` serves it; `web.html` renders it in a new hash-routed tab.

**Tech Stack:** TypeScript ESM, zod, node:http, vitest. Spec: `docs/superpowers/specs/2026-12-02-doctor-page-design.md`.

**Conventions:** `.ts` import extensions, double quotes, 100 columns, `noUncheckedIndexedAccess`. `pnpm lint && pnpm typecheck && pnpm test` green before each commit. Commit messages `type(scope): summary`, ending with `Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>`.

---

## File map

- Modify `src/state-file.ts` — add `DoctorReportFileSchema` (the on-disk shape).
- Modify `src/doctor.ts` — `doctorReportPath`, `writeDoctorReport`, `readDoctorReport`, `save` option on `scheduleDoctor`, export `adviceFor`, `describeDoctorPage`.
- Modify `src/doctor.test.ts` — tests for the above.
- Modify `src/loop.ts:1305` — pass `save` to `scheduleDoctor`.
- Modify `src/loop.test.ts:2417-2470` — assert the file is written.
- Modify `src/web.ts` — `WebDeps.doctor`, `GET /api/doctor`.
- Modify `src/web.test.ts` — route test; `doctor` in the three deps objects.
- Modify `src/cli/daemon.ts:~236` — wire `doctor`.
- Modify `src/web.html` — nav entry, tab section, banner link, `renderDoctor`, fetch.

---

### Task 1: The report file: schema, path, write, read

**Files:**
- Modify: `src/state-file.ts` (after `DoctorStateSchema`, line ~323)
- Modify: `src/doctor.ts` (new exports near `scheduleDoctor`, line ~1141)
- Test: `src/doctor.test.ts`

- [ ] **Step 1: Write the failing tests**

Append to `src/doctor.test.ts` (the file already imports `mkdtempSync`, `tmpdir`, `join`, `writeFileSync`, `mkdirSync`, `readFileSync`; add `doctorReportPath`, `readDoctorReport`, `writeDoctorReport` to the `./doctor.ts` import list):

```ts
describe("doctor report file", () => {
  it("round-trips a report with its hash and time", () => {
    const dir = mkdtempSync(join(tmpdir(), "tt-doctor-file-"));
    const r = report({ results: [{ command: "yarn lint", source: "checks", verdict: "denied" }] });
    writeDoctorReport(dir, { hash: "h1", ranAt: "2026-12-02T10:00:00.000Z", report: r });
    expect(doctorReportPath(dir)).toBe(join(dir, "doctor", "report.json"));
    expect(readDoctorReport(dir)).toEqual({
      hash: "h1",
      ranAt: "2026-12-02T10:00:00.000Z",
      report: r,
    });
  });
  it("reads null when the file is missing, unparsable or off-schema", () => {
    const dir = mkdtempSync(join(tmpdir(), "tt-doctor-file-"));
    expect(readDoctorReport(dir)).toBeNull();
    mkdirSync(join(dir, "doctor"), { recursive: true });
    writeFileSync(doctorReportPath(dir), "{not json");
    expect(readDoctorReport(dir)).toBeNull();
    writeFileSync(doctorReportPath(dir), JSON.stringify({ hash: "h", ranAt: "t", report: {} }));
    expect(readDoctorReport(dir)).toBeNull();
  });
});
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `pnpm test -- src/doctor.test.ts -t "doctor report file"`
Expected: FAIL, `writeDoctorReport` is not exported.

- [ ] **Step 3: Add the schema**

In `src/state-file.ts`, after `export type DoctorState = …;`:

```ts
/** `doctor/report.json`: the daemon's last full doctor report, keyed by the hash it ran under. */
export const DoctorReportFileSchema = z.object({
  hash: z.string(),
  ranAt: z.string(),
  report: z.object({
    sessionId: z.string().nullable(),
    durationMinutes: z.number(),
    costUsd: z.number(),
    turns: z.number().int().optional(),
    results: z.array(
      z.object({
        command: z.string(),
        source: z.string(),
        verdict: z.enum(["allowed", "denied", "untested"]),
      }),
    ),
    rejected: z.array(z.object({ command: z.string(), source: z.string(), reason: z.string() })),
    unexpected: z.array(z.string()),
    error: z.string().nullable(),
    interrupted: z.boolean(),
    passes: z.number().int(),
    allow: z.array(z.string()),
    deny: z.array(z.string()),
  }),
});
export type DoctorReportFile = z.infer<typeof DoctorReportFileSchema>;
```

- [ ] **Step 4: Add path, write, read**

In `src/doctor.ts`, change the state-file import to
`import { type DoctorReportFile, DoctorReportFileSchema, type DoctorState } from "./state-file.ts";`
and add, just above `export function scheduleDoctor`:

```ts
/** Where the daemon keeps its last full doctor report; the page reads it, the CLI never writes it. */
export function doctorReportPath(stateDir: string): string {
  return join(stateDir, "doctor", "report.json");
}

export function writeDoctorReport(stateDir: string, file: DoctorReportFile): void {
  mkdirSync(join(stateDir, "doctor"), { recursive: true });
  writeFileSync(doctorReportPath(stateDir), `${JSON.stringify(file, null, 2)}\n`);
}

/** Null for a missing, unparsable or off-schema file: the page then says "no run yet". */
export function readDoctorReport(stateDir: string): DoctorReportFile | null {
  const p = doctorReportPath(stateDir);
  if (!existsSync(p)) return null;
  try {
    const parsed = DoctorReportFileSchema.safeParse(JSON.parse(readFileSync(p, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
```

`DoctorReport` and `DoctorReportFile["report"]` have the same fields, so a `DoctorReport` is assignable to `report` without a cast. If typecheck disagrees on `turns`, make the schema `turns: z.number().int().optional()` match `turns?: number` (it already does).

- [ ] **Step 5: Run the tests, lint, typecheck**

Run: `pnpm test -- src/doctor.test.ts -t "doctor report file" && pnpm lint && pnpm typecheck`
Expected: PASS, no lint or type errors.

- [ ] **Step 6: Commit**

```bash
git add src/state-file.ts src/doctor.ts src/doctor.test.ts
git commit -m "feat(doctor): read and write the daemon's full report under doctor/report.json

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 2: The scheduler saves the report on success only

**Files:**
- Modify: `src/doctor.ts:1141-1195` (`scheduleDoctor`)
- Modify: `src/loop.ts:1305`
- Test: `src/doctor.test.ts` (`describe("scheduleDoctor"`), `src/loop.test.ts:2426`

- [ ] **Step 1: Write the failing scheduler test**

Inside `describe("scheduleDoctor", …)` in `src/doctor.test.ts`, add:

```ts
  it("hands the report to save on success, never on a superseded or failed run", async () => {
    const st = store();
    const saved: Array<{ r: DoctorReport; ranAt: string }> = [];
    const save = (r: DoctorReport, ranAt: string) => saved.push({ r, ranAt });
    const resolvers: Array<(r: DoctorReport) => void> = [];
    const run = () =>
      new Promise<DoctorReport>((r) => {
        resolvers.push(r);
      });
    scheduleDoctor({ state: st, hash: "h1", now: () => "t1", run, save });
    scheduleDoctor({ state: st, hash: "h2", now: () => "t2", run, save });
    resolvers[0]?.(report());
    await new Promise((r) => setTimeout(r, 0));
    expect(saved).toEqual([]);
    const ok = report({ results: [{ command: "a", source: "s", verdict: "allowed" }] });
    resolvers[1]?.(ok);
    await new Promise((r) => setTimeout(r, 0));
    expect(saved).toEqual([{ r: ok, ranAt: "t2" }]);
    // A thrown run records the error in state and saves nothing.
    scheduleDoctor({ state: st, hash: "h3", now: () => "t3", run: () => Promise.reject(new Error("boom")), save });
    await new Promise((r) => setTimeout(r, 0));
    expect(st.read()).toMatchObject({ hash: "h3", error: "boom" });
    expect(saved).toHaveLength(1);
  });
```

- [ ] **Step 2: Run it to see it fail**

Run: `pnpm test -- src/doctor.test.ts -t "hands the report to save"`
Expected: FAIL, typecheck complains `save` is not a known property / `saved` stays empty.

- [ ] **Step 3: Add the `save` option**

In `scheduleDoctor`'s parameter type add:

```ts
  /** Receives the accepted report and its `ranAt`; absent, only the counts are kept. */
  save?: (r: DoctorReport, ranAt: string) => void;
```

In the success branch, replace the `o.state.patch({ doctor: { ...pending, ...summarize(r), ranAt: o.now(), … } })` block with:

```ts
      const ranAt = o.now();
      o.state.patch({
        doctor: { ...pending, ...summarize(r), ranAt, sessionId: r.sessionId, error: r.error },
      });
      o.save?.(r, ranAt);
```

Note: a run whose `r.error` is set (session could not start) still reaches this branch today and still does; it is saved too, so the page can show the error and the rejected commands.

- [ ] **Step 4: Run the scheduler tests**

Run: `pnpm test -- src/doctor.test.ts -t scheduleDoctor`
Expected: PASS (all three).

- [ ] **Step 5: Write the failing loop test**

In `src/loop.test.ts`, inside `it("runs the doctor once per settings hash…")`, right after `expect(runs).toBe(1);` and the hash assertion, add (the file already imports `existsSync`/`readFileSync` or add them from `node:fs`):

```ts
    await new Promise((r) => setTimeout(r, 0));
    const saved = JSON.parse(readFileSync(join(c.stateDir, "doctor", "report.json"), "utf8"));
    expect(saved).toMatchObject({ hash: mem.get().doctor.hash, report: { passes: 1 } });
```

Run: `pnpm test -- src/loop.test.ts -t "runs the doctor once"`
Expected: FAIL, ENOENT on report.json.

- [ ] **Step 6: Wire `save` in the loop**

In `src/loop.ts` add `writeDoctorReport` to the `./doctor.ts` import list, and change the call at line ~1305 to:

```ts
    if (
      scheduleDoctor({
        state: ctx.state,
        hash,
        now: ctx.now,
        run: ctx.doctor,
        save: (r, ranAt) => writeDoctorReport(ctx.stateDir, { hash, ranAt, report: r }),
      })
    )
      log("info", "doctor started", { hash: hash.slice(0, 12) });
```

- [ ] **Step 7: Run everything**

Run: `pnpm lint && pnpm typecheck && pnpm test`
Expected: all green.

- [ ] **Step 8: Commit**

```bash
git add src/doctor.ts src/doctor.test.ts src/loop.ts src/loop.test.ts
git commit -m "feat(doctor): the daemon saves the full report beside the counts

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 3: `describeDoctorPage`: the route's payload, computed once on the server

**Files:**
- Modify: `src/doctor.ts` (export `adviceFor` at line ~682; new `DoctorPage` + `describeDoctorPage` after `uniqueRules`)
- Test: `src/doctor.test.ts`

- [ ] **Step 1: Write the failing test**

Add `describeDoctorPage` to the test file's `./doctor.ts` import, then append:

```ts
describe("describeDoctorPage", () => {
  const current = {
    hash: "h2",
    ranAt: "t2",
    denied: 1,
    allowed: 0,
    untested: 1,
    rejected: 0,
    sessionId: "7f1c0000-0000-0000-0000-000000000000",
    error: null,
  };
  it("joins state with the saved file and adds rules and per-command advice", () => {
    const r = report({
      results: [
        { command: "yarn lint", source: "checks", verdict: "denied" },
        { command: "acme use dev", source: "doctor.commands", verdict: "denied" },
        { command: "git status", source: "doctor.commands", verdict: "untested" },
      ],
    });
    const page = describeDoctorPage(current, { hash: "h2", ranAt: "t2", report: r });
    expect(page.current).toEqual(current);
    expect(page.saved?.stale).toBe(false);
    expect(page.saved?.unique.allow).toEqual([{ rule: "Bash(yarn:*)", commands: 1 }]);
    expect(page.saved?.unique.deny).toEqual([{ rule: "Bash(acme use *)", commands: 1 }]);
    expect(page.saved?.results.map((x) => x.advice)).toEqual([
      ['add to .foreman/settings.json allow:  "Bash(yarn:*)"'],
      ["denied by rule Bash(acme use *); a deny rule wins, an allow line cannot help"],
      [],
    ]);
  });
  it("marks a file from another hash stale, and copes with no file or no state", () => {
    const page = describeDoctorPage(current, { hash: "h1", ranAt: "t1", report: report() });
    expect(page.saved?.stale).toBe(true);
    expect(describeDoctorPage(current, null)).toEqual({ current, saved: null });
    expect(describeDoctorPage(null, null)).toEqual({ current: null, saved: null });
  });
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `pnpm test -- src/doctor.test.ts -t describeDoctorPage`
Expected: FAIL, `describeDoctorPage` is not exported.

- [ ] **Step 3: Implement**

Change `function adviceFor(` to `export function adviceFor(`. After `uniqueRules` in `src/doctor.ts` add:

```ts
/** What `GET /api/doctor` serves: the page renders this and never matches rules itself. */
export interface DoctorPage {
  /** From state.json: the hash the daemon expects now, and whether a run is pending (ranAt null). */
  current: DoctorState | null;
  saved: {
    hash: string;
    ranAt: string;
    /** True when the daemon's inputs changed since this report ran: shown, but labelled. */
    stale: boolean;
    report: Omit<DoctorReport, "results"> & {
      results: Array<CandidateResult & { advice: string[] }>;
    };
    unique: UniqueRules;
  } | null;
}

export function describeDoctorPage(
  current: DoctorState | null,
  file: DoctorReportFile | null,
): DoctorPage {
  if (!file) return { current, saved: null };
  const r = file.report;
  return {
    current,
    saved: {
      hash: file.hash,
      ranAt: file.ranAt,
      stale: current !== null && current.hash !== file.hash,
      report: {
        ...r,
        results: r.results.map((x) => ({
          ...x,
          advice: x.verdict === "denied" ? adviceFor(x.command, r.allow, r.deny) : [],
        })),
      },
      unique: uniqueRules(r),
    },
  };
}
```

- [ ] **Step 4: Run the tests, lint, typecheck**

Run: `pnpm test -- src/doctor.test.ts -t describeDoctorPage && pnpm lint && pnpm typecheck`
Expected: PASS. If the `Bash(yarn:*)` expectation differs, check `suggestAllow("yarn lint")` in the existing tests and copy the actual single-word form; the spec's intent is "the advice the CLI prints", not a specific string.

- [ ] **Step 5: Commit**

```bash
git add src/doctor.ts src/doctor.test.ts
git commit -m "feat(doctor): describeDoctorPage joins state, the saved report, rules and advice

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 4: `GET /api/doctor` and the daemon wiring

**Files:**
- Modify: `src/web.ts` (`WebDeps`, route after `/api/sessions` line ~204)
- Modify: `src/web.test.ts` (deps at lines ~75, ~405, ~560; new tests)
- Modify: `src/cli/daemon.ts` (web deps near line 236)

- [ ] **Step 1: Write the failing web tests**

In `src/web.test.ts`, add `import type { DoctorPage } from "./doctor.ts";` and a fixture above `describe("web server"`:

```ts
const doctorPage: DoctorPage = {
  current: {
    hash: "h1",
    ranAt: "2026-12-02T10:00:00.000Z",
    denied: 0,
    allowed: 1,
    untested: 0,
    rejected: 0,
    sessionId: null,
    error: null,
  },
  saved: null,
};
```

In the first `createWebServer({ … })` deps (the big one at ~line 75) add `doctor: () => doctorPage,`. In the other two deps objects (`webAuth` describe at ~405 and the `deps` object at ~560) add `doctor: () => ({ current: null, saved: null }),`.

Then after `it("serves the feed with a limit"…)` add:

```ts
  it("serves the doctor page payload", async () => {
    const r = await fetch(`${base}/api/doctor`);
    expect(await r.json()).toEqual(doctorPage);
  });
  it("rejects a foreign Host on GET /api/doctor", async () => {
    const status = await new Promise<number>((resolve) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: (server.address() as AddressInfo).port,
          path: "/api/doctor",
          method: "GET",
          headers: { host: "evil.example:80" },
        },
        (res) => resolve(res.statusCode ?? 0),
      );
      req.end();
    });
    expect(status).toBe(403);
  });
```

- [ ] **Step 2: Run to see it fail**

Run: `pnpm test -- src/web.test.ts -t doctor`
Expected: FAIL (404 body is not the payload; typecheck flags the unknown `doctor` dep).

- [ ] **Step 3: Add the dep and the route**

In `src/web.ts` add `import type { DoctorPage } from "./doctor.ts";` and in `WebDeps` after `sessions`:

```ts
  /** The daemon's last doctor run in full, for the Doctor tab; read from disk on each call. */
  doctor: () => DoctorPage;
```

After the `/api/sessions` handler:

```ts
      if (req.method === "GET" && url === "/api/doctor") return json(res, 200, d.doctor());
```

- [ ] **Step 4: Wire the daemon**

In `src/cli/daemon.ts` import `describeDoctorPage, readDoctorReport` from `"../doctor.ts"` and add to the web deps after `feed`:

```ts
    doctor: () => describeDoctorPage(store.get().doctor, readDoctorReport(STATE_DIR)),
```

- [ ] **Step 5: Run everything**

Run: `pnpm lint && pnpm typecheck && pnpm test`
Expected: green.

- [ ] **Step 6: Commit**

```bash
git add src/web.ts src/web.test.ts src/cli/daemon.ts
git commit -m "feat(web): GET /api/doctor serves the daemon's last doctor report

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 5: The Doctor tab and the linked bar

**Files:**
- Modify: `src/web.html` (nav ~line 339, sections ~line 363, `TABS` line 407, `bannerRows` lines 458-459, poll loop ~line 929, new `renderDoctor`)

No unit test covers the page script (none exists today); this task is verified in the browser in Task 6.

- [ ] **Step 1: Nav entry and section**

After the Session `<a>` in `.navs` add:

```html
      <a href="#doctor" data-nav="doctor"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3v7a3 3 0 0 0 6 0V3"/><path d="M12 13v4a3 3 0 0 0 6 0v-2"/><circle cx="18" cy="13" r="2"/></svg><span class="lbl">Doctor</span></a>
```

After the Session `<section>` (before `</main>`) add:

```html
    <section data-tab="doctor" hidden><div class="top"><h1>Doctor</h1><span class="sub">which commands the roles' permissions would deny, from the daemon's last probe</span></div><div id="doctorBody"><div class="card empty">loading…</div></div></section>
```

Change `const TABS = ["dashboard", "needs-you", "waiting", "board", "session"];` to include `"doctor"`, and in `route()` after the session line add `if (tab === "doctor") loadDoctor();`.

- [ ] **Step 2: CSS**

Next to `.linkrow` styles add:

```css
  .banner a { color: inherit; text-decoration: underline; text-underline-offset: 2px; }
  .rules { display: grid; grid-template-columns: 1fr auto auto; gap: 6px 14px; align-items: center; padding: 12px 16px; }
  .rules .n { color: var(--ink-3); font-size: 12.5px; white-space: nowrap; }
  .rules button { font: 600 11.5px/1 var(--sans); padding: 5px 8px; border-radius: 6px; border: 1px solid var(--line); background: var(--sunk); color: var(--ink-2); cursor: pointer; }
  .cmds { padding: 6px 16px 12px; }
  .cmd { padding: 8px 0; border-top: 1px solid var(--line); }
  .cmd:first-child { border-top: 0; }
  .cmd .src { margin-left: 8px; }
  .cmd .adv { margin: 4px 0 0 14px; color: var(--ink-2); font-size: 12.5px; }
```

- [ ] **Step 3: Link the bar**

In `bannerRows`, replace the two doctor lines with:

```js
    if (r.doctor?.error) rows.push({ cls: "warn", text: `<a href="#doctor">doctor could not run: ${esc(r.doctor.error)}</a>`, fix: "foreman doctor" });
    else if (r.doctor?.ranAt && r.doctor.denied + r.doctor.untested + r.doctor.rejected > 0) rows.push({ cls: "bad", text: `<a href="#doctor">doctor: ${esc(r.doctor.denied)} denied, ${esc(r.doctor.untested)} untested, ${esc(r.doctor.rejected)} rejected — a builder will block on these</a>`, fix: "open the Doctor tab" });
```

- [ ] **Step 4: Fetch and render**

After `loadSessions` add:

```js
  // ---- doctor: fetched when the tab opens and whenever the daemon finishes a run ----
  let doctorKey = null;
  async function loadDoctor() {
    try {
      const res = await fetch("/api/doctor");
      const d = await res.json();
      if (!res.ok) { $("doctorBody").innerHTML = `<div class="card empty">${esc(d.error ?? "could not load the report")}</div>`; return; }
      doctorKey = `${r?.doctor?.hash}|${r?.doctor?.ranAt}`;
      renderDoctor(d);
    } catch { $("doctorBody").innerHTML = '<div class="card empty">could not load the report</div>'; }
  }
  const oneLine = (c) => { const f = String(c).trim().replace(/\n/g, "⏎").replace(/\s+/g, " "); return f.length > 110 ? `${f.slice(0, 109)}…` : f; };
  function renderDoctor(d) {
    const parts = [];
    const cur = d.current;
    const s = d.saved;
    const hint = r?.name ? `foreman -p ${esc(r.name)} doctor` : "foreman doctor";
    if (cur && cur.ranAt === null) parts.push(`<div class="banners">${bannerHtml([{ cls: "warn", text: "doctor running now; the report below is the previous one", fix: "" }])}</div>`);
    if (!s) {
      parts.push(`<div class="card empty">${cur ? "the daemon has not finished a doctor run yet" : "no doctor run yet"} · run <span class="mono">${hint}</span> in a terminal for an immediate report</div>`);
      $("doctorBody").innerHTML = parts.join("");
      return;
    }
    const rep = s.report;
    const n = (v) => rep.results.filter((x) => x.verdict === v).length;
    const counts = `${n("denied")} denied, ${n("allowed")} allowed, ${n("untested")} untested, ${rep.rejected.length} rejected`;
    const meta = [`ran ${t(s.ranAt)}`, rep.sessionId ? `session ${esc(rep.sessionId.slice(0, 8))}` : null, rep.durationMinutes ? `${rep.durationMinutes} min` : null, s.stale ? "from an earlier configuration" : null].filter(Boolean).join(" · ");
    if (rep.error !== null) parts.push(`<div class="banners">${bannerHtml([{ cls: "warn", text: `doctor could not run: ${esc(rep.error)}`, fix: hint }])}</div>`);
    else if (n("denied") + n("untested") + rep.rejected.length === 0) parts.push(`<div class="banners">${bannerHtml([{ cls: "ok", text: `all ${n("allowed")} commands allowed`, fix: "" }])}</div>`);
    parts.push(`<div class="card" style="padding:12px 16px"><b>${esc(counts)}</b><div class="muted" style="margin-top:4px">${meta}</div></div>`);
    const sec = (title, sub, body) => body ? `<div class="sec"><div class="sec-h"><h3>${title}</h3><span>${sub}</span></div><div class="card">${body}</div></div>` : "";
    const plural = (k) => `${k} command${k === 1 ? "" : "s"}`;
    const u = s.unique;
    parts.push(sec("Add to .foreman/settings.json allow", "one line per missing rule; Copy puts it on the clipboard",
      u.allow.length ? `<div class="rules">${u.allow.map((x) => `<span class="mono">"${esc(x.rule)}"</span><span class="n">${plural(x.commands)}</span><button type="button" data-copy="${esc(JSON.stringify(x.rule))}">Copy</button>`).join("")}</div>` : ""));
    parts.push(sec("Denied by a deny rule", "a deny rule wins; an allow line cannot help",
      u.deny.length ? `<div class="rules">${u.deny.map((x) => `<span class="mono">${esc(x.rule)}</span><span class="n">${plural(x.commands)}</span><span></span>`).join("")}</div>` : ""));
    parts.push(sec("Refused by Claude Code itself", "an allow rule matches, yet the command was denied",
      u.covered.length ? `<div class="cmds">${u.covered.map((g) => `<div class="cmd"><b>${esc(g.reason)}</b><span class="muted src">${plural(g.commands)}</span>${g.examples.map((e) => `<div class="adv mono">${esc(e)}</div>`).join("")}</div>`).join("")}</div>` : ""));
    const cmdRows = (rows, extra) => rows.length ? `<div class="cmds">${rows.map((x) => `<div class="cmd"><span class="mono">${esc(oneLine(x.command))}</span><span class="muted src">${esc(x.source)}</span>${extra(x)}</div>`).join("")}</div>` : "";
    parts.push(sec("Denied", "each command, where it came from, and what to do", cmdRows(rep.results.filter((x) => x.verdict === "denied"), (x) => x.advice.map((a) => `<div class="adv">${esc(a)}</div>`).join(""))));
    parts.push(sec("Untested", "the probe session never ran these; nothing is known", cmdRows(rep.results.filter((x) => x.verdict === "untested"), () => "")));
    parts.push(sec("Rejected", "not sent to the session", cmdRows(rep.rejected, (x) => `<div class="adv">${esc(x.reason)}</div>`)));
    parts.push(sec("Unexpected", "commands the session ran that were not on its list", rep.unexpected.length ? `<div class="cmds">${rep.unexpected.map((c) => `<div class="cmd"><span class="mono">${esc(oneLine(c))}</span></div>`).join("")}</div>` : ""));
    $("doctorBody").innerHTML = parts.join("");
    for (const b of $("doctorBody").querySelectorAll("[data-copy]")) b.onclick = () => navigator.clipboard.writeText(JSON.parse(b.dataset.copy)).then(() => toast("copied"), () => toast("could not copy", true));
  }
```

Check `r.name` exists on the status report: `grep -n '"name"\|name:' src/status.ts`. If the instance name field is called something else (e.g. `instance`), use that; if absent, drop the `-p` form and keep `foreman doctor`.

- [ ] **Step 5: Refetch when a run lands**

In the poll loop, after the `if (tab === "session" …) loadSessions();` line add:

```js
    if (tab === "doctor" && `${r.doctor?.hash}|${r.doctor?.ranAt}` !== doctorKey) loadDoctor();
```

- [ ] **Step 6: Build and lint**

Run: `pnpm lint && pnpm typecheck && pnpm test && pnpm build`
Expected: green; `dist/web.html` updated.

- [ ] **Step 7: Commit**

```bash
git add src/web.html
git commit -m "feat(web): Doctor tab with the full report; the doctor bar links to it

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 6: Live check against mc-v2

**Files:** none.

- [ ] **Step 1: Rebuild and restart the daemon**

```bash
pnpm build
foreman -p mc-v2 stop
foreman -p mc-v2 start
```

Expected: the daemon starts; within a minute or two its logs show `doctor started` then `doctor finished` (`tail -f ~/.foreman/mc-v2/logs/foreman.log`). Note: a restart does not rerun the doctor when the hash is unchanged; if `~/.foreman/mc-v2/doctor/report.json` does not appear, add a trailing newline to mc-v2's `.foreman/settings.json` to change the hash, then remove it after.

- [ ] **Step 2: Open the page**

Open the mc-v2 status URL (`foreman -p mc-v2 status` prints it). Confirm:
- the Doctor nav entry is present and `#doctor` shows the report;
- the counts on the Doctor tab equal the counts in the red bar (if any);
- clicking the bar lands on the Doctor tab;
- Copy on an allow line puts `Bash(...)` on the clipboard;
- a hard reload on `#doctor` stays on the tab.

- [ ] **Step 3: Report**

Note any mismatch between the bar and the tab, and whether the file exists at `~/.foreman/mc-v2/doctor/report.json`. Do not commit mc-v2's `.foreman/` edits.
