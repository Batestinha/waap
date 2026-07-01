# WhatsApp Session And Runtime Isolation

The platform treats the WhatsApp connection as the primary durable identity:

```text
WhatsAppSession(id=session-a, wid=...)
  -> RuntimeBinding(id=binding-1, botProfileId=profile-1)
  -> RuntimeBinding(id=binding-2, botProfileId=profile-2)
```

`WhatsAppSession` owns the live WhatsApp WID, linker state, QR/pairing-code state, logs, and LocalAuth path. One WID cannot be claimed by two WhatsApp sessions.

`BotProfile` owns reusable bot behavior and config. `RuntimeBinding` attaches one WhatsApp session to one bot profile and one env/runtime.

## Runtime Selection

Each `.env` or `.env.*` file selects:

- `WHATSAPP_SESSION_ID`
- `RUNTIME_BINDING_ID`
- `BOT_PROFILE_ID`
- `APP_PORT`
- `APP_BASE_URL`

Named env files run through a distinct Compose project:

```bash
docker compose --env-file .env.session-a -p wa-bot-session-a up -d bot
```

Named runtimes must have unique `RUNTIME_BINDING_ID`, `APP_PORT`, `APP_BASE_URL`, and Compose project names. Multiple runtime bindings may share one `WHATSAPP_SESSION_ID`, but only one runtime for a session may be running while linking or using WhatsApp.

`COMPOSE_INFRA_MODE=local` is the default. In local mode, named runtimes start their own project-scoped `postgres` and `redis` services and volumes. The base Compose file does not publish those services to host ports; use `docker-compose.host-ports.yml` with unique `POSTGRES_HOST_PORT` and `REDIS_HOST_PORT` values only when host-side DB/Redis tools need direct access.

`COMPOSE_INFRA_MODE=external` is for deployments where `DATABASE_URL` and `REDIS_URL` point to shared or managed services outside the Compose project. The operator lifecycle uses `docker-compose.external-infra.yml`, skips local `postgres`/`redis` startup, runs migrations against the configured external database, then starts the bot.

## Storage

LocalAuth is session-scoped by default:

```text
/app/data/wwebjs_auth/sessions/<WHATSAPP_SESSION_ID>
```

Custom `WA_LOCAL_AUTH_PATH` values are allowed, but they still belong to the selected WhatsApp session. There is no profile-scoped legacy LocalAuth path.

## Shared Database

Shared-DB tenancy is scoped primarily by `runtimeBindingId` for runtime observations and by `botProfileId` for reusable behavior/config:

- `RuntimeBinding`, `GroupRegistry`, `IdentityAccessRecord`, quotas, flow state, archived WhatsApp chat/message rows
- `BotProfile`, `BotProfileConfig`, `RuntimeSetting`, scopes, subowners, plugin identity config, and locale preferences

These rows remain global in shared-DB mode and are not a hard isolation boundary:

- `WaIdentity`, `WaIdentityAlias`, and `WaContactSnapshot`
- `BotSetting`
- `PluginInstallation`, `PluginRegistrySource`, plugin package metadata, and plugin data records without a scope
- Audit rows without a scoped or grouped target

Hard isolation means running each WhatsApp session with its own Compose project and its own Postgres, Redis, logs, and WhatsApp auth storage.
