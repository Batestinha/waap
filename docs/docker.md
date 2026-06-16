# Docker Runtime

Docker Compose is the required runtime for long-running platform services:

- `bot`: the WhatsApp bot-instance runtime.
- `operator-console`: the local/private management console.
- `postgres`: durable platform state.
- `redis`: BullMQ jobs and plugin ephemeral state.
- `migrate`: one-shot Prisma migration helper.
- `worker`: optional separate job worker for deployments that do not want jobs embedded in the bot process.

The image installs Debian Chromium and points `whatsapp-web.js` at it through `PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium`. Puppeteer browser download remains disabled by `.npmrc`. Direct host starts of the bot runtime, operator console, and standalone worker are intentionally blocked; use the Compose services below.

## Quick Start

```bash
cp .env.docker.example .env.docker
# Edit secrets, OPERATOR_CONSOLE_ADMIN_TOKEN, BOT_INTERNAL_ADMIN_TOKEN, and WA_PAIRING_PHONE_NUMBER when enabling WhatsApp.
docker compose build
docker compose --profile tools run --rm migrate
docker compose up bot operator-console
```

The bot runtime is published on `http://localhost:3000`, and the operator console is published on `http://localhost:3100`.

Keep `ENABLE_WHATSAPP_RUNTIME=false` for dry local platform testing with the mock transport. To link a real WhatsApp account, set:

```env
ENABLE_WHATSAPP_RUNTIME=true
WA_LINK_METHOD=pairing_code
WA_PAIRING_PHONE_NUMBER="+1 202 555 0108"
```

Then restart the bot and read the pairing code from container logs:

```bash
docker compose logs -f bot
```

## Persistent Volumes

Compose creates named volumes for runtime state:

- `postgres-data`: PostgreSQL data.
- `redis-data`: Redis data.
- `whatsapp-auth`: WhatsApp LocalAuth session files.
- `media-storage`: downloaded/generated media storage.
- `plugin-installations`: installed plugin packages.
- `app-logs`: bot/operator logs.
- `app-tmp`: process PID and temporary files.
- `backups`: local backup output.

Do not delete `whatsapp-auth` unless you intend to relink the WhatsApp device.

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

Do not run `npm run dev`, `npm run operator-console`, or `npm run worker` on the host. Those entrypoints assert that they are running inside the container runtime.

## Security Notes

The operator console binds to `0.0.0.0` inside the container so Docker can publish it to the host. Keep the host-side port bound to localhost or a private interface unless it sits behind a trusted private network, and always replace the placeholder operator-console token before use.

The real WhatsApp runtime uses unofficial WhatsApp Web automation. Use a dedicated bot account and keep the auth volume private.
