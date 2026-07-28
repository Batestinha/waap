# Docker Runtime

Docker Compose is the required runtime for long-running platform services:

- `bot`: an explicit WhatsApp account runtime, started from an account-specific env file.
- `operator-console`: the local/private management console.
- `postgres`: durable platform state.
- `redis`: BullMQ jobs and plugin ephemeral state.
- `migrate`: one-shot Prisma migration helper.
- `worker`: optional separate job worker for deployments that do not want jobs embedded in the bot process.

The image installs the whatsmeow daemon and Debian Chromium. Hybrid transport uses whatsmeow for the live event loop and stable operations, while Chromium-backed `whatsapp-web.js` starts on demand only for feature gaps. Puppeteer browser download remains disabled by `.npmrc`. Host runtime scripts are Docker Compose wrappers; use the Compose services below.

## Quick Start

```bash
cp .env.docker.example .env
# Edit secrets, OPERATOR_CONSOLE_ADMIN_TOKEN, and BOT_INTERNAL_ADMIN_TOKEN for non-local use.
docker compose build
docker compose --profile tools run --rm migrate
docker compose up operator-console
```

The operator console is published on `http://localhost:3100`. The base Compose project does not start a default WhatsApp bot; account runtimes are started from account-specific env files with explicit `WHATSAPP_SESSION_ID`, `RUNTIME_BINDING_ID`, and `WHATSAPP_ACCOUNT_ID`. Postgres and Redis are private Compose services by default and are not published to host ports. Named WhatsApp runtime bindings reach the intended Compose project's Postgres and Redis through project-scoped Docker network aliases such as `wabp-whatsapp-bot-platform-postgres` and `wabp-whatsapp-bot-platform-redis`. Keep `WABP_POSTGRES_NETWORK_ALIAS`, `WABP_REDIS_NETWORK_ALIAS`, and `WABP_BOT_NETWORK_ALIAS` unique per Compose project; generic aliases like `wabp-postgres`, `wabp-redis`, and `wabp-bot` are unsafe when multiple bot projects share the same integration network.

## Development Runtime

Implementation work should use the dev-only Compose override. It keeps the Docker runtime boundary, but bind-mounts source and runs watch commands for faster feedback:

```bash
npm run dev
npm run dev:console
npm run dev:worker
```

`npm run dev` starts an account bot, operator-console backend, and Vite operator-console frontend, and it requires the selected Compose env to provide explicit account runtime ids. Open the dev frontend at `http://localhost:5173`; it proxies API calls to the backend on `3100`. `npm run dev:console` starts only the operator-console backend plus Vite frontend. `npm run dev:worker` starts the standalone worker with source bind mounts.

Source bind mounts and watch commands belong only in `docker-compose.dev.yml`. Do not add them to the base `docker-compose.yml`. The dev services still use the image's installed dependencies and tools, so rebuild the image after dependency, Dockerfile, package-lock, OS package, or generated-runtime-file changes.

The dev operator-console backend disables Tailscale sidecar auto-start. Use the image-backed console path when validating Tailscale Access or remote-access lifecycle changes.

Before handoff, verify the affected image-backed service, for example:

```bash
npm run verify:image:console
npm run verify:image:bot
```

A passing dev run proves the edit loop. The rebuilt image path proves the deployment artifact still contains and serves the implementation.

For direct host access to local Postgres or Redis, opt in with the host-port override and choose unique ports for each Compose project:

```bash
POSTGRES_HOST_PORT=55432 REDIS_HOST_PORT=56379 \
  docker compose -f docker-compose.yml -f docker-compose.host-ports.yml up -d postgres redis
```

For shared or managed infrastructure outside the default Compose project, set `COMPOSE_INFRA_MODE=external` and configure `DATABASE_URL` / `REDIS_URL` to point at reachable external services. Operator lifecycle commands then use `docker-compose.external-infra.yml` and do not start local Postgres or Redis.

For private tailnet access without installing Tailscale on the host, open the operator console locally and use Tailscale Access. The console manages the `tailscale-operator-console` Compose sidecar, which shares the operator-console network namespace and serves the local console through Tailscale Serve. Public calendar subscriptions are exposed by the separate `tailscale-calendar-funnel` sidecar and default `wa-bot-calendar` hostname, keeping Funnel ingress DNS away from the private console hostname. If `TAILSCALE_AUTHKEY` is unset, the page shows the Tailscale login URL from the sidecar; after approval, use Connect again to finish Serve setup. The `tailscale-state` and `tailscale-calendar-state` Docker volumes preserve those sidecar identities across restarts.

The mock runtime is the default for dry local platform testing. When `ENABLE_WHATSAPP_RUNTIME=true`, `WA_PRIMARY_TRANSPORT_PROVIDER=whatsmeow` is the default live transport owner. The selected primary-eligible socket provider owns inbound events, readiness, and stable operations. Provider preference is primary provider, secondary socket providers, then WhatsApp Web providers; non-primary providers remain on-demand feature providers, with Web excluded from primary-provider selection. Future socket libraries can be added as provider bindings/metadata without adding platform-level provider enums. Feature providers stop after `WA_WEB_FEATURE_IDLE_TIMEOUT_MS` of idle time. Set the timeout to `0` to keep feature providers warm until bot shutdown. To link a real WhatsApp session, open WhatsApp Accounts & Providers, choose a primary socket provider, then start QR linking or request a pairing code. QR linking does not require an operator-entered account phone or display name; pairing-code login asks only for the phone number WhatsApp needs to issue the code. The first primary-provider ready event creates or reuses the durable `WhatsAppAccount`.

The operator console's WhatsApp Web page is a separate plain Chromium session for in-console verification of the real WhatsApp Web UI. It uses its own persisted profile volume, starts lazily from the page or optional overlay, and does not become a bot transport provider.

## Persistent Volumes

Compose creates named volumes for runtime state. Named runtime-binding projects mount these same volumes through `WABP_SHARED_VOLUME_PREFIX`, which defaults to `whatsapp-bot-platform`.

- `postgres-data`: PostgreSQL data when `COMPOSE_INFRA_MODE=local`.
- `redis-data`: Redis data when `COMPOSE_INFRA_MODE=local`.
- `whatsapp-auth`: WhatsApp Web feature-provider LocalAuth session files. Whatsmeow device state is stored in SQL.
- `operator-console-whatsapp-web`: plain WhatsApp Web browser profile used by the operator-console page and optional overlay.
- `media-storage`: downloaded/generated media storage.
- `plugin-installations`: installed plugin packages.
- `plugin-databases`: plugin-owned SQLite databases.
- `app-logs`: bot/operator logs.
- `app-tmp`: temporary runtime files.
- `tailscale-state`: private operator-console Tailscale identity.
- `tailscale-calendar-state`: public calendar Funnel Tailscale identity.
- `backups`: local backup output.

Do not delete `whatsapp-auth` unless you intend to relink or repair the WhatsApp Web feature provider. Do not delete `operator-console-whatsapp-web` unless you intend to log the operator-console plain WhatsApp Web browser out. Hybrid transport stores whatsmeow device state in the configured SQL store and keeps Web LocalAuth files in the auth volume only for Web-backed features. Backups may include secrets or auth material. Plugin installations execute trusted Node code when loaded. The operator console can control Docker through `/var/run/docker.sock`, so console access is host-level administrative access.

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

The operator console binds to `0.0.0.0` inside the container so Docker can publish it to the host. Keep the host-side port bound to localhost or a private interface unless it sits behind a trusted private network, and always replace the placeholder operator-console token before use.

The operator-console service mounts `/var/run/docker.sock` so console lifecycle actions can start, stop, and migrate Compose services. Treat operator-console access as host-level administrative access.

The real WhatsApp runtime uses the unofficial whatsmeow client for runtime ownership, with Chromium-backed WhatsApp Web started only for feature-gap probes. Use a dedicated WhatsApp session and keep the SQL store and Web auth volumes private.
