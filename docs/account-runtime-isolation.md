# WhatsApp Account, Session, And Runtime Isolation

The platform separates durable WhatsApp identity, linked-device auth state, and the concrete running process:

```text
WhatsAppAccount(id=account-a, wid=351...@c.us)
  -> scopes, plugin config, policy, locale, archive policy
  -> WhatsAppSession(id=session-phone-1, whatsmeowStore=SQL, webFeatureAuthPath=...)
  -> RuntimeBinding(id=account-a, whatsAppSessionId=session-phone-1, envFile=.env.account-a)
```

`WhatsAppAccount` owns the durable WhatsApp WID and all account behavior: scopes, runtime settings, plugin identity config, quota/account policy, language preferences, archive policy, and processing receipts. Operators do not need to predeclare the account phone number or display name for primary linking; an unbound `WhatsAppSession` can start QR linking on the bot's one WhatsApp connection (whatsmeow), and the first ready identity creates or reuses the account. Pairing-code linking still asks for a phone number because WhatsApp requires it to issue the code, but that value is linking input rather than operator-authored account identity. `WhatsAppSession` owns one linked-device session record: linker state, QR/pairing-code state, logs, role, whatsmeow SQL device state, and optional WhatsApp Web feature-provider auth storage. Multiple sessions may attach to the same account WID, matching WhatsApp's linked-device model, but only one `RuntimeBinding` is runnable for the account.

Bots have no secondary providers since 12-09. The one other provider link, `web`, belongs to the operator console's WhatsApp Web viewer and attaches under an existing `WhatsAppAccount` through `WhatsAppProviderLink`; it cannot create the durable account root.

`RuntimeBinding` attaches one account to one selected session, env file, runtime bridge URL, process, and `RuntimeBindingConfig`. If an account should behave differently in different groups, scopes and plugin-scope config express that behavior directly under the account.

## Processing

Scopes decide which groups and workflows are active for the account. There is no separate behavior-routing table or reusable behavior-template layer.

Two account-level receipts provide dedupe:

- archive receipts dedupe archive capture once per account/message
- processing receipts dedupe command/plugin handling once per account/message

An enabled central Topomare MFA receiver additionally owns account-scoped,
HMAC-only OTP delivery receipts and fixed-window rate counters. These rows never
contain the bearer, code, raw recipient, provider JID/message ID, or rendered
message and are not a cross-account dedupe boundary. The stable fingerprint-key
namespace is recorded on every row and checked at startup. Receiver host paths
are binding-specific settings: reconciliation must never inherit one selected
sender's secret mounts through the operator-console process environment or copy
them to another account runtime.

Runtime leases elect the active processor for the account runtime. A stale lease can be taken over after the lease timeout.

## Runtime Selection

In a standalone installation you don't write these files. The console writes
one env file per account under `WABP_RUNTIME_CONFIG_ROOT` (`/runtime-bindings`
in the containers), and the `lifecycle-broker` container starts that account's
bot as its own Compose project, `<prefix>-<env file key>`.

- `WABP_BOT_PROJECT_PREFIX` sets the prefix (default `wa-bot`). Set it when two
  installations share one Docker host.
- `WABP_BOT_COMPOSE_OVERLAY`, an absolute path, adds an installation-wide
  Compose file to every bot, for example resource limits.

The console calls its bots over the Compose network with the per-installation
internal token (`BOT_INTERNAL_ADMIN_TOKEN_FILE`, created in the instance-data
volume on first start).

Each development `.env` or `.env.*` file, and each production broker-owned
`.env.bot-<binding-id>` descriptor, selects:

- `WHATSAPP_SESSION_ID`
- `RUNTIME_BINDING_ID`
- `WHATSAPP_ACCOUNT_ID`
- `APP_PORT`
- `ACCOUNT_RUNTIME_HOST_PORT`
- `APP_BASE_URL`

Named env files run through a distinct Compose project:

```bash
docker compose --env-file .env.session-a -p wa-bot-session-a up -d bot
```

`APP_PORT` is the listener inside the account-runtime container.
`ACCOUNT_RUNTIME_HOST_PORT` is recorded with each account. The standalone base
file doesn't publish it. In the maintainers' production deployment it is the
required, explicit host listener used by a gateway or host-side operator
process: the production overlay publishes it only on `127.0.0.1`, with no
default and no fallback to `APP_PORT`. Named
runtimes must have unique `RUNTIME_BINDING_ID`, `WHATSAPP_ACCOUNT_ID`,
`ACCOUNT_RUNTIME_HOST_PORT`, `APP_BASE_URL`, and Compose project names. One
runtime binding owns one WhatsApp account; switching the selected linked-device
session for that account updates the binding instead of creating another
behavior layer.

Managed allocation begins at host port `3220`. In the Topomare deployment,
Central Topomare reserves host ports `3200` and `3210` through `3213` for its
API, Hub, Catalog, Rockdev, and media gateway, so none may be assigned to a WABP
account runtime. Existing
runtime env files must be given an explicit `ACCOUNT_RUNTIME_HOST_PORT` before
their next recreate; there is no legacy env alias or inferred compatibility
value.

### Production host safety (Topomare deployment)

A legacy container discovered with host port `3200` published on a wildcard
address must not remain reachable while its immutable replacement is prepared.
Install the reviewed host safety net before continuing:

```bash
sudo ops/release/wabp-account-runtime-port-guard.sh install
sudo /usr/local/libexec/topomare-wabp/wabp-account-runtime-port-guard.sh validate
```

The guard drops non-loopback host input to TCP `3200` and forwarded Docker
traffic whose connection was DNATed to TCP `3200`; direct traffic on a private
Docker network is not treated as a published-host flow. The systemd unit is
ordered before Docker and the Docker drop-in requires it, so a boot fails
closed if the reviewed nftables policy cannot be installed. The Docker
pre-start hook reapplies and validates the exact policy on every daemon start,
even when the oneshot guard unit was already active. This guard is a
containment boundary, not permission to keep the legacy runtime: the managed
bot still must be recreated through the immutable release path with its
explicit host port at or above `3220` bound only to `127.0.0.1`.

Before assembling a release across the Topomare repositories, validate that
all documented host listeners remain unique:

```bash
TOPOMARE_PLATFORM_ROOT=/path/to/topomare-platform \
CLIMBING_INGEST_ROOT=/path/to/climbing-guide-ingest \
npm run topomare:port-plan:check
```

The check is fail-closed: missing, duplicate, non-numeric, out-of-range, or
colliding assignments in any required example manifest reject the release.

### Shared infrastructure

The default development `.env` Compose project owns local `postgres` and `redis`. Named runtime bindings use `COMPOSE_INFRA_MODE=external` and project-scoped Docker network aliases such as `wabp-whatsapp-bot-platform-postgres` and `wabp-whatsapp-bot-platform-redis`, so they update the intended operator-console database instead of accidentally resolving another bot project's database. They also mount the same persistent volumes through `WABP_SHARED_VOLUME_PREFIX`, including WhatsApp Web feature-provider auth storage; whatsmeow device state is shared through the configured SQL store. Keep `WABP_POSTGRES_NETWORK_ALIAS`, `WABP_REDIS_NETWORK_ALIAS`, and `WABP_BOT_NETWORK_ALIAS` unique for every Compose project attached to the shared integration network.

`COMPOSE_INFRA_MODE=external` is also for deployments where `DATABASE_URL` and `REDIS_URL` point to managed services outside the Compose project. The development operator lifecycle and production attested `account-run` host launcher use `docker-compose.external-infra.yml`, skip local `postgres`/`redis` startup, run migrations against the configured database, then start the bot. The production console has no Docker API access. It sends only the allowlisted action, runtime-binding ID, request ID, and expected coordinated-release digest over `/run/topomare/wabp/lifecycle.sock`; the root-owned broker validates peer credentials and resolves the descriptor through its least-privileged database view before invoking the immutable release plan.

## Storage

Whatsmeow device state is stored in the configured SQL store. WhatsApp Web LocalAuth is session-scoped by default for feature-provider operations:

```text
/app/data/wwebjs_auth/sessions/<WHATSAPP_SESSION_ID>
```

Custom `WA_LOCAL_AUTH_PATH` values are allowed for the console viewer's WhatsApp Web profile, but they still belong to the selected linked-device session. There is no profile-scoped legacy LocalAuth path, and LocalAuth is not the owner of whatsmeow device state.

## Shared Database

Shared-DB tenancy is scoped by `runtimeBindingId` for concrete runtime observations and by `whatsAppAccountId` for durable account behavior and policy:

- `RuntimeBinding`, `GroupRegistry`, `IdentityAccessRecord`, quotas, flow state, archived WhatsApp chat/message rows
- `WhatsAppAccount`, `RuntimeBindingConfig`, `RuntimeSetting`, scopes, subowners, plugin identity config, and locale preferences
- account archive/processing receipts and runtime leases

These rows remain global in shared-DB mode and are not a hard isolation boundary:

- `WaIdentity`, `WaIdentityAlias`, and `WaContactSnapshot`
- `BotSetting`
- `PluginInstallation`, `PluginRegistrySource`, plugin package metadata, and plugin data records without a scope
- Audit rows without a scoped or grouped target

Hard isolation means running a separate platform deployment with its own operator console, Postgres, Redis, logs, whatsmeow SQL state, and WhatsApp Web feature-provider auth storage.

## Moving a community to another account

A scope can move to another bot account and keep its ID, settings and links:
Settings → Bot crews → **Move a community** in the console (`scope.transfer.*` actions), or the CLI
`node dist/src/tools/scopeAccountTransfer.js`.

1. **Plan** only reads. It returns a fingerprint and any blockers.
2. **Apply** refuses unless the scope still matches the reviewed fingerprint
   and the plan has no blockers. The receiving account's plugins hear about the
   move through the `onScopeTransfer` hook.
3. **Plugin jobs** (`jobs-move`) and **plugin databases** move in their own
   steps. Moving databases (`data-plan`, `data-adopt`) is for replacing the
   source bot as a whole; adopting keeps a backup of the target's files.
4. **Rollback** undoes an applied transfer.

The plan blocks a move while:

- the source runtime is still set to run;
- the target account has no linked bot identity;
- some of the scope's group links aren't on the source binding, or the target
  already has links for the scope;
- links were derived by the host rather than by a plugin;
- outgoing messages to the scope's chats are still pending on the source.

It also blocks while the source bot holds a platform role for the scope. That
covers serving the scope on the members' archive website, and sending login
codes and registrations for it. Move those roles to the target first, or the
source bot cannot start after the move.

## Crews: employer and worker bots

An employer bot account can have worker accounts (Settings → **Bot crews**;
`crew.*` actions). Each worker has duties:

- **Standby** sends nothing. The console shows how ready the worker is to take
  the employer's place: running, a member and admin of the employer's managed
  groups, and no configuration drift. A takeover is a "Move a community" to
  the worker. `crew.employer.swap` then makes the worker the employer and
  turns the old employer into a standby worker.
- **Private messages** sends a share of the employer's background private
  messages. The employer picks a sender for each recipient at send time:
  - someone who already talks to the employer stays with it;
  - anyone else gets a stable order over the employer and its
    private-message workers, and the first one whose own limits allow a send
    right now sends it.

  So a crew multiplies capacity without raising any one number's rate. A
  message a worker hasn't sent in time goes back to the employer. When nobody
  can send, the message waits with the employer, as before.

Plugins see the crew through `operator.crewWorkers()` (see
[Plugin runtime](plugin-runtime-v0.2.md#crews-and-host-contracts)).

### Crew roles: failing over a service

Some services other systems depend on belong to the crew, not to one bot. A
deployment declares them as crew roles (`DeploymentIntegration.crewRoles`; the
Topomare deployment has one, `login-codes`). Each account runtime answers
`GET /.well-known/wabp-crew-role?role=<role>` with whether it can serve the
role now and how much it should be preferred: the employer (or a bot without a
crew) first, then a standby worker. A worker without the standby duty never
serves a role.

On the host, the crew relay (`wabp-crew-relay`, from
`src/platform/transport/whatsmeow/cmd/wabp-crew-relay`, unit
`ops/portability/systemd/topomare-wabp-crew-relay.service`) holds the role's fixed
loopback port and asks every listed bot every 2 seconds:

- it sends requests to the most preferred ready bot: the employer while it is
  ready, otherwise a ready standby, at once;
- it goes back to the employer only after it has been ready for 30 seconds;
- it tries the next bot only when a request was certainly not taken: the
  connection was refused, or the bot answered 503 with
  `wabp-crew-retry: unclaimed`. Any other answer is passed on as it is, so a
  login code is never sent twice. A bot that fails a request in any other way
  is taken out at once, so the next request goes to the standby;
- it answers `/health` and `/.well-known/wabp-crew-relay` (who serves now)
  itself, and refuses `/internal/`;
- a file named after a bot's binding id in its drain directory takes that bot
  out by hand.

Its configuration (`/etc/topomare/wabp/crew-relay.json`, root-owned, handed to
the unprivileged relay as a systemd credential) lists the
roles, each with its listen address and the bots in order, by binding id and
loopback origin. A standby carries the role's own settings ahead of time on
its own host port; for its readiness it also counts the employer's
communities, read with the employer's own settings. When a standby serves a
relayed request, Bot crews shows "Served login codes …" on it, and the audit
log gets `runtime.crew.role_served_by_standby` once per stretch.

