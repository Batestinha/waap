# Docker Runtime

Docker Compose is the required runtime for long-running platform services:

- `bot`: the WhatsApp bot-profile runtime.
- `operator-console`: the local/private management console.
- `postgres`: durable platform state.
- `redis`: BullMQ jobs and plugin ephemeral state.
- `migrate`: one-shot Prisma migration helper.
- `worker`: optional separate job worker for deployments that do not want jobs embedded in the bot process.

The image installs Debian Chromium and points `whatsapp-web.js` at it through `PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium`. Puppeteer browser download remains disabled by `.npmrc`. Host runtime scripts are Docker Compose wrappers; use the Compose services below.

## Quick Start

```bash
cp .env.docker.example .env
# Edit secrets, OPERATOR_CONSOLE_ADMIN_TOKEN, and BOT_INTERNAL_ADMIN_TOKEN for non-local use.
docker compose build
docker compose --profile tools run --rm migrate
docker compose up operator-console
```

The bot runtime is published on `http://localhost:3000`, and the operator console is published on `http://localhost:3100`. Postgres and Redis are private Compose services by default and are not published to host ports. Named WhatsApp runtime bindings reach the default project's Postgres and Redis through the shared Docker network aliases `wabp-postgres` and `wabp-redis`.

For direct host access to local Postgres or Redis, opt in with the host-port override and choose unique ports for each Compose project:

```bash
POSTGRES_HOST_PORT=55432 REDIS_HOST_PORT=56379 \
  docker compose -f docker-compose.yml -f docker-compose.host-ports.yml up -d postgres redis
```

For shared or managed infrastructure outside the default Compose project, set `COMPOSE_INFRA_MODE=external` and configure `DATABASE_URL` / `REDIS_URL` to point at reachable external services. Operator lifecycle commands then use `docker-compose.external-infra.yml` and do not start local Postgres or Redis.

For private tailnet access without installing Tailscale on the host, open the operator console locally and use Tailscale Access. The console manages the `tailscale-operator-console` Compose sidecar, which shares the operator-console network namespace and serves the local console through Tailscale Serve. If `TAILSCALE_AUTHKEY` is unset, the page shows the Tailscale login URL from the sidecar; after approval, use Connect again to finish Serve setup. The `tailscale-state` Docker volume preserves the sidecar identity across restarts.

The mock transport is the default for dry local platform testing. To link a real WhatsApp session, enable the real runtime from the operator console WhatsApp Connection page, then use Start pairing on that page. The console displays the current one-time pairing code or QR code and avoids repeated pairing-code requests that WhatsApp may rate-limit.

## Persistent Volumes

Compose creates named volumes for runtime state. Named runtime-binding projects mount these same volumes through `WABP_SHARED_VOLUME_PREFIX`, which defaults to `whatsapp-bot-platform`.

- `postgres-data`: PostgreSQL data when `COMPOSE_INFRA_MODE=local`.
- `redis-data`: Redis data when `COMPOSE_INFRA_MODE=local`.
- `whatsapp-auth`: WhatsApp LocalAuth session files.
- `media-storage`: downloaded/generated media storage.
- `plugin-installations`: installed plugin packages.
- `plugin-databases`: plugin-owned SQLite databases.
- `app-logs`: bot/operator logs.
- `app-tmp`: temporary runtime files.
- `backups`: local backup output.

Do not delete `whatsapp-auth` unless you intend to relink the WhatsApp device. Backups may include secrets or auth material. Plugin installations execute trusted Node code when loaded. The operator console can control Docker through `/var/run/docker.sock`, so console access is host-level administrative access.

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
docker compose run --rm bot npm test
docker compose run --rm bot npm run typecheck
docker compose run --rm bot npm run audit:export -- --since 2026-06-01
```

`npm run dev`, `npm run operator-console`, and `npm run worker` are host convenience wrappers around the Compose commands above.

Legacy host Node process start/stop and PID-file-centered lifecycle are not supported runtime paths. Long-running services are `bot`, `operator-console`, `postgres`, `redis`, `migrate`, and optional `worker` under Docker Compose.

## Operator Console Planes

The operator console is a DB-backed configuration editor, bot profile control surface, and bot-admin/domain console:

- Bootstrap & Recovery: `.env.docker.example` / `.env` startup values only.
- Bot Profiles: profile env files, display names, startup policy, and bot lifecycle controls.
- WhatsApp Sessions: WhatsApp session connection, runtime auth, pairing, and bot service controls.
- Groups & Scopes: managed group inventory, scope hierarchy, and scope-card chat archive controls.
- Access & Permissions, Plugins, and Language: domain operations backed by database state and bot-admin commands.

Normal mutable configuration lives in the database. `.env.docker.example` is bootstrap/recovery only.

## Security Notes

The operator console binds to `0.0.0.0` inside the container so Docker can publish it to the host. Keep the host-side port bound to localhost or a private interface unless it sits behind a trusted private network, and always replace the placeholder operator-console token before use.

The operator-console service mounts `/var/run/docker.sock` so console lifecycle actions can start, stop, and migrate Compose services. Treat operator-console access as host-level administrative access.

The real WhatsApp runtime uses unofficial WhatsApp Web automation. Use a dedicated WhatsApp session and keep the auth volume private.
