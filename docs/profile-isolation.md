# WhatsApp Account, Session, And Runtime Isolation

The platform separates the WhatsApp account identity from each linked-device auth session:

```text
WhatsAppAccount(id=account-a, wid=351...@c.us)
  -> WhatsAppSession(id=session-phone-1, whatsmeowStore=SQL, webLocalAuthPath=...)
      -> RuntimeBinding(id=binding-gallery, botProfileId=gallery-profile)
  -> WhatsAppSession(id=session-phone-2, whatsmeowStore=SQL, webLocalAuthPath=...)
      -> RuntimeBinding(id=binding-events, botProfileId=events-profile)
```

`WhatsAppAccount` owns the durable WhatsApp WID. `WhatsAppSession` owns one linked-device session record: linker state, QR/pairing-code state, logs, role, whatsmeow SQL device state, and optional WhatsApp Web feature-provider auth storage. Multiple sessions may attach to the same account WID, matching WhatsApp's linked-device model.

`BotProfile` owns reusable bot behavior and config. `RuntimeBinding` attaches one WhatsApp session to one bot profile and one env/runtime.

## Account Routing

When several linked-device sessions see the same WhatsApp traffic, account routes decide which bot profile handles a workflow:

- default route: fallback owner for traffic without a more specific match
- chat route: exact group/private chat ID owner
- command-prefix route: command namespace owner such as `/gallery`

Routes point to a bot preset and can optionally record a scope ID. The target preset must own that scope. Routing is account-scoped, so a message seen by several linked devices is handled by the routed bot profile only.

Two account-level receipts provide dedupe:

- archive receipts dedupe archive capture once per account/message
- processing receipts dedupe command/plugin handling once per account/message

Runtime leases elect one active processor per account/workflow key. This allows duplicate linked-device sessions for the same preset to act as standby sessions without double-processing. A stale lease can be taken over after the lease timeout.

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

Named runtimes must have unique `RUNTIME_BINDING_ID`, `APP_PORT`, `APP_BASE_URL`, and Compose project names. Multiple runtime bindings may share one `WhatsAppAccount` through different `WhatsAppSession` records. Only one runtime for the same linked-device session may be running while linking or using WhatsApp.

The default `.env` Compose project owns local `postgres` and `redis`. Named `.env.*` runtime bindings use `COMPOSE_INFRA_MODE=external` and project-scoped Docker network aliases such as `wabp-whatsapp-bot-platform-postgres` and `wabp-whatsapp-bot-platform-redis`, so they update the intended operator-console database instead of accidentally resolving another bot project's database. They also mount the same persistent volumes through `WABP_SHARED_VOLUME_PREFIX`, including WhatsApp Web feature-provider auth storage; whatsmeow device state is shared through the configured SQL store. Keep `WABP_POSTGRES_NETWORK_ALIAS`, `WABP_REDIS_NETWORK_ALIAS`, and `WABP_BOT_NETWORK_ALIAS` unique for every Compose project attached to the shared integration network.

`COMPOSE_INFRA_MODE=external` is also for deployments where `DATABASE_URL` and `REDIS_URL` point to managed services outside the Compose project. The operator lifecycle uses `docker-compose.external-infra.yml`, skips local `postgres`/`redis` startup, runs migrations against the configured database, then starts the bot.

## Storage

Whatsmeow device state is stored in the configured SQL store. WhatsApp Web LocalAuth is session-scoped by default for feature-provider operations:

```text
/app/data/wwebjs_auth/sessions/<WHATSAPP_SESSION_ID>
```

Custom `WA_LOCAL_AUTH_PATH` values are allowed for the Web feature provider, but they still belong to the selected linked-device session. There is no profile-scoped legacy LocalAuth path, and LocalAuth is not the owner of whatsmeow device state.

## Shared Database

Shared-DB tenancy is scoped primarily by `runtimeBindingId` for runtime observations, by `botProfileId` for reusable behavior/config, and by `whatsAppAccountId` for account-level routing/dedupe:

- `RuntimeBinding`, `GroupRegistry`, `IdentityAccessRecord`, quotas, flow state, archived WhatsApp chat/message rows
- `BotProfile`, `BotProfileConfig`, `RuntimeSetting`, scopes, subowners, plugin identity config, and locale preferences
- `WhatsAppAccountRoute`, account archive/processing receipts, and runtime leases

These rows remain global in shared-DB mode and are not a hard isolation boundary:

- `WaIdentity`, `WaIdentityAlias`, and `WaContactSnapshot`
- `BotSetting`
- `PluginInstallation`, `PluginRegistrySource`, plugin package metadata, and plugin data records without a scope
- Audit rows without a scoped or grouped target

Hard isolation means running a separate platform deployment with its own operator console, Postgres, Redis, logs, whatsmeow SQL state, and WhatsApp Web feature-provider auth storage.
