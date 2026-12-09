import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../config.ts";
import { Controller, Mutex } from "../control.ts";
import { acquireDaemonLock, isForemanDaemon, LOCK_FILENAME, lockRefusal } from "../daemon-lock.ts";
import { describeDoctorPage, readDoctorReport } from "../doctor.ts";
import { clashCheck, endpointClashes, otherEndpoints } from "../endpoint.ts";
import { realExec } from "../exec.ts";
import { readFeed } from "../feed.ts";
import { GitHub } from "../github.ts";
import { fileHookLog } from "../hooks.ts";
import { type Instance, listInstances, repoDirOfInstance } from "../instance.ts";
import { launchdInstalled } from "../launchd-status.ts";
import { log } from "../log.ts";
import { buildSnapshot, ensureLogin, realCtx, runForever, runOnce } from "../loop.ts";
import { applyUnblock, applyUnblockToBoard } from "../needs-you.ts";
import { describeNext } from "../next.ts";
import { applyOwnerAction, applyOwnerActionToBoard } from "../owner.ts";
import { pidAlive } from "../pid-alive.ts";
import { checkEnv, preflight } from "../preflight.ts";
import { loadRepoConfigSafe, resolveTargetBranch } from "../repo-config.ts";
import { boardTitles, describeSessionHistory } from "../session-history.ts";
import { readSessions } from "../sessions.ts";
import { initialState, MODEL_DEFAULT, readState, StateStore } from "../state-file.ts";
import { describeStatus } from "../status.ts";
import { applyTaskEffort, applyTaskEffortToBoard } from "../task-effort.ts";
import { applyTaskModel, applyTaskModelToBoard, pickerTasks } from "../task-model.ts";
import { pickTheme, type ThemeName } from "../theme.ts";
import { startWebServer } from "../web.ts";
import { launchdLabel } from "./launchd.ts";

export async function runDaemon(
  instance: Instance,
  o: { once: boolean; dryRun: boolean },
): Promise<never> {
  const bad = checkEnv(process.env);
  if (bad) {
    process.stderr.write(
      `foreman: ${bad} is set. Unset it; the foreman only runs on subscription auth.\n`,
    );
    process.exit(2);
  }

  const STATE_DIR = instance.dir;
  const cfg = loadConfig(instance.configPath);
  // Every tick reads the board; without one there is nothing to run, and `init` is what makes it.
  if (cfg.project === undefined) {
    process.stderr.write(`foreman: project is not set; run foreman -p ${instance.name} init\n`);
    process.exit(2);
  }
  // One daemon per instance. Two each resume the other's open claims and start a second builder
  // in the same worktree (issue #22: launchd's daemon and one from `foreman start` on 2026-12-01).
  // Taken before anything touches the clone, so a refused copy that launchd restarts every
  // minute does not pull the shared clone each time.
  // A live pid that is not a foreman daemon is a reused pid, and its lock is stale.
  const daemonLock =
    o.once && o.dryRun
      ? null
      : acquireDaemonLock(STATE_DIR, process.pid, pidAlive, isForemanDaemon);
  if (daemonLock && !daemonLock.ok) {
    process.stderr.write(
      `${lockRefusal(instance.name, daemonLock.holder, join(STATE_DIR, LOCK_FILENAME), daemonLock.takingOver)}\n`,
    );
    process.exit(2);
  }
  if (daemonLock?.ok) process.on("exit", () => daemonLock.release());
  // Spec §4.4: the launchd wrapper this daemon replaced pulled the clone before starting, and
  // nothing else updates it — `config.json` is read once per process from `repoDir` and the hooks
  // resolve under it, so without this a merged PR that changes either takes effect only after a
  // manual pull. Best-effort and never fatal: an offline Mac, a dirty clone or a diverged branch
  // all mean "carry on with the clone as it is". Skipped for `--once`, which must not touch the
  // working tree an operator is debugging in.
  if (!o.once) {
    const pull = await realExec("git", ["-C", cfg.repoDir, "pull", "--ff-only"]);
    if (pull.code !== 0)
      log("warn", "repo pull failed; continuing with the clone as it is", {
        stderr: pull.stderr.trim().slice(-500),
      });
  }

  // The daemon, unlike ctl, refuses to run on a repo config it cannot read: it would otherwise
  // work the repository by a different process than the repository asked for. launchd restarts it
  // every 60 s, so the line has to name the file — `foreman.err.log` is all the operator gets.
  const { config: repo, error: repoError } = loadRepoConfigSafe(cfg.repoDir);
  if (repoError) {
    process.stderr.write(`foreman: ${repoError}\n`);
    process.exit(2);
  }
  // Two applications behind one address or one port cannot both be reached, and each instance's
  // sessions would find the other's. The daemon keeps running and holds only the roles that need
  // the endpoint: exiting would loop under the service manager, and a clash one repository
  // introduces would stop a healthy neighbour at its next restart.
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
  const heldByClash = clashCheck(clashes);
  if (heldByClash)
    log("warn", "endpoint clash; holding the roles that need the endpoint", { clashes });
  const once = o.once;
  const dryRun = o.dryRun;
  const hookLog = fileHookLog(STATE_DIR);

  const result = await preflight(cfg, {
    env: process.env,
    exec: realExec,
    stateDir: STATE_DIR,
    now: new Date(),
    repoDir: cfg.repoDir,
    instance: instance.name,
    hookLog,
    targetBranch: repo.targetBranch,
  });
  if (!result.ok) {
    log(once ? "error" : "warn", "preflight failed", { reason: result.reason });
    // A long-running daemon keeps going: runOnce re-checks preflight every tick, and the page
    // stays up so the operator can see why it is idle. --once reports and exits.
    if (once) process.exit(1);
  } else log("info", "preflight ok", { host: cfg.host, once, dryRun, warnings: result.warnings });

  const gh = new GitHub(
    { repo: cfg.repo, owner: cfg.owner, project: cfg.project },
    realExec,
    dryRun,
  );
  // A configured `targetBranch` is used as written, with no gh call. Otherwise, same reasoning as
  // the login block below: a failed, not-yet-authenticated or rate-limited `gh` must not keep the
  // daemon from starting. Nor is a guess safe: the target decides which PRs the snapshot keeps
  // and what `--base` a new one gets. Left empty, `runOnce` retries the lookup each tick and
  // parks with "could not resolve the default branch" until it succeeds.
  let targetBranch = "";
  try {
    targetBranch = await resolveTargetBranch(repo, () => gh.defaultBranch());
  } catch (err) {
    log("warn", "gh default branch unavailable; retrying it each tick", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  if (once) {
    const login = await gh.viewerLogin();
    const ctx = realCtx(
      cfg,
      gh,
      login,
      dryRun,
      STATE_DIR,
      {
        signal: new AbortController().signal,
        stopMode: () => null,
        state: null,
      },
      repo,
      targetBranch,
      instance.name,
      hookLog,
    );
    if (heldByClash) ctx.checkEndpoint = heldByClash;
    await runOnce(ctx);
    process.exit(0);
  }

  // Long-running daemon: a failed or not-yet-authenticated `gh` must not keep it from starting —
  // state.json and the page have to come up so the operator can see why it is idle. Resolve the
  // login best-effort here; ensureLogin() retries it (and mutates ctx.login) each tick until it
  // succeeds. Preflight's `gh auth status` check inside runOnce keeps any write from reaching
  // GitHub while the login is still empty.
  let login = "";
  try {
    login = await gh.viewerLogin();
  } catch (err) {
    log("warn", "gh login unavailable; will retry each tick", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // Long-running daemon: owns state.json, the web page, and the signal handlers.
  const previous = readState(STATE_DIR);
  // Picked once and saved, so it never shifts: the theme the other instances here use least.
  const others = listInstances()
    .filter((i) => i.name !== instance.name)
    .map((i) => readState(i.dir)?.theme ?? null)
    .filter((t): t is ThemeName => t !== null);
  const store = new StateStore(
    STATE_DIR,
    initialState({
      pid: process.pid,
      host: cfg.host,
      configPath: instance.configPath,
      dryRun,
      startedAt: new Date().toISOString(),
      // A restart must not silently revert the owner's overrides back to foreman.json.
      model: previous?.model ?? null,
      maxSessionsPerDay: previous?.maxSessionsPerDay ?? null,
      theme: previous?.theme ?? pickTheme(instance.name, others),
      // A restart during a usage-limit pause must not dispatch straight into the limit.
      pausedUntil: previous?.pausedUntil ?? null,
      pauseReason: previous?.pauseReason ?? null,
      // The last finished doctor result; a run cut short by shutdown (ranAt null) is retried.
      doctor: previous?.doctor?.ranAt ? previous.doctor : null,
      // The Board keeps the last active phase on top across a restart.
      activePhase: previous?.activePhase ?? null,
      prLookup: previous?.prLookup ?? {},
    }),
  );
  // `go` is the owner overruling a usage-limit pause (the limit was raised, or it reset early):
  // clear it before the wake, so the tick that follows dispatches.
  const clearPause = () => {
    if (!store.get().pausedUntil) return;
    store.patch({ pausedUntil: null, pauseReason: null });
    log("info", "usage-limit pause cleared by go");
  };
  const controller = new Controller((mode) => {
    log("info", "operator requested", { mode });
    store.patch({ stopping: { mode, at: new Date().toISOString() } });
  }, clearPause);
  controller.install();
  const lock = new Mutex();
  const ctx = realCtx(
    cfg,
    gh,
    login,
    dryRun,
    STATE_DIR,
    {
      signal: controller.signal,
      stopMode: () => controller.stopMode,
      state: store,
    },
    repo,
    targetBranch,
    instance.name,
    hookLog,
  );
  if (heldByClash) ctx.checkEndpoint = heldByClash;
  const stopFile = join(STATE_DIR, "STOP");
  // Computed once at startup: whether the launchd agent is bootstrapped never changes for the life
  // of this process, so there is no need to re-check it on every status request.
  const launchdIsInstalled = await launchdInstalled(launchdLabel(instance.name));
  const web = await startWebServer({
    port: cfg.webPort,
    auth: cfg.webAuth,
    hosts: cfg.webHosts,
    status: () =>
      describeStatus({
        state: store.get(),
        now: new Date().toISOString(),
        pidAlive: () => true,
        stopPresent: existsSync(stopFile),
        launchdInstalled: launchdIsInstalled,
        sessions: readSessions(STATE_DIR),
        maxSessionsPerDay: cfg.maxSessionsPerDay,
        wallClockMinutes: cfg.wallClockMinutes,
        host: cfg.host,
        stallMinutes: cfg.stallMinutes,
        repo: cfg.repo,
        configModel: cfg.model,
        modelChoices: repo.models,
        instance: instance.name,
      }),
    next: () => lock.run(async () => describeNext(await buildSnapshot(ctx), repo)),
    act: async (cmd) => {
      if (cmd === "go") {
        if (existsSync(stopFile)) unlinkSync(stopFile);
        controller.go();
        return "STOP removed; tick requested";
      }
      writeFileSync(stopFile, "");
      controller.request(cmd);
      return `${cmd} requested; STOP file present`;
    },
    feed: (session, limit) => readFeed(STATE_DIR, session, limit),
    doctor: () => describeDoctorPage(store.get().doctor, readDoctorReport(STATE_DIR)),
    setModel: async (model) => {
      // Read per dispatch by runRole's modelFor(), so a session already running keeps the model it
      // started with and the next one picks this up — no restart.
      const next = model === MODEL_DEFAULT ? null : model;
      store.patch({ model: next });
      log("info", "model set", { model: next, configured: cfg.model });
      return `next session runs ${next ?? cfg.model}`;
    },
    sessions: (range) =>
      describeSessionHistory(readSessions(STATE_DIR), range, boardTitles(store.get().board)),
    setTheme: async (theme) => {
      store.patch({ theme });
      log("info", "theme set", { theme });
      return `theme is now ${theme}`;
    },
    setCap: async (maxSessionsPerDay) => {
      // Read per tick by runOnce's capFor(), so raising it while parked on the cap lets the very
      // next tick run — no restart, and the sleep is cut short so it happens now.
      store.patch({ maxSessionsPerDay });
      log("info", "cap set", { maxSessionsPerDay, configured: cfg.maxSessionsPerDay });
      controller.wake();
      return `cap is now ${maxSessionsPerDay ?? `the configured ${cfg.maxSessionsPerDay}`}`;
    },
    refresh: async () => {
      // Every read carries its own board Status, so there is no cache left to drop; the
      // button's remaining job is to make the tick happen now rather than at the end of the poll
      // interval — including a poll the idle backoff has stretched.
      controller.wake();
      log("info", "project refresh requested");
      return "project re-read; tick requested";
    },
    ownerItems: () => store.get().board?.owner ?? [],
    pickerTasks: () => pickerTasks(store.get().board),
    setTaskModel: async (issue, model) => {
      // The stored task row says which label is on the issue now, so the swap costs at most two
      // label edits and no GitHub read. Read per dispatch by runRole's modelFor(), so it applies
      // to the issue's next session and never to one already running.
      const current = pickerTasks(store.get().board).find((t) => t.issue === issue)?.model ?? null;
      const message = await applyTaskModel(gh, { issue, current }, model);
      log("info", "task model set", { issue, model, was: current });
      const board = store.get().board;
      if (board) store.patch({ board: applyTaskModelToBoard(board, issue, model) });
      return message;
    },
    modelChoices: () => repo.models,
    setTaskEffort: async (issue, effort) => {
      // Same shape as setTaskModel: the stored row names the label on the issue now, and
      // runRole's effortFor() reads the label per dispatch, so a running session keeps its effort.
      const current = pickerTasks(store.get().board).find((t) => t.issue === issue)?.effort ?? null;
      const message = await applyTaskEffort(gh, { issue, current }, effort);
      log("info", "task effort set", { issue, effort, was: current });
      const board = store.get().board;
      if (board) store.patch({ board: applyTaskEffortToBoard(board, issue, effort) });
      return message;
    },
    needsYouItems: () => store.get().board?.needsYou ?? [],
    unblock: async (issue) => {
      // The stored board carries the project item id and the PR the tick already read, so the
      // gate costs label edits, one status write and one comment — no extra GitHub read.
      const item = store.get().board?.needsYou.find((n) => n.issue === issue) ?? null;
      const pr = store.get().board?.issues.find((n) => n.issue === issue)?.pr ?? null;
      const message = await applyUnblock(gh, {
        issue,
        itemId: item?.itemId ?? null,
        host: cfg.host,
        pr,
      });
      log("info", "unblocked", { issue });
      // Same reason as the owner gate: reflect it locally so the button goes now, and wake
      // the loop so the next tick can actually pick the issue up.
      const board = store.get().board;
      if (board) store.patch({ board: applyUnblockToBoard(board, issue) });
      controller.wake();
      return message;
    },
    owner: async (epic, action) => {
      const message = await applyOwnerAction(gh, epic, action);
      log("info", "owner action", { epic, action });
      // The board is only rebuilt by a tick, and a tick that dispatched a session does not return
      // for up to wallClockMinutes, so reflect the gate locally instead of leaving the page
      // offering a button that has already been pressed.
      const board = store.get().board;
      if (board) store.patch({ board: applyOwnerActionToBoard(board, epic, action) });
      // The board is rebuilt per tick, so wake the loop instead of leaving the page stale for a
      // whole poll interval. The tick that follows also acts on the label just written.
      controller.wake();
      return message;
    },
  });

  let crashed = false;
  try {
    await runForever(ctx, {
      sleep: (ms) => controller.sleep(ms),
      lock: (fn) => lock.run(fn),
      iterate: async (c) => {
        await ensureLogin(c);
        return runOnce(c);
      },
    });
  } catch (err) {
    crashed = true;
    log("error", "foreman loop crashed", {
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    // Runs even when runForever throws, so a crashed daemon still leaves state.json consistent
    // (exitedAt set, current/stopping cleared) and closes the web server.
    store.patch({ exitedAt: new Date().toISOString(), stopping: null, current: null });
    web?.close();
  }
  log("info", "foreman exited", { mode: controller.stopMode });
  process.exit(crashed ? 1 : 0);
}
