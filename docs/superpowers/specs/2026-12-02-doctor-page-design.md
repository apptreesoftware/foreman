# Doctor page — design

Date: 2026-12-02
Status: approved by the owner 2026-12-02
Follows: `2026-12-01-foreman-doctor-design.md` (the doctor itself)

## Problem

The daemon runs `foreman doctor` in the background and the status page shows one red bar:
"doctor: 3 denied, 2 untested, 1 rejected — a builder will block on these", with the hint to run
the CLI. The daemon keeps only those counts (`DoctorState` in `state.json`). To learn *which*
commands, *why*, and *which allow lines to add*, the owner has to open a terminal and run the
doctor again by hand, which costs a second probe session and may report a different run.

## Outcome

The bar is a link. It opens a Doctor tab on the status page that shows the daemon's last report
in full: the distinct rules to add first, then every command with its verdict, source and advice.
The tab is also in the left nav, so a clean, pending or failed run is inspectable without the bar.

## Decisions

| Question | Decision |
|---|---|
| Page content | Rolled-up rules first (what `doctor --unique` prints), then the per-command sections (what plain `doctor` prints). |
| Navigation | The bar links to `#doctor`; a Doctor entry sits in the left nav after Session. |
| Where the report lives | `~/.foreman/<name>/doctor/report.json`, written by the daemon's scheduler when it accepts a result. State.json keeps only the counts, as today. |
| Manual runs | A terminal `foreman doctor` does not write the file. The tab and the bar always describe the same daemon run. |
| Stale report | The file carries the configuration hash. When it differs from `state.doctor.hash` the page labels it "from an earlier configuration". |
| Run in progress | The tab says "running since <time>" and shows the previous report below, labelled stale if its hash differs. |
| Failed run | The error line and any rejected commands, as `renderReport` prints them. |
| No run yet / unreadable file | "No doctor run yet" plus the CLI hint. Never an error page. |
| Rules computation | Server-side, by `uniqueRules`, in the `/api/doctor` response. The page does not reimplement rule matching. |
| Out of scope | Writing allow lines into `.foreman/settings.json` from the page; manual runs populating the page; keeping a history of runs. |

## Data

`src/doctor.ts` gains:

- `doctorReportPath(stateDir)` → `<stateDir>/doctor/report.json`.
- `writeDoctorReport(stateDir, { hash, ranAt, report })` — `mkdirSync` the dir, write JSON.
- `readDoctorReport(stateDir)` → `{ hash, ranAt, report } | null` — null on missing, unparsable
  or schema-invalid file. Validated with a zod `DoctorReportFileSchema` in `state-file.ts`
  (`DoctorReport` fields: `sessionId`, `durationMinutes`, `costUsd`, `turns?`, `results`,
  `rejected`, `unexpected`, `error`, `interrupted`, `passes`, `allow`, `deny`).

`scheduleDoctor` takes an optional `save?: (r: DoctorReport, ranAt: string) => void`, called
right after the successful `state.patch`, never on an interrupted, superseded or thrown run.
Absent, behaviour is today's (existing tests unchanged). `loop.ts` passes a `save` that calls
`writeDoctorReport(stateDir, …)`.

## Route

`GET /api/doctor` on `WebDeps.doctor: () => DoctorPage`, where

```ts
interface DoctorPage {
  /** From state.json: the hash the daemon expects and whether a run is pending. */
  current: DoctorState | null;
  /** The saved file, or null. */
  saved: { hash: string; ranAt: string; report: DoctorReport; unique: UniqueRules } | null;
}
```

The daemon wires `doctor: () => ({ current: state.get().doctor, saved: … })`, computing
`unique` with `uniqueRules(report)` on read. Same Host / Basic-auth guard as every route. The
page fetches it when the tab opens and whenever a status poll shows `doctor.ranAt` or
`doctor.hash` changed.

## Page

`src/web.html`: `TABS` gains `"doctor"`; a nav link with a stethoscope-ish icon; a
`<section data-tab="doctor">`. `bannerRows` wraps the doctor rows' text in
`<a href="#doctor">…</a>`. `renderDoctor(d)` builds, in order:

1. Status line: pending ("running since …"), error, clean, or counts + session + duration; stale
   label when `saved.hash !== current.hash`.
2. Card "Add to .foreman/settings.json allow": one row per `unique.allow` entry, `"Bash(x:*)"` in
   mono, count, a Copy button (`navigator.clipboard.writeText`).
3. Card "Denied by a deny rule": `unique.deny`.
4. Card "Refused by Claude Code itself": `unique.covered`, reason, count, example commands.
5. Per-command cards: denied (command, source, `adviceFor` lines), untested, rejected (reason),
   unexpected. Advice comes from the server: `saved.report.results` entries gain an `advice:
   string[]` in the route response via the exported `adviceFor` (export it; it is private today).

Empty sections are omitted. Commands render through `esc`, one line, collapsed whitespace.

## Tests

- `doctor.test.ts`: `writeDoctorReport`/`readDoctorReport` round-trip; unreadable and
  schema-invalid files read as null; `scheduleDoctor` calls `save` on success only.
- `web.test.ts`: `/api/doctor` serves the deps' value and refuses a foreign Host.
- Live: rebuild, restart mc-v2, open the tab, confirm the bar links and the counts match.
