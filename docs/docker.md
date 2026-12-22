# Docker Runtime

Docker Compose is the required runtime for long-running platform services. To
install WAAP on your own machine, follow the [README](../README.md#quick-start):
`docker compose up -d --build` with the base file is the whole installation.
This page covers the Compose files in depth, development, and the release
boundary of the maintainers' production deployment.

The services:

- `operator-console`: the management console and control plane. With
  `WABP_AUTO_MIGRATE=true` (the base file's default) it applies database
  migrations when it starts.
- `lifecycle-broker`: the only service with the Docker socket. It starts, stops
  and restarts the bot containers whose settings the console wrote, and nothing
  else.
- `bot`: one WhatsApp account runtime per linked account, started through the
  broker with that account's settings (`--profile account-runtime`).
- `postgres`: durable platform state.
- `redis`: BullMQ jobs, plugin ephemeral state, and account group-control cooldown state.
- `migrate`: one-shot Prisma migration helper (`--profile tools`).
- `worker`: optional separate job worker for deployments that do not want jobs embedded in the bot process (`--profile worker`).
- `whatsapp-web-runtime`: the on-demand WhatsApp Web feature runtime (`--profile whatsapp-web-runtime`).
- `backup`: database and volume backups (`--profile backup`).

## Compose files

| File | Use |
| --- | --- |
| `docker-compose.yml` | The standalone base: everything above, console on `127.0.0.1:3100`, local accounts. No external network, domain or identity service. |
| `docker-compose.dev.yml` | Development override: source bind mounts and watch commands (`npm run dev`, `dev:console`, `dev:worker`). Never for image verification. |
| `docker-compose.host-ports.yml` | Development only: publishes Postgres and Redis on host ports you choose. |
| `docker-compose.external-infra.yml` | Use Postgres and Redis you already run (`COMPOSE_INFRA_MODE=external`, with `DATABASE_URL` and `REDIS_URL`). |
| `docker-compose.workspace-connector.yml` | Mounts the Workspace connector's OIDC client secret into `bot` and `worker`. |
| `docker-compose.production.yml` | The maintainers' release-managed deployment: digest-pinned images, the Topomare networks and integrations (Piwigo gallery, Topomare identity, the chat archive website). Only `ops/release/image_manifest.py` loads it. |
| `docker-compose.topomare-mfa.yml` | Added by the release launcher only for the account that sends Topomare's sign-in codes. |

The image installs the whatsmeow daemon and Debian Chromium. Bot transport runs on whatsmeow only; bots never start Chromium. Chromium and `whatsapp-web.js` now serve only the operator console: its WhatsApp Web viewer, the compatibility checks and archive PDF export. Puppeteer browser download remains disabled by `.npmrc`. Host runtime scripts are Docker Compose wrappers; use the Compose services below.

## Local Development Quick Start

```bash
docker compose build
docker compose up -d operator-console
docker compose logs operator-console | grep "setup code"
```

This is the source-building path; it is also what the README's quick start
runs. The console applies migrations at start; `docker compose --profile tools
run --rm migrate` runs them on their own. The base Compose project does not
start a default WhatsApp bot. Each linked account's runtime is started through
the lifecycle broker with its own `WHATSAPP_SESSION_ID`, `RUNTIME_BINDING_ID`
and `WHATSAPP_ACCOUNT_ID`.

In the maintainers' production deployment (`docker-compose.production.yml`),
the console's port is published on host loopback for the domain gateway, and
the console alone joins the external, internal-only `topomare-browser-control` Docker network.
Its Central session URL is pinned to
`http://topomare-central-api:3200/v1/integrations/operator-console/session`, so
the Central runtime must be started first. Postgres and Redis are private Compose services in development. Production publishes only Postgres on the profile-selected loopback port so the least-privileged host lifecycle broker can resolve runtime bindings. Named WhatsApp runtime bindings reach the intended Compose project's Postgres and Redis through project-scoped Docker network aliases such as `wabp-whatsapp-bot-platform-postgres` and `wabp-whatsapp-bot-platform-redis`. Keep `WABP_POSTGRES_NETWORK_ALIAS`, `WABP_REDIS_NETWORK_ALIAS`, and `WABP_BOT_NETWORK_ALIAS` unique per Compose project; generic aliases like `wabp-postgres`, `wabp-redis`, and `wabp-bot` are unsafe when multiple bot projects share the same integration network.

## Development Runtime

Implementation work should use the dev-only Compose override. It keeps the Docker runtime boundary, but bind-mounts source and runs watch commands for faster feedback:

```bash
npm run dev
npm run dev:console
npm run dev:worker
```

`npm run dev` starts an account bot, operator-console backend, and Vite operator-console frontend, and it requires the selected Compose env to provide explicit account runtime ids. Vite is available at `http://localhost:5173` for frontend development. Check sign-in end to end on the console's own origin: `http://localhost:3100` with local accounts, or the canonical HTTPS gateway with the Topomare provider. `npm run dev:console` starts only the operator-console backend plus Vite frontend. `npm run dev:worker` starts the standalone worker with source bind mounts.

Source bind mounts and watch commands belong only in `docker-compose.dev.yml`. Do not add them to the base `docker-compose.yml`. The dev services still use the image's installed dependencies and tools, so rebuild the image after dependency, Dockerfile, package-lock, OS package, or generated-runtime-file changes.

The console no longer manages Tailscale itself. To reach a standalone console over Tailscale, publish it on the machine's Tailscale address or put `tailscale serve` in front of it (see the README).

Before handoff, verify the affected image-backed service, for example:

```bash
npm run verify:image:console
npm run verify:image:bot
```

A passing dev run proves the edit loop. The rebuilt image path proves the deployment artifact still contains and serves the implementation.

## Exact release image boundary

This section applies to the maintainers' release-managed production deployment;
a standalone installation builds or pulls its images with ordinary
`docker compose` commands.

Build, test, and publish candidate images before the deployment window. The
cutover path never builds, pulls, or accepts a mutable image tag. The canonical
base Compose file pins Postgres and Redis to registry digests, and
the mandatory `docker-compose.production.yml` removes all build and
host-gateway paths while requiring manifest-owned application references;
pre-stage
those two images and both WAAP references on the target Docker daemon before
recording release evidence. The Central runtime must already own the exact
external `topomare-browser-control` network; do not create a substitute network
or route the console to Central through a public hostname or host gateway.

Record from the exact clean deployment commit with the final `.env` already in
place. Do not put `WABP_APPLICATION_IMAGE`, `WABP_OPERATOR_CONSOLE_IMAGE`,
`WABP_MANAGED_RUNTIME_LAUNCH_MODE`, `WABP_RELEASE_MODE`, or
`WABP_RELEASE_SOURCE_COMMIT`, or `WABP_COORDINATED_RELEASE_DIGEST` in the shell
or `.env`; the manifest wrapper is
their sole cutover authority. Production also refuses `DOCKER_HOST`,
`DOCKER_CONTEXT`, Docker platform overrides, alternate Compose controls,
`host.docker.internal`, `host-gateway`, and host/loopback URLs for application,
database, Redis, or Central-session dependencies. For a local rehearsal, use
exact local image IDs:

Production runtime descriptors are mode-controlled `.env.bot-<binding-id>` files
under `/etc/topomare/wabp/runtime-bindings`. The console sees that directory at
`/runtime-bindings`, but it has no Docker socket and cannot choose a host path,
project, image, volume, network, command, or arbitrary environment key. It sends
only the allowlisted action, runtime-binding ID, request ID, and expected signed
release-set digest over `/run/topomare/wabp/lifecycle.sock`. The root-owned host
broker authenticates peer UID 62003, resolves the binding through the
`wabp_lifecycle_runtime_bindings_v1` view using the least-privileged
`wabp_lifecycle_agent` login, and invokes the immutable release template. The
production Tailscale console sidecar is retired; `waap.topomare.de` remains
Central-authenticated through the shared gateway.

Accounts with [replaceable plugin workers](plugin-workers.md) keep their
transport process during plugin activation and emit no planned container recycle.

When automatic recovery finds a bot container that has exited, the broker also
reads `wabp_lifecycle_planned_recycles_v1`, the only other view its role may
select. It contains the latest account-runtime process per binding and that
process's recycle announcement. A process that exits for a newer plugin runtime
revision records the announcement just before it asks to shut down. The restart
is then logged as `reason=plugin_revision` instead of `unexpected_exit`, but only
if all of these hold:

- the announcing process started inside the exited container;
- the announcement is under two minutes old and moves to a newer revision;
- the process recorded its graceful stop after announcing.

In every other case, including a missing view, the label stays
`unexpected_exit`. The label never changes attempts, backoff or incidents.

After a fresh PostgreSQL restore and application migration, run the staged
`ops/portability/provision-lifecycle-role.py` as root with the documented
root-only admin/password files. PostgreSQL roles and ACLs are cluster-global
and are intentionally absent from the authoritative `pg_dump --no-privileges`
archive. The provisioner therefore recreates and normalizes both lifecycle
roles and the view grants, rotates the login to SCRAM, proves the exact
read-only membership/ownership boundary, and only then installs the broker's
mode-0400 URL credential. An existing different output credential is rejected
before the database password is changed; rotation requires an explicit
operator procedure.

```bash
python3 ops/release/image_manifest.py record \
  --mode local-rehearsal \
  --output ./release-evidence/wabp-rehearsal-images.json \
  --application-ref sha256:<tested-application-image-id> \
  --operator-console-ref sha256:<tested-console-image-id>
```

For production, publish the same tested content and use fully qualified,
digest-only references. A tag, including a `tag@digest` alias, is refused:

```bash
python3 ops/release/image_manifest.py record \
  --mode production \
  --output ./release-evidence/wabp-production-images.json \
  --application-ref registry.example/topomare/wabp@sha256:<registry-digest> \
  --operator-console-ref registry.example/topomare/wabp-console@sha256:<registry-digest>
```

`record` creates a new mode-0600 canonical JSON file without overwriting,
inspects every image locally, and prints the detached SHA-256 of the exact
manifest bytes. Retain that digest separately with the release record. The
manifest also binds both canonical production Compose files and the runtime
`.env` through a hash of the fully rendered Compose model; a configuration
change requires a newly reviewed manifest.

The wrapper passes the verified release mode, source commit, detached manifest
digest, signed coordinated-release digest, and both exact image references into
application containers. Every WAAP application container runs as UID/GID 62003.
The operator console drops every capability and receives only the lifecycle
socket. Production launch additionally requires the exact root-owned generated
AppArmor or SELinux Compose overlay. That overlay replaces the complete security
option list, requires `no-new-privileges`, attaches every WAAP container to
`topomare-wabp.slice`, and applies the primary-service OOM preference. Migrations
and recreates remain bound to the verified image, `--no-build`, and `--pull never`.

The production overlay also applies explicit CPU and memory ceilings. Every
container, including PostgreSQL, Redis and separate account runtimes, uses
`restart: "no"`. The release validator rejects daemon-managed restart policies:
only the storage-gated systemd lifecycle and attested broker may start containers.

The `backup` profile is also one-shot. On strongsidecar, request a coordinated
production backup through `topomare-waap-coordinated-backup@<capture-id>.service`.
This name aliases the signed `topomare-wabp-coordinated-backup@.service` unit. Its release-gated
orchestrator stops every account/core writer, shares the broker lifecycle lock,
proves that only the canonical healthy PostgreSQL and Redis authority
containers remain, and emits a root-owned capture receipt. It deliberately
leaves all writers stopped until the coordinated recovery controller decides
whether to copy, cut over, resume, or roll back.

The twelve managed Docker volumes use `topomare-waap-*` names and mount the
existing production data directories. Keep the legacy volume names available to
signed rollback releases. Each pair resolves to the same data, so only one
release may write to those volumes at a time.

When a release changes only the host configuration, preserve the signed
production image for each role as the base for its replacement image. The
production application image carries the account deployment pin used by the
login-code relay. The console image may come from a separately signed console
release.

Named per-account lifecycle uses the same attested release mode and plan from either the operator
console or the host CLI. `account-run` accepts only a direct child of the fixed
runtime root matching `.env.bot-<safe-id>`, rejects release-control overrides and host
dependencies, verifies exact account identities and the externally networked
Compose model, and then executes one fixed Docker Compose operation. Start runs
the migration one-shot before recreating the bot from the pre-staged image;
every image launch uses `--no-build --pull never`. For example:

```bash
python3 ops/release/image_manifest.py account-run \
  --mode production \
  --manifest /etc/topomare/wabp/release-manifest.json \
  --manifest-sha256 sha256:<detached-manifest-digest> \
  --coordinated-release-digest sha256:<signed-release-set-digest> \
  --repo-root /opt/topomare/wabp/current \
  --security-overlay /etc/topomare/wabp/compose.security.yaml \
  --env-root /etc/topomare/wabp/runtime-bindings \
  --env-file .env.bot-account-a \
  --expected-runtime-binding-id account-a \
  --action start
```

The other exact actions are `stop`, `restart`, `recycle`, `migrate`, and
`status`. Named production runtimes must set `COMPOSE_INFRA_MODE=external`, set
`WABP_BOT_NETWORK_ALIAS` to a unique shared Docker-network alias, and set
`APP_BASE_URL` to that exact alias; they must not route the bridge through a
published host port. The ordinary Compose default remains the explicitly
separate development path and may build source locally or use local images.

The Topomare workspace treats WAAP as a console hierarchy. Its host lifecycle
unit starts and stops only the release-attested `operator-console` plane (and
preserves existing retired Tailscale state); PostgreSQL, Redis,
and named account bot projects are not stopped. When the console starts, its
existing per-account `Start on console boot` settings decide which account
runtimes start. Before that launch, the host release verifier checks the
configured Topomare MFA sender receipt against the selected account descriptor,
receiver secrets, source commit, and exact image-manifest digest. If the
configured receipt is stale, it scans only the protected receipt directory and
selects the unique fully valid match. No match or multiple matches fail the
console launch closed, before an account bot can enter a restart loop.

Install `image_manifest.py` as the root-owned mode-`0755`
`/usr/local/libexec/topomare/wabp-image-manifest`, then install
`wabp-console-runtime.sh` and `topomare-wabp-console-runtime.service` from
`ops/release`. Install the root-owned mode-`0600` configuration from
`wabp-console-lifecycle.env.example`. The fixed host operation underneath that
unit is also available for recovery and inspection:

```bash
python3 ops/release/image_manifest.py console-run \
  --mode production \
  --manifest /protected/release-evidence/wabp-production-images.json \
  --manifest-sha256 sha256:<detached-manifest-digest> \
  --action status
```

Verify, then launch only through the strict wrapper:

```bash
python3 ops/release/image_manifest.py verify \
  --mode production \
  --manifest /protected/release-evidence/wabp-production-images.json \
  --manifest-sha256 sha256:<detached-manifest-digest>

python3 ops/release/image_manifest.py run \
  --mode production \
  --manifest /protected/release-evidence/wabp-production-images.json \
  --manifest-sha256 sha256:<detached-manifest-digest> \
  -- docker compose up -d --no-build --pull never
```

When the reviewed release requires the one-shot migration service, use the
same wrapper and exact profile grammar before the default-stack command:

```bash
python3 ops/release/image_manifest.py run \
  --mode production \
  --manifest /protected/release-evidence/wabp-production-images.json \
  --manifest-sha256 sha256:<detached-manifest-digest> \
  -- docker compose --profile tools up -d --no-build --pull never migrate
```

Run `npm run test:production-container-contract` for the offline input/source
lock and `npm run test:release-boundary` for the fail-closed manifest and
launcher policy tests. Release evidence is not a backup; retain it alongside
the separately rehearsed database and volume backup set.

For development-only direct host access to local Postgres or Redis, opt in with the host-port override and choose unique ports for each Compose project:

```bash
POSTGRES_HOST_PORT=55432 REDIS_HOST_PORT=56379 \
  docker compose -f docker-compose.yml -f docker-compose.host-ports.yml up -d postgres redis
```

For shared or managed infrastructure outside the default Compose project, set `COMPOSE_INFRA_MODE=external` and configure `DATABASE_URL` / `REDIS_URL` to point at reachable external services. Operator lifecycle commands then use `docker-compose.external-infra.yml` and do not start local Postgres or Redis.

The production operator console is reached only through the shared Caddy and Cloudflare tunnel route. The app-managed Tailscale service and settings are removed; existing retired state volumes are preserved. External calendar subscriptions remain unavailable because calendar API requests require a signed-in console session; a separate scoped machine capability must be designed before external subscribers are supported. Owner-only local export and configured outbound publication remain available.

The mock runtime is the default for dry local platform testing. When `ENABLE_WHATSAPP_RUNTIME=true`, each bot has one WhatsApp connection, whatsmeow, which owns inbound events, readiness and every WhatsApp operation; there is no provider to choose or switch. Bots do not run WhatsApp Web or Chromium; the only WhatsApp Web session is the operator console's viewer, which links its own device. To link a real WhatsApp session, open Accounts → **Connect account** (or an account's Transport Providers tab), then start QR linking or request a pairing code. QR linking does not require an operator-entered account phone or display name; pairing-code login asks only for the phone number WhatsApp needs to issue the code. The first ready event creates or reuses the durable `WhatsAppAccount`.

## Group-Control Traffic Governance

The shared transport router admits every WhatsApp group/community read and mutation through a mandatory governor scoped to `WHATSAPP_ACCOUNT_ID`, regardless of which provider ultimately handles the method. Each account runtime owns one in-process, single-concurrency FIFO lane. Normal message delivery and other non-group-control methods bypass the lane. After completion, mutations default to a 2-second quiet interval plus up to 500 milliseconds of random jitter, and reads default to a 1-second quiet interval. Each kind of call also goes at a per-account rate with small bursts instead of hourly or daily budgets (see `docs/private-message-safety.md`). Provider adapters also pace the primitive native mutations inside a compound public operation with that same live mutation interval and jitter.

Provider adapters surface throttling as structured 429 errors. The failed operation is returned to its caller without automatic replay. Create-group routing tries another socket only when the current provider proves it was unavailable before dispatch; ambiguous outcomes are never resubmitted. If a group is successfully created but a participant result row is 429, the adapter returns the successful create result without replay and the governor still opens the account cooldown. The governor records a 60-second initial cooldown, doubles it on repeated strikes up to 15 minutes, adds up to 5 seconds of jitter, honors a longer provider `Retry-After`, and resets the strike count after 30 quiet minutes. Once a request reaches the head of the lane, it may wait up to 10 seconds by default for spacing or cooldown eligibility; queue backlog time is additional. A longer eligibility delay is returned as a local structured 429 with outcome `not_attempted` and the retry timing; a plugin action refused this way waits in the bot's job queue and runs later.

Redis stores the per-account cooldown deadline, strike count, last-rate-limit timestamp and pace buckets so a container restart cannot immediately resume group-control traffic at full speed. The request queue is deliberately not distributed or persisted: it belongs to the one process that owns the live WhatsApp transport. Each Redis cooldown read or write is bounded to 2 seconds. A failure or timeout opens a 60-second degraded circuit before the next persistence probe, while in-memory pacing and known cooldown state remain active for that process. Do not run an account bot and standalone worker concurrently against the same linked-device session. The selected account's live policy is stored under the `transport.groupControlGovernor` `RuntimeSetting`; edit it without restarting the bot on Settings → **Delivery**, using the described presets, rate controls and collapsed Advanced controls.

The governor reduces locally generated bursts but cannot guarantee zero 429 responses: WhatsApp's effective provider limits are undocumented, dynamic, and may account for activity outside this client.

Each account's WhatsApp Web tab in the operator console is a separate plain Chromium session for in-console verification of the real WhatsApp Web UI. It uses its own persisted profile volume, starts lazily from the page or optional overlay, and does not become a bot transport provider.

## Persistent Volumes

The base file names every volume `<prefix>_<name>`, with the prefix from
`WABP_SHARED_VOLUME_PREFIX` (default `whatsapp-bot-platform`), so named account
runtimes mount the same volumes. Production requires the stable external names
declared in `docker-compose.production.yml`; bootstrap creates each as a
bind-backed named volume from `ops/portability/volume-bindings.v1.json`.

- `instance-data`: the installation's key for encrypting stored credentials
  (unless `SECRET_ENCRYPTION_KEY` is set) and the console's internal bot token.
  The backup archive doesn't include it: back it up separately, with the
  database.

- `postgres-data`: PostgreSQL data when `COMPOSE_INFRA_MODE=local`.
- `redis-data`: Redis job/plugin state and persisted account group-control cooldowns when `COMPOSE_INFRA_MODE=local`.
- `whatsapp-auth`: WhatsApp Web feature-provider LocalAuth session files. Whatsmeow device state is stored in SQL.
- `operator-console-whatsapp-web`: plain WhatsApp Web browser profile used by the operator-console page and optional overlay.
- `media-storage`: downloaded/generated media storage.
- `plugin-installations`: installed plugin packages.
- `plugin-databases`: plugin-owned SQLite databases.
- `app-logs`: bot/operator logs.
- `app-tmp`: temporary runtime files.
- `runtime-config`: mutable broker-reviewed account descriptors.
- `backups`: local backup output.

The `session-<id>` LocalAuth folders in `whatsapp-auth` belonged to the bots' former WhatsApp Web feature provider and are no longer read; the console viewer keeps its profile in the `operator-console-browser` folder of the same volume. Do not delete `operator-console-whatsapp-web` unless you intend to log the operator-console plain WhatsApp Web browser out. Hybrid transport stores whatsmeow device state in the configured SQL store. Backups may include secrets or auth material. Plugin installations execute trusted Node code when loaded. In the base file only the `lifecycle-broker` container mounts the Docker socket; the development override also gives it to the dev services, and the production console has no Docker API access at all.

The coordinated backup captures PostgreSQL and whatsmeow dumps, Redis RDB,
plugin SQLite, auth/browser state, runtime configuration, and authoritative
media only after every account runtime, worker, scheduler, console, and writer
has stopped. Historical backup archives, logs, output, and temporary data are
excluded. See [WAAP coordinated backup and restore rehearsal](wabp-backup-restore-rehearsal.md)
for the complete authority set and disposable destroy/restore gate.

## Commands

The console applies migrations when it starts (`WABP_AUTO_MIGRATE=true`, the base file's default). To run them on their own after pulling schema changes:

```bash
docker compose --profile tools run --rm migrate
```

Run the separate worker service when the deployment does not use the embedded worker:

```bash
docker compose --profile worker up worker
```

Run one-off app commands inside the image:

```bash
docker compose run --rm operator-console npm test
docker compose run --rm operator-console npm run typecheck
docker compose run --rm operator-console npm run audit:export -- --since 2026-06-01
```

`npm run operator-console` and `npm run worker` are image-backed Compose wrappers. `npm run dev`, `npm run dev:console`, and `npm run dev:worker` opt into `docker-compose.dev.yml` for source bind mounts and watch commands.

Legacy host Node process start/stop and PID-file-centered lifecycle are not supported runtime paths. Long-running services are `operator-console`, `lifecycle-broker`, `postgres`, `redis`, one `bot` per account and the optional `worker`, under Docker Compose; `migrate` and `backup` are one-shot.

## Operator Console Planes

The operator console is a DB-backed configuration editor, account control surface, and bot-admin/domain console. Its workspaces:

- **Accounts:** each account's Transport Providers tab (provider linking, the runtime panel with start/stop and **Always on**) and WhatsApp Web tab. With a primary device that holds the account, the tab's **Primary device** panel links every connection through the device (**Link with the primary device**), moves the account between WhatsApp and WhatsApp Business, lists its linked devices and shows the automatic relinks; QR codes and pairing codes stay under **Link by hand**.
- **WhatsApp:** Chats (conversations and archives), Contacts & bot access, Groups & communities.
- **WAAPS** for plugin discovery and installation.
- **Platform → Plugins** for installed packages, updates and sources.
- **Bots → Bot Profiles → Plugins** for enablement, settings and tools.
- **Settings:** Delivery (pacing, cooldowns, private-message limits, read receipts), Language, Bot replies, Bot Profiles (formerly Shared Settings; `Scope` in the database), Bot crews (crew, take over, Move a community, activity).
- **Operations:** Attention (unresolved problems and health), Work queues, History (activity and statistics) and, on an install with a primary device, **Primary device**: whether it runs, what it is doing, which account each WhatsApp app on each Android user holds, the free places, and the connects and moves it ran (**Check the device** reads its accounts again).

Normal mutable configuration lives in the database; `.env.docker.example` / `.env` hold bootstrap and recovery values only.

## Security Notes

The operator console binds to `0.0.0.0` inside the container so Docker can publish it; the base file publishes it on host loopback unless `OPERATOR_CONSOLE_PUBLISH_IP` says otherwise. Every browser request still requires a session from the configured sign-in provider, and the console refuses hosts not listed in its origins. In the Topomare deployment, keep the listener on loopback and expose it only through the canonical gateway.

Production lifecycle actions cross only `/run/topomare/wabp/lifecycle.sock`.
The broker validates peer credentials, the signed release-set digest, the
least-privileged database view, immutable release files, the root-owned MAC
overlay, and the fixed account-run grammar before it can reach Docker. The host
CLI is an operator recovery path with the same release gate.

The real WhatsApp runtime uses the unofficial whatsmeow client for runtime ownership, with Chromium-backed WhatsApp Web started only for feature-gap probes. Use a dedicated WhatsApp session and keep the SQL store and Web auth volumes private.

The lifecycle broker validates each console request against the enabled WAAP
manifest. A console from an older coordinated release remains valid only if its
protected release-store manifest has exactly the enabled manifest's SHA-256;
a change to WAAP images or Compose configuration still requires recreating the
console and broker. The executor reads the enabled release while holding the
lifecycle lock, so unrelated application deployments do not strand bot controls
with startup-time systemd credential snapshots.

Production WAAP release pointers select immutable files in a digest-named coordinated store. Each rollout creates a new signed inventory, environment and image manifest. Preserve earlier store files for rollback. The host authority's `verify-service --profile /etc/topomare/host-profile.json --service wabp` command checks those files against the signed release and host-integration receipt. A status request from the running console exercises the broker's trust checks for the selected account.

Production bot V8 and native allocator limits reserve memory inside its existing
1 GiB container budget for the transport daemon and optional Chromium. The bot
preloads the image's pinned jemalloc library with a bounded arena count and
background page reclamation; glibc previously retained more than 800 MiB of
already-freed native allocations even when the JavaScript heap was below 100 MiB.
Prisma uses its supported binary query engine so the query process inherits this
allocator. Its library engine loads with `RTLD_DEEPBIND`, which bypasses
`LD_PRELOAD` and would retain the same glibc allocation problem inside Node.
This generator setting changes the client runtime only; no database migration
or data reset is needed.

Some deployments pin an account-delivery provider archive in the signed
application image. When upgrading that provider, rebuild the deployment
manifest with the new archive checksum and bind its digest into the
application image. Qualify the exact image and provider together before
changing the installed package. The delivery readiness endpoint rejects
an installed package whose checksum differs from the deployment pin. Stage the
replacement signed image before updating the provider. Treat a provider update
and its image change as one coordinated release, with a sender readiness check
after both are active.
For a release that keeps the installed provider, carry forward the full
`/opt/wabp-deployment/account-delivery/` directory, including `manifest.json`
and `adapter.cjs`, and the matching `WABP_ACCOUNT_DEPLOYMENT_SHA256` in the
application image. Verify that the runtime user can load the adapter with
`loadAccountDeployment` before switching the first account.
A full build from the Dockerfile contains neither the directory nor the
variable. An account on such an image connects and runs, but it never answers
the sender readiness check, so the activation waits and then rolls back.

Named account launches select `docker-compose.topomare-mfa.yml` only when the
account descriptor supplies all seven MFA identity and file settings. Ordinary
accounts receive no MFA file mounts or supplemental MFA group. Partial sender
configuration fails before Compose runs; host sender settings are never inherited
by another account. Local sender rehearsals can opt in with the same overlay.
