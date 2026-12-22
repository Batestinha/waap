# Changing plugins while a bot stays connected

Set `PLUGIN_RUNTIME_WORKERS=1` in the account's environment file to opt in on its
next core rollout. The Compose bot and standalone worker services both accept the
setting. The default is `0`, which retains the existing restart behavior. Plan
for one normal container recreation when enabling or disabling the feature.
Use the normal release procedure for the installation. Keep the console and
account images on compatible versions. Check which accounts your release tool
recreates before rollout. A coordinated core release may restart every running
account even when only one account opts into workers.

Start with a single test account and allow memory for the supervisor and two
worker processes during replacement.
By default each supervisor and worker can open up to four Prisma connections.
Budget twelve per bot during a swap, plus DBOS, transport and console connections.
An explicit `connection_limit` on the database URL applies per process.
The installed inventory is shared. A
change also reaches other accounts, and older consumers can still restart.
The console keeps the restart warning while any reported running consumer
uses the legacy path. A stopped consumer loads the current inventory on startup.

## What changes during activation

The account process owns the WhatsApp connection, send pacing, message admission
and archive writes, the public HTTP listener and the DBOS executor. A forked
Node process loads the plugin graph, commands, hooks, service registries and job
handlers. This is process isolation for replacement. Code still has the bot's
OS permissions and database access. Install only packages you trust.

Installation, update, changes to verification or trust, removal and forced
reload use the existing global revision. The grace period and crew ordering
still apply. Each running consumer prepares its own replacement. The account
keeps accepting messages while the new process verifies and imports packages.
A candidate has up to two minutes to prepare.

At handover, new dispatches wait in arrival order, up to 1,024 requests.
In-flight handlers have four seconds to drain within a five-second handover
budget. The supervisor fences the outgoing worker's transport calls and
checks the account identity again. A candidate may read identity and status
and reconcile provider-owned receipts at this point. It cannot send messages.
The activation transaction checks revision, inventory fingerprint and owner.
After commit, queued work runs against the new process. The previous process
gets a shutdown signal. Its drain receipt is closed only after the parent
observes exit and outstanding transport calls settle. A purge still needs the
existing removal checks and any account-specific cleanup receipts.

The supervisor retains DBOS waits and signal delivery. When a wait crosses
a handover, the replacement replays recorded step results to resume the
function. Preserve the order and names of existing steps and use the SDK's
idempotency keys for sends. A handler with open runs cannot disappear during a
swap. Let those runs finish or use the plugin's cancellation procedure.
Keep startup hooks idempotent. Effects in external services or plugin databases
cannot be rolled back by switching processes.

## Monitoring and recovery

- Check the **Plugins** page for the requested and active versions. The activation
  panel reports a pending revision or the last failed attempt. Use **Retry
  activation** after correcting a failure. This requests a new revision across
  all accounts and requires the runtime management permission.
- During a canary, compare the account container ID and start time, the main
  process and the WhatsApp connection before and after a reload. Only the
  plugin worker PID and generation should change. Check `/health`, `/ready`,
  the authenticated runtime status and the worker activation log. Verify a
  command, a job and a paused durable run. Check for duplicate sends.
- If validation or drain fails, the old worker resumes and retries back off.
  A newer revision can supersede a failed one. A crashed worker is replaced
  within the same account process. Inspect uncertain deliveries in the
  transport review queue before attempting any manual resend.
- Changes to data versions, SQLite declarations or SQL files, and arbitrary
  update hooks need a coordinated offline upgrade while workers could still
  use old data. The installer holds the update before running these changes.
  Drain every affected consumer and check its exit receipt before migrating.
  A missing receipt needs investigation. Do not clear it based on age.
- To roll back the runtime feature, set `PLUGIN_RUNTIME_WORKERS=0` and recreate
  the affected service under normal restart controls. Check the installed
  inventory first. The switch leaves installed package versions unchanged.

## Offline verification

Use a disposable PostgreSQL application database initialized with the WAAP
schema, a separate disposable DBOS database and test Redis. Set
`DATABASE_URL`, `DBOS_SYSTEM_DATABASE_URL`, `REDIS_URL` and `DURABLE_TEST=1`.
Run `PLUGIN_WORKER_TEST=1 npx vitest run --maxWorkers=1 tests/pluginWorker.integration.test.ts`. The test writes global installation records
and must never use a real installation. It uses a fake WhatsApp transport,
loads real test packages, exercises rollback and queueing, resumes a waiting
workflow, checks removal receipts and forces a worker crash. It checks PostgreSQL for retained connections
after repeated reloads and the crash. Run
`npx vitest run tests/platform/plugins/pluginWorker.test.ts` for the
in-memory drain and loopback HTTP tests.
