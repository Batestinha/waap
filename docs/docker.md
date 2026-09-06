# Docker Runtime

Docker Compose is the required runtime for long-running platform services:

- `bot`: an explicit WhatsApp account runtime, started from an account-specific env file.
- `operator-console`: the local/private management console.
- `postgres`: durable platform state.
- `redis`: BullMQ jobs, plugin ephemeral state, and account group-control cooldown state.
- `migrate`: one-shot Prisma migration helper.
- `worker`: optional separate job worker for deployments that do not want jobs embedded in the bot process.

The image installs the whatsmeow daemon and Debian Chromium. Hybrid transport uses whatsmeow for the live event loop and stable operations, while Chromium-backed `whatsapp-web.js` starts on demand only for feature gaps. Puppeteer browser download remains disabled by `.npmrc`. Host runtime scripts are Docker Compose wrappers; use the Compose services below.

## Local Development Quick Start

```bash
cp .env.docker.example .env
# Configure secrets plus the exact Topomare console owner, origins, and session endpoint.
docker compose build
docker compose --profile tools run --rm migrate
docker compose up operator-console
```

The commands above are the local source-building path, not a production launch. The operator-console port is published on host loopback for the domain gateway. Browsers use `https://wabp.topomare.de` or the exact configured Tailscale alternate; the loopback port is not an authentication origin. Start the Central runtime first so its external, internal-only `topomare-browser-control` Docker network and exact `topomare-central-api` alias exist. The WABP operator console is the only service in this Compose model attached to that control network, and its Central session URL is pinned to `http://topomare-central-api:3200/v1/integrations/operator-console/session`. The base Compose project does not start a default WhatsApp bot; account runtimes are started from account-specific env files with explicit `WHATSAPP_SESSION_ID`, `RUNTIME_BINDING_ID`, and `WHATSAPP_ACCOUNT_ID`. Postgres and Redis are private Compose services by default and are not published to host ports. Named WhatsApp runtime bindings reach the intended Compose project's Postgres and Redis through project-scoped Docker network aliases such as `wabp-whatsapp-bot-platform-postgres` and `wabp-whatsapp-bot-platform-redis`. Keep `WABP_POSTGRES_NETWORK_ALIAS`, `WABP_REDIS_NETWORK_ALIAS`, and `WABP_BOT_NETWORK_ALIAS` unique per Compose project; generic aliases like `wabp-postgres`, `wabp-redis`, and `wabp-bot` are unsafe when multiple bot projects share the same integration network.

## Development Runtime

Implementation work should use the dev-only Compose override. It keeps the Docker runtime boundary, but bind-mounts source and runs watch commands for faster feedback:

```bash
npm run dev
npm run dev:console
npm run dev:worker
```

`npm run dev` starts an account bot, operator-console backend, and Vite operator-console frontend, and it requires the selected Compose env to provide explicit account runtime ids. Vite is available at `http://localhost:5173` for frontend development, but localhost is not a central-auth browser origin and cannot obtain an authenticated console API session. Use the canonical HTTPS gateway or exact configured Tailscale origin for end-to-end auth checks. `npm run dev:console` starts only the operator-console backend plus Vite frontend. `npm run dev:worker` starts the standalone worker with source bind mounts.

Source bind mounts and watch commands belong only in `docker-compose.dev.yml`. Do not add them to the base `docker-compose.yml`. The dev services still use the image's installed dependencies and tools, so rebuild the image after dependency, Dockerfile, package-lock, OS package, or generated-runtime-file changes.

The dev operator-console backend disables Tailscale sidecar auto-start. Use the image-backed console path when validating Tailscale Access or remote-access lifecycle changes.

Before handoff, verify the affected image-backed service, for example:

```bash
npm run verify:image:console
npm run verify:image:bot
```

A passing dev run proves the edit loop. The rebuilt image path proves the deployment artifact still contains and serves the implementation.

## Exact release image boundary

Build, test, and publish candidate images before the deployment window. The
cutover path never builds, pulls, or accepts a mutable image tag. The canonical
base Compose file pins Postgres, Redis, and Tailscale to registry digests, and
the mandatory `docker-compose.production.yml` removes all build and
host-gateway paths while requiring manifest-owned application references;
pre-stage
those three images and both WABP references on the target Docker daemon before
recording release evidence. The Central runtime must already own the exact
external `topomare-browser-control` network; do not create a substitute network
or route the console to Central through a public hostname or host gateway.

Record from the exact clean deployment commit with the final `.env` already in
place. Do not put `WABP_APPLICATION_IMAGE`, `WABP_OPERATOR_CONSOLE_IMAGE`,
`WABP_MANAGED_RUNTIME_LAUNCH_MODE`, `WABP_RELEASE_MODE`, or
`WABP_RELEASE_SOURCE_COMMIT` in the shell or `.env`; the manifest wrapper is
their sole cutover authority. Production also refuses `DOCKER_HOST`,
`DOCKER_CONTEXT`, Docker platform overrides, alternate Compose controls,
`host.docker.internal`, `host-gateway`, and host/loopback URLs for application,
database, Redis, or Central-session dependencies. For a local rehearsal, use
exact local image IDs:

The production operator console also requires
`WABP_OPERATOR_RUNTIME_DESCRIPTOR_FILE`: a mode-`0600` host file containing
the selected runtime/account/session IDs and internal runtime endpoint. The
console mounts this sanitized descriptor read-write so it can reconcile settings.
Host bind-source paths needed by child Compose commands use the dedicated
`WABP_RUNTIME_*` variables shown in `.env.docker.example`; the console translates
them only when launching the selected bot, so bot-only MFA ownership settings are
never parsed as console application config. File-backed credentials remain in
their protected, read-only mounts. Set `WABP_DOCKER_SOCKET_GID` to the numeric
group owner reported by `stat -c %g /var/run/docker.sock`.
The exact Tailscale console origin trusts the private listener and does not
broker Central sign-in, while `wabp.topomare.de` remains Central-authenticated.

```bash
python3 ops/release/image_manifest.py record \
  --mode local-rehearsal \
  --output /protected/release-evidence/wabp-rehearsal-images.json \
  --application-ref sha256:<tested-application-image-id> \
  --operator-console-ref sha256:<tested-console-image-id>
```

For production, publish the same tested content and use fully qualified,
digest-only references. A tag, including a `tag@digest` alias, is refused:

```bash
python3 ops/release/image_manifest.py record \
  --mode production \
  --output /protected/release-evidence/wabp-production-images.json \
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
digest, and both exact image references into application containers. The
production overlay runs the operator console as UID/GID 1000 with every
capability dropped, mounts `/var/run/docker.sock`, and grants the configured
socket supplemental group. Console lifecycle actions therefore use attested
release mode: migrations and recreates remain bound to the verified image,
`--no-build`, and `--pull never`. Docker socket access is host-root-equivalent,
so the console's authentication and network boundary are part of the host
security boundary.

The production overlay also applies explicit CPU and memory ceilings. PostgreSQL,
Redis, the operator console, its Tailscale sidecar, and account runtimes use
`restart: unless-stopped`, matching the ordinary Compose model, so Docker brings
them back after a host restart. One-shot migrations and workers keep their
explicit lifecycle policies.

Named per-account lifecycle uses the same attested plan from either the operator
console or the host CLI. `account-run` accepts only a repository-root
`.env.bot-<safe-id>` regular file, rejects release-control overrides and host
dependencies, verifies exact account identities and the externally networked
Compose model, and then executes one fixed Docker Compose operation. Start runs
the migration one-shot before recreating the bot from the pre-staged image;
every image launch uses `--no-build --pull never`. For example:

```bash
python3 ops/release/image_manifest.py account-run \
  --mode production \
  --manifest /protected/release-evidence/wabp-production-images.json \
  --manifest-sha256 sha256:<detached-manifest-digest> \
  --env-file .env.bot-account-a \
  --action start
```

The other exact actions are `stop`, `restart`, `recycle`, `migrate`, and
`status`. Named production runtimes must set `COMPOSE_INFRA_MODE=external`, set
`WABP_BOT_NETWORK_ALIAS` to a unique shared Docker-network alias, and set
`APP_BASE_URL` to that exact alias; they must not route the bridge through a
published host port. The ordinary Compose default remains the explicitly
separate development path and may build source locally or use local images.

The Topomare workspace treats WABP as a console hierarchy. Its host lifecycle
unit starts and stops only the release-attested `operator-console` plane (and
stops its Tailscale sidecar when the console is stopped); PostgreSQL, Redis,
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

For private tailnet access without installing Tailscale on the host, open the operator console through its configured domain and use Tailscale Access. The console manages the `tailscale-operator-console` Compose sidecar, which shares the operator-console network namespace and serves the local console through Tailscale Serve. If `TAILSCALE_AUTHKEY` is unset, the page shows the Tailscale login URL from the sidecar; after approval, use Connect again to finish Serve setup. The complete central login flow is brokered by WABP on this direct path. External calendar subscriptions are unavailable because calendar API requests require the sole-owner browser session; a separate scoped machine capability must be designed before external subscribers are supported. Owner-only local export and configured outbound publication remain available.

The mock runtime is the default for dry local platform testing. When `ENABLE_WHATSAPP_RUNTIME=true`, `WA_PRIMARY_TRANSPORT_PROVIDER=whatsmeow` is the default live transport owner. The selected primary-eligible socket provider owns inbound events, readiness, and stable operations. Provider preference is primary provider, secondary socket providers, then WhatsApp Web providers; non-primary providers remain on-demand feature providers, with Web excluded from primary-provider selection. Future socket libraries can be added as provider bindings/metadata without adding platform-level provider enums. Feature providers stop after `WA_WEB_FEATURE_IDLE_TIMEOUT_MS` of idle time. Set the timeout to `0` to keep feature providers warm until bot shutdown. To link a real WhatsApp session, open WhatsApp Accounts & Providers, choose a primary socket provider, then start QR linking or request a pairing code. QR linking does not require an operator-entered account phone or display name; pairing-code login asks only for the phone number WhatsApp needs to issue the code. The first primary-provider ready event creates or reuses the durable `WhatsAppAccount`.

## Group-Control Traffic Governance

The shared transport router admits every WhatsApp group/community read and mutation through a mandatory governor scoped to `WHATSAPP_ACCOUNT_ID`, regardless of which provider ultimately handles the method. Each account runtime owns one in-process, single-concurrency FIFO lane. Normal message delivery and other non-group-control methods bypass the lane. After completion, mutations default to a 2-second quiet interval plus up to 500 milliseconds of random jitter, and reads default to a 250-millisecond quiet interval. Provider adapters also pace the primitive native mutations inside a compound public operation with that same live mutation interval and jitter.

Provider adapters surface throttling as structured 429 errors. The failed operation is returned to its caller without automatic replay. Create-group routing tries another socket only when the current provider proves it was unavailable before dispatch; ambiguous outcomes are never resubmitted. If a group is successfully created but a participant result row is 429, the adapter returns the successful create result without replay and the governor still opens the account cooldown. The governor records a 60-second initial cooldown, doubles it on repeated strikes up to 15 minutes, adds up to 5 seconds of jitter, honors a longer provider `Retry-After`, and resets the strike count after 30 quiet minutes. Once a request reaches the head of the lane, it may wait up to 10 seconds by default for spacing or cooldown eligibility; queue backlog time is additional. A longer eligibility delay is returned as a local structured 429 with outcome `not_attempted` and the retry timing.

Redis stores only the per-account cooldown deadline, strike count, and last-rate-limit timestamp so a container restart cannot immediately resume group-control traffic at full speed. The request queue is deliberately not distributed or persisted: it belongs to the one process that owns the live WhatsApp transport. Each Redis cooldown read or write is bounded to 2 seconds. A failure or timeout opens a 60-second degraded circuit before the next persistence probe, while in-memory pacing and known cooldown state remain active for that process. Do not run an account bot and standalone worker concurrently against the same linked-device session. The selected account's live policy is stored under the `transport.groupControlGovernor` `RuntimeSetting`; edit it without restarting the bot under WhatsApp Accounts & Providers > Traffic policy, and inspect live queue, cooldown, persistence health, and counters under Traffic status.

The governor reduces locally generated bursts but cannot guarantee zero 429 responses: WhatsApp's effective provider limits are undocumented, dynamic, and may account for activity outside this client.

The upstream Baileys generic `groupCreate` result parser also does not expose participant-row status attributes. Platform pacing and top-level structured 429 handling still apply, but a participant-only 429 omitted by that upstream API cannot open cooldown. The strict community-subgroup candidate boundary does preserve participant rows.

The operator console's WhatsApp Web page is a separate plain Chromium session for in-console verification of the real WhatsApp Web UI. It uses its own persisted profile volume, starts lazily from the page or optional overlay, and does not become a bot transport provider.

## Persistent Volumes

Compose creates named volumes for runtime state. Named runtime-binding projects mount these same volumes through `WABP_SHARED_VOLUME_PREFIX`, which defaults to `whatsapp-bot-platform`.

- `postgres-data`: PostgreSQL data when `COMPOSE_INFRA_MODE=local`.
- `redis-data`: Redis job/plugin state and persisted account group-control cooldowns when `COMPOSE_INFRA_MODE=local`.
- `whatsapp-auth`: WhatsApp Web feature-provider LocalAuth session files. Whatsmeow device state is stored in SQL.
- `operator-console-whatsapp-web`: plain WhatsApp Web browser profile used by the operator-console page and optional overlay.
- `media-storage`: downloaded/generated media storage.
- `plugin-installations`: installed plugin packages.
- `plugin-databases`: plugin-owned SQLite databases.
- `app-logs`: bot/operator logs.
- `app-tmp`: temporary runtime files.
- `tailscale-state`: private operator-console Tailscale identity.
- `backups`: local backup output.

Do not delete `whatsapp-auth` unless you intend to relink or repair the WhatsApp Web feature provider. Do not delete `operator-console-whatsapp-web` unless you intend to log the operator-console plain WhatsApp Web browser out. Hybrid transport stores whatsmeow device state in the configured SQL store and keeps Web LocalAuth files in the auth volume only for Web-backed features. Backups may include secrets or auth material. Plugin installations execute trusted Node code when loaded. Both development and production operator-console paths mount `/var/run/docker.sock` for lifecycle controls; production keeps the console non-root and requires the socket's numeric supplemental group.

The coordinated backup includes the Tailscale identity through a read-only
operator-console mount. Stop the Tailscale sidecar and every other writer before
the capture. See [WABP coordinated backup and restore rehearsal](wabp-backup-restore-rehearsal.md)
for the complete authority set and disposable destroy/restore gate.

## Commands

Run migrations after pulling schema changes:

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

Legacy host Node process start/stop and PID-file-centered lifecycle are not supported runtime paths. Long-running services are `bot`, `operator-console`, `postgres`, `redis`, `migrate`, and optional `worker` under Docker Compose.

## Operator Console Planes

The operator console is a DB-backed configuration editor, account control surface, and bot-admin/domain console:

- Bootstrap & Recovery: `.env.docker.example` / `.env` startup values only.
- WhatsApp Accounts & Providers: primary-provider account linking, derived account identity, provider method policy, runtime env files, startup policy, and bot lifecycle controls.
- Groups & Scopes: managed group inventory, scope hierarchy, and scope-card chat archive controls.
- Access & Permissions, Plugins, and Language: domain operations backed by database state and bot-admin commands.

Normal mutable configuration lives in the database. `.env.docker.example` is bootstrap/recovery only.

## Security Notes

The operator console binds to `0.0.0.0` inside the container so Docker can publish it to host loopback. Keep that host-side listener on loopback and expose it only through the canonical gateway or the configured Tailscale alternate; every browser request still requires the sole-owner central session.

The operator-console service mounts `/var/run/docker.sock` for lifecycle actions. Production runs those actions in attested release mode with immutable images and the same fixed Compose boundary as `ops/release/image_manifest.py`; the host CLI remains an equivalent recovery path.

The real WhatsApp runtime uses the unofficial whatsmeow client for runtime ownership, with Chromium-backed WhatsApp Web started only for feature-gap probes. Use a dedicated WhatsApp session and keep the SQL store and Web auth volumes private.
