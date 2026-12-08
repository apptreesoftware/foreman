/**
 * What `init` writes into a new repository's `.foreman/` beyond config and settings: the house
 * rules every repository ends up needing, and an `after-session` hook that stops what a session
 * left running. Waiting on a long command is the base ground rules' job (`roles/ground-rules.md`),
 * not a house rule. Generic by rule (`CLAUDE.md`): no product, package-manager or browser names.
 * Each came out of a blocked session on a served repository (the MC v2 blocker audit, 2026-12-07).
 *
 * Shell bodies avoid backticks, and the one shell `${…}` is escaped.
 */

export const RULES = `<!-- Appended to every role prompt as "House rules". Say how to run, test and start this
repository, which accounts and URLs a validator uses, and any rule a reviewer must check.
The paragraphs below are defaults from foreman init; edit or delete any of them. Fill in the
ones that end in a comment before the first session. -->

**Background processes.** Start servers, test clients and browsers from your own worktree, never
from the clone or another worktree. The \`after-session\` hook stops every process whose working
directory is inside this worktree when the session ends, so leave them; nothing you start
outlives the session.

**Flaky checks.** Re-run a failing test case once on its own. If it passes and it is not a
permission check, record it as a one-off with both results and do not block on it; if it fails
again, it is a failure. Permission checks are never waived this way. Never write a test that
needs a known bug to happen: assert the correct behaviour, or accept either outcome and name the
bug.

**Test accounts.** <!-- Name the test users sessions log in as, and keep them separate from the
accounts you test with by hand: many platforms allow one session per user, so an agent's login
signs yours out. Create the users that lack each permission before the phase that tests it, or
every "cannot see it" check ends "not provable". -->

**Credentials.** <!-- Name each gitignored file a command needs (.env, a passwords file). A
worktree is a fresh checkout and has none of them: copy each one in the \`setup\` command in
.foreman/config.json (it runs inside the worktree, e.g. \`cp ../../.env .env\`), and say here
which flag points a command at it. -->
`;

export const AFTER_SESSION = `#!/bin/sh
# Stop every process the session left running inside its worktree: servers, test clients,
# browsers (foreman init). Sessions may not kill processes themselves, and a leftover keeps a
# port, a login or a lock that the next session trips over. Runs after every dispatch and again
# before the next one on the same worktree. Processes started anywhere else are left alone.
# Never fails: a non-zero exit is only logged, and a sweep that finds nothing is normal.
set -u
WT=\${FOREMAN_WORKTREE:-}
[ -n "$WT" ] && [ -d "$WT" ] || exit 0
command -v lsof >/dev/null 2>&1 || { echo "after-session: no lsof, nothing stopped"; exit 0; }
WT=$(cd "$WT" && pwd -P)
self=$$
# lsof runs from / so the sweep's own pipeline is not inside the worktree.
pids=$(cd / && lsof -a -d cwd -Fpcn 2>/dev/null | awk -v wt="$WT" -v self="$self" '
  /^p/ { pid = substr($0, 2) }
  /^c/ { cmd = substr($0, 2) }
  /^n/ {
    path = substr($0, 2)
    if ((path == wt || index(path, wt "/") == 1) && pid != self && cmd != "claude") print pid
  }')
[ -n "$pids" ] || exit 0
for pid in $pids; do
  pkill -TERM -P "$pid" 2>/dev/null
  kill -TERM "$pid" 2>/dev/null && echo "after-session: stopped $pid ($(ps -o comm= -p "$pid" 2>/dev/null))"
done
sleep 3
for pid in $pids; do
  kill -0 "$pid" 2>/dev/null && kill -KILL "$pid" 2>/dev/null && echo "after-session: killed $pid"
done
exit 0
`;
