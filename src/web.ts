import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import { type AddressInfo, isIP } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import type { WebAuth } from "./config.ts";
import type { DoctorPage } from "./doctor.ts";
import { FEED_LIMIT_DEFAULT, type FeedEntry, isSessionId } from "./feed.ts";
import { log } from "./log.ts";
import type { NextReport } from "./next.ts";
import { parseRange, type SessionHistory, type SessionRange } from "./session-history.ts";
import {
  CapSchema,
  type EffortChoice,
  EffortChoiceSchema,
  MODEL_DEFAULT,
  ModelSchema,
  type NeedsYouItem,
  type OwnerAction,
  OwnerActionSchema,
  type OwnerItem,
  type TaskModelChoice,
  TaskModelChoiceSchema,
} from "./state-file.ts";
import type { StatusReport } from "./status.ts";
import type { PickerTask } from "./task-model.ts";
import { type ThemeName, ThemeSchema } from "./theme.ts";

export type WebCommand = "stop" | "abort" | "go";

export interface WebDeps {
  port: number;
  /**
   * HTTP Basic credentials. Set, every route demands them and the Host check is dropped, so a
   * tunnel can reach the page; absent, the page stays localhost-only (spec §7).
   */
  auth?: WebAuth;
  /**
   * Extra names the page answers to (hostnames or IP literals). Each is an accepted Host at the
   * page's port; IP literals are also listened on next to 127.0.0.1. Absent, localhost only.
   */
  hosts?: string[];
  status: () => StatusReport;
  next: () => Promise<NextReport>;
  act: (cmd: WebCommand) => Promise<string>;
  feed: (sessionId: string, limit: number) => FeedEntry[];
  /** Applies an owner label gate; only ever called for an epic `ownerItems` currently offers. */
  owner: (epic: number, action: OwnerAction) => Promise<string>;
  /** The epics the page may act on, as of the last tick. */
  ownerItems: () => OwnerItem[];
  /** The non-epic issues waiting on the owner, as of the last tick; also the unblock allowlist. */
  needsYouItems: () => NeedsYouItem[];
  /** Clears `blocked` and moves the issue back to Ready; only called for a listed blocked issue. */
  unblock: (issue: number) => Promise<string>;
  /** Sets the model the next dispatch uses; the name has already passed `ModelSchema`. */
  setModel: (model: string) => Promise<string>;
  /** Spend and sessions from `sessions.log` over a range already checked by `parseRange`. */
  sessions: (range: SessionRange) => SessionHistory;
  /** The daemon's last doctor run in full, for the Doctor tab; read from disk on each call. */
  doctor: () => DoctorPage;
  /** Saves the page's color theme for this instance; the name has already passed `ThemeSchema`. */
  setTheme: (theme: ThemeName) => Promise<string>;
  /** Sets the daily session cap the next tick enforces; null clears the override. */
  setCap: (maxSessionsPerDay: number | null) => Promise<string>;
  /** Drops the cached project board and wakes the loop, so the page shows the board as it is now. */
  refresh: () => Promise<string>;
  /** Every open issue the Board tab lists, as of the last tick; the model/effort allowlist. */
  pickerTasks: () => PickerTask[];
  /** Swaps the issue's `model:<name>` label; only called for an issue `pickerTasks` lists. */
  setTaskModel: (issue: number, model: TaskModelChoice) => Promise<string>;
  /** The repo's configured `models`; the task-model allowlist beyond `MODEL_DEFAULT`. */
  modelChoices: () => string[];
  /** Swaps the issue's `effort:<level>` label; only called for an issue `pickerTasks` lists. */
  setTaskEffort: (issue: number, effort: EffortChoice) => Promise<string>;
  /** Page HTML; defaults to src/web.html. Injectable for tests. */
  html?: string;
}

/** An entry as a browser writes it in `Host`: an IPv6 literal goes in brackets. */
function hostForm(entry: string): string {
  return isIP(entry) === 6 ? `[${entry}]` : entry;
}

/**
 * Whether `Host` names this page: loopback, or one of `hosts`, at exactly this port. The DNS
 * rebinding guard (spec §7): a hostile page's requests carry the hostile page's name.
 */
export function isLocalHost(
  hostHeader: string | undefined,
  port: number,
  hosts: string[] = [],
): boolean {
  if (!hostHeader) return false;
  const got = hostHeader.toLowerCase();
  return ["127.0.0.1", "localhost", ...hosts].some(
    (h) => got === `${hostForm(h).toLowerCase()}:${port}`,
  );
}

/** Where the page listens: 127.0.0.1 always, then each IP literal in `hosts`, once each. */
export function listenAddresses(hosts: string[] | undefined): string[] {
  const ips = (hosts ?? []).filter((h) => isIP(h) !== 0);
  return [...new Set(["127.0.0.1", ...ips])];
}

/** The `Authorization` value a client sends for these credentials; what `ctl` uses too. */
export function basicAuthorization(auth: WebAuth): string {
  return `Basic ${Buffer.from(`${auth.user}:${auth.password}`).toString("base64")}`;
}

/** Constant-time on the encoded header, so neither a length nor a prefix leaks by timing. */
function authorized(header: string | undefined, auth: WebAuth): boolean {
  if (!header) return false;
  const want = Buffer.from(basicAuthorization(auth));
  const got = Buffer.from(header);
  return want.length === got.length && timingSafeEqual(want, got);
}

const OwnerRequestSchema = z.object({
  epic: z.number().int().positive(),
  action: OwnerActionSchema,
});

const UnblockRequestSchema = z.object({ issue: z.number().int().positive() });

const ModelRequestSchema = z.object({ model: ModelSchema });

// Only the one-click names: the label has to exist in the repo, and `default` removes it.
const TaskModelRequestSchema = z.object({
  issue: z.number().int().positive(),
  model: TaskModelChoiceSchema,
});

// Claude Code's levels are the whole allowlist, so no per-repo list is needed here.
const TaskEffortRequestSchema = z.object({
  issue: z.number().int().positive(),
  effort: EffortChoiceSchema,
});

// `null` is the clear-the-override case; everything else must be a sane session count, so a
// fat-fingered 100000 cannot quietly uncap the Mac's daily spend.
const CapRequestSchema = z.object({ maxSessionsPerDay: CapSchema.nullable() });

const ThemeRequestSchema = z.object({ theme: ThemeSchema });

/** Reads a small JSON body; anything unparsable (or over 8 KB) resolves to null. */
async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 8192) return null;
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

function send(res: http.ServerResponse, code: number, body: string, type: string): void {
  res.writeHead(code, {
    "content-type": type,
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}
const json = (res: http.ServerResponse, code: number, v: unknown) =>
  send(res, code, JSON.stringify(v), "application/json; charset=utf-8");

export function createWebServer(d: WebDeps): http.Server {
  const html = d.html ?? readFileSync(join(import.meta.dirname, "web.html"), "utf8");
  const server = http.createServer(async (req, res) => {
    const bound = (server.address() as AddressInfo | null)?.port ?? d.port;
    const u = new URL(req.url ?? "/", "http://localhost");
    const url = u.pathname;
    try {
      if (d.auth) {
        // Credentials replace the Host check: a rebinding page never carries them, because the
        // browser caches Basic credentials per origin and the attacker's origin is not this one.
        if (!authorized(req.headers.authorization, d.auth)) {
          res.setHeader("www-authenticate", 'Basic realm="foreman"');
          return json(res, 401, { ok: false, error: "unauthorized" });
        }
      } else if (!isLocalHost(req.headers.host, bound, d.hosts)) {
        // Spec §7: every route is localhost-only, not just the POST actions.
        return json(res, 403, { ok: false, error: "localhost only" });
      }
      if (req.method === "GET" && url === "/")
        return send(res, 200, html, "text/html; charset=utf-8");
      if (req.method === "GET" && url === "/api/status") return json(res, 200, d.status());
      if (req.method === "GET" && url === "/api/next") return json(res, 200, await d.next());
      if (req.method === "GET" && url === "/api/feed") {
        const session = u.searchParams.get("session") ?? "";
        if (!isSessionId(session)) return json(res, 400, { ok: false, error: "bad session id" });
        const limit =
          Number(u.searchParams.get("limit") ?? FEED_LIMIT_DEFAULT) || FEED_LIMIT_DEFAULT;
        return json(res, 200, { session, entries: d.feed(session, limit) });
      }
      if (req.method === "GET" && url === "/api/sessions") {
        const range = parseRange(u.searchParams.get("from"), u.searchParams.get("to"));
        if (!range) return json(res, 400, { ok: false, error: "bad range" });
        return json(res, 200, d.sessions(range));
      }
      if (req.method === "GET" && url === "/api/doctor") return json(res, 200, d.doctor());
      if (url === "/api/owner") {
        if (req.method !== "POST") return json(res, 405, { ok: false, error: "POST only" });
        const parsed = OwnerRequestSchema.safeParse(await readJson(req));
        if (!parsed.success) return json(res, 400, { ok: false, error: "bad request" });
        const { epic, action } = parsed.data;
        // The board is the allowlist: an epic the page is not offering, or an action it is not
        // offering for that epic, is refused rather than written to GitHub.
        const item = d.ownerItems().find((i) => i.epic === epic);
        if (!item?.actions.includes(action))
          return json(res, 400, { ok: false, error: `#${epic} does not offer ${action}` });
        return json(res, 200, { ok: true, message: await d.owner(epic, action) });
      }
      if (url === "/api/unblock") {
        if (req.method !== "POST") return json(res, 405, { ok: false, error: "POST only" });
        const parsed = UnblockRequestSchema.safeParse(await readJson(req));
        if (!parsed.success) return json(res, 400, { ok: false, error: "bad request" });
        const { issue } = parsed.data;
        // Same allowlist pattern as /api/owner: the board is the list of issues the page is
        // offering an Unblock for, so nothing else reaches GitHub.
        const item = d.needsYouItems().find((i) => i.issue === issue);
        if (!item?.labels.includes("blocked"))
          return json(res, 400, { ok: false, error: `#${issue} is not blocked` });
        return json(res, 200, { ok: true, message: await d.unblock(issue) });
      }
      if (url === "/api/model") {
        if (req.method !== "POST") return json(res, 405, { ok: false, error: "POST only" });
        const parsed = ModelRequestSchema.safeParse(await readJson(req));
        // A model name reaches `claude` as argv, so anything that is not a plain name — a flag,
        // a path, an empty string — is refused here rather than passed through.
        if (!parsed.success) return json(res, 400, { ok: false, error: "bad model name" });
        return json(res, 200, { ok: true, message: await d.setModel(parsed.data.model) });
      }
      if (url === "/api/task-model") {
        if (req.method !== "POST") return json(res, 405, { ok: false, error: "POST only" });
        const parsed = TaskModelRequestSchema.safeParse(await readJson(req));
        if (!parsed.success) return json(res, 400, { ok: false, error: "bad request" });
        const { issue, model } = parsed.data;
        // Same allowlist pattern as /api/owner: only a task the board lists under a phase.
        if (!d.pickerTasks().some((t) => t.issue === issue))
          return json(res, 400, { ok: false, error: `#${issue} is not a task on the board` });
        // TaskModelChoiceSchema now accepts any well-formed name; the repo's configured models
        // are the actual allowlist, checked here so a typo'd model does not reach a label.
        if (model !== MODEL_DEFAULT && !d.modelChoices().includes(model))
          return json(res, 400, { ok: false, error: "model not offered" });
        return json(res, 200, { ok: true, message: await d.setTaskModel(issue, model) });
      }
      if (url === "/api/task-effort") {
        if (req.method !== "POST") return json(res, 405, { ok: false, error: "POST only" });
        const parsed = TaskEffortRequestSchema.safeParse(await readJson(req));
        // An effort reaches `claude` as argv, so only Claude Code's own levels get past here.
        if (!parsed.success) return json(res, 400, { ok: false, error: "bad request" });
        const { issue, effort } = parsed.data;
        if (!d.pickerTasks().some((t) => t.issue === issue))
          return json(res, 400, { ok: false, error: `#${issue} is not a task on the board` });
        return json(res, 200, { ok: true, message: await d.setTaskEffort(issue, effort) });
      }
      if (url === "/api/theme") {
        if (req.method !== "POST") return json(res, 405, { ok: false, error: "POST only" });
        const parsed = ThemeRequestSchema.safeParse(await readJson(req));
        if (!parsed.success) return json(res, 400, { ok: false, error: "bad theme" });
        return json(res, 200, { ok: true, message: await d.setTheme(parsed.data.theme) });
      }
      if (url === "/api/cap") {
        if (req.method !== "POST") return json(res, 405, { ok: false, error: "POST only" });
        const parsed = CapRequestSchema.safeParse(await readJson(req));
        if (!parsed.success) return json(res, 400, { ok: false, error: "bad cap" });
        return json(res, 200, { ok: true, message: await d.setCap(parsed.data.maxSessionsPerDay) });
      }
      if (url === "/api/refresh") {
        // No body and no allowlist: the button only re-reads GitHub and wakes the loop, so there
        // is nothing to validate and nothing it can write.
        if (req.method !== "POST") return json(res, 405, { ok: false, error: "POST only" });
        return json(res, 200, { ok: true, message: await d.refresh() });
      }
      const m = /^\/api\/(stop|abort|go)$/.exec(url);
      if (m) {
        if (req.method !== "POST") return json(res, 405, { ok: false, error: "POST only" });
        const cmd = m[1] as WebCommand;
        return json(res, 200, { ok: true, message: await d.act(cmd) });
      }
      return json(res, 404, { ok: false, error: "not found" });
    } catch (err) {
      return json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
  return server;
}

/** Listens on one address; a failure is a warning, not a failure, and resolves null. */
function listenOn(d: WebDeps, port: number, address: string): Promise<http.Server | null> {
  return new Promise((resolve) => {
    const server = createWebServer(d);
    server.once("error", (err: NodeJS.ErrnoException) => {
      log("warn", "web page not started", { port, address, error: err.code ?? err.message });
      resolve(null);
    });
    server.listen(port, address, () => {
      const bound = (server.address() as AddressInfo).port;
      log("info", "web page listening", { url: `http://${hostForm(address)}:${bound}` });
      resolve(server);
    });
  });
}

/**
 * Listens on 127.0.0.1:<port>, then on each IP literal in `hosts` at the same port. A busy port
 * or an address this Mac does not hold (its interface is down) is a warning, not a failure; the
 * extra addresses are only tried once loopback is up. Closing the returned server closes them all.
 */
export async function startWebServer(d: WebDeps): Promise<http.Server | null> {
  const [loopback, ...extra] = listenAddresses(d.hosts);
  const server = await listenOn(d, d.port, loopback ?? "127.0.0.1");
  if (!server) return null;
  const port = (server.address() as AddressInfo).port;
  const others = (await Promise.all(extra.map((a) => listenOn(d, port, a)))).filter(
    (s): s is http.Server => s !== null,
  );
  server.once("close", () => {
    for (const s of others) s.close();
  });
  return server;
}
