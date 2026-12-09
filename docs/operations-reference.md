# WABP operations reference

> This reference grew with the maintainers' production deployment (Topomare)
> and covers it in detail. To install WABP yourself, start with the
> [README](../README.md); settings named `TOPOMARE_*`, and the release
> boundary, apply only to that deployment. [docs/README.md](README.md) maps
> the rest of the documentation.

A reproducible TypeScript/Node.js WhatsApp bot hosting platform. It ships with a built-in admin/control bot, an account runtime, durable platform services, an operator console, and the bundled AI Assistant plugin. Optional plugins are downloaded from WABS when installed. The default live transport is hybrid: the configured primary socket provider owns the live event loop and stable WhatsApp operations, while non-primary providers start on demand for feature coverage. The platform uses Prisma/PostgreSQL for durable state, Redis/BullMQ for jobs, Fastify for HTTP surfaces, Zod for validation, Pino logging, and Vitest tests.

## Disclaimer

whatsmeow and `whatsapp-web.js` are unofficial WhatsApp clients. Using either may violate WhatsApp platform rules and can result in rate limits, account limitations, or loss of access. This project intentionally does not implement ban evasion, anti-detection behavior, spam, or mass unsolicited messaging. Access inventory can read the WhatsApp session's current contact list for bot-admin inspection and onboarding authorization. Use a dedicated WhatsApp session and understand the risk before enabling the real WhatsApp runtime.

## Architecture

```text
Account Runtime
  -> Platform Transport Adapter
  -> Message Normalizer
  -> Admin Bot Router / Flow Engine
  -> Platform Governance / Policy Services
  -> Plugin Runtime
  -> Jobs / Outbox / Audit
  -> Database
```

Business logic lives outside the WhatsApp adapters. Platform services and plugins depend on contracts such as `TransportAdapter`, not on whatsmeow or `whatsapp-web.js`, so stable operations can move between transports without changing plugin or platform domains.

The repository has a deliberate split:

- `src/runtime/accountRuntime`: executable account process, HTTP runtime bridge, and message loop.
- `src/adminBot`: built-in admin/control bot command router, flows, command metadata, and command handlers.
- `src/platform`: shared platform substrate: config, transport, database, governance, audit, jobs, outbox, operator console, security, settings, and plugin runtime.
- `src/platform/pluginRuntime`: plugin contracts, registry, lifecycle manager, event runtime, controlled actions, and plugin job support.
- `src/plugins/official`: the bundled AI Assistant plugin.
- `packages/plugin-sdk`: versioned host capabilities for plugins developed in independent repositories.
- [WABS](https://github.com/Batestinha/wabs): the external registry of optional plugin metadata and immutable package URLs. Optional implementations and their dependencies are absent from the WABP image.

Plugins export a `BotPlugin` with a manifest, optional command registration, and optional runtime event hooks. Bundled first-party plugins are assembled in `src/platform/pluginRuntime/registry.ts`; installed runtime plugins are discovered from persisted `PluginInstallation` records after package and trust checks. See `docs/plugin-runtime-v0.2.md` for the event/action/job model, `docs/wabs.md` for WABS (WhatsApp Bot Store), and `docs/official-plugins.md` for bundled plugins and the independent optional repositories.

## Required Docker Setup

A standalone installation is `docker compose up -d --build` with the base file;
see the [README](../README.md#quick-start). The commands below are the source
path for the maintainers' deployment, which adds its Topomare integrations:

```bash
git clone <repo-url>
cd whatsapp-bot-platform
cp .env.docker.example .env
# Set PIWIGO_WABP_CONFIG_GID to the group that owns the Gallery integration secret files.
# Configure the exact Topomare console owner, canonical HTTPS origin, and session projection URL.
docker compose build
docker compose --profile tools run --rm migrate
docker compose up operator-console
```

Docker is the required runtime boundary for account bots, the operator console, and the standalone worker. Normal `docker compose up operator-console`, `npm run operator-console`, and `npm run worker` runs are image-backed. `npm run dev` starts an account bot only when the selected Compose env provides explicit `WHATSAPP_SESSION_ID`, `RUNTIME_BINDING_ID`, and `WHATSAPP_ACCOUNT_ID`; use `npm run dev:console` for console-only work. These dev commands opt into `docker-compose.dev.yml` for source bind mounts and watch commands. Vite still serves its development frontend at `http://localhost:5173`, but central authenticated API sessions are intentionally limited to the canonical HTTPS origin; use the canonical gateway for end-to-end authentication checks.

The app image includes the whatsmeow daemon and Debian Chromium for Web-backed feature coverage. It persists Web feature-provider auth, media, plugins, logs, temp files, and backups in named Docker volumes; whatsmeow device state is stored in SQL. Rebuild the image after dependency, Dockerfile, package-lock, OS package, or generated-runtime-file changes.

Run validation and one-off app commands inside the image:

```bash
docker compose run --rm operator-console npm test
docker compose run --rm operator-console npm run typecheck
docker compose run --rm operator-console npm run audit:export -- --since 2026-06-01
```

Before handoff, verify the affected image-backed service, for example `npm run verify:image:console` or `npm run verify:image:bot`. A passing dev bind-mounted run is not sufficient final verification.

See `docs/docker.md` for runtime, worker, migration, and real WhatsApp linking details.

## Exact release image boundary

Production cutover does not build or pull. After candidate images and state
rehearsals pass, `ops/release/image_manifest.py` records the exact clean Git
commit, application and operator-console references and local image IDs, all
three digest-pinned external images, hashes of `docker-compose.yml` and the
mandatory `docker-compose.production.yml`, and the fully rendered production
model. The two application references may intentionally
resolve to the same image ID because this repository has one final Dockerfile.

The manifest-gated launcher accepts only the reviewed Compose grammar and
reconstructs the command with the absolute canonical file and fixed project
name before executing `up -d --no-build --pull never`. The mandatory production
override removes every Compose build and host-gateway path. Mutable production
tags, `DOCKER_HOST`/`DOCKER_CONTEXT`, dirty or moved source, alternate Compose
files/profiles through the environment, `.env` image overrides, host or
loopback application dependencies, missing images, changed image IDs, and
rendered-model drift all fail before cutover. See the exact preparation,
recording, verification, and launch commands in [Docker Runtime](docker.md#exact-release-image-boundary).

The verified release context also governs every named account runtime created
by the operator console: it binds the per-account env/project/session/account
identity to the reviewed application digest and uses no-build/no-pull Compose
commands for migration, start, restart, and recycle. Local development remains
an explicit, separate source-building mode and may use local images and the
development host-gateway mapping.

## Configuration

`.env.docker.example` is the bootstrap/recovery template. Copy it to `.env` for local Compose overrides. The root env file should hold only values that must exist before the platform can read the database, reach Redis, expose the recovery console, resolve secrets, or find managed account runtime bridges. Account bot runtimes use account-specific env files that explicitly select `WHATSAPP_SESSION_ID`, `RUNTIME_BINDING_ID`, and `WHATSAPP_ACCOUNT_ID`; the console writes them (see [Accounts, sessions and runtimes](account-runtime-isolation.md#runtime-selection)), and the base Compose project starts no default WhatsApp bot.

Runtime policy belongs in the database and can be edited without a platform reboot where the setting is marked `no restart`. Runtime-binding settings are persisted in `RuntimeBindingConfig` and take effect after an account runtime restart. Platform bootstrap values still require a platform/operator-console restart. To seed the database with the current code defaults and any bootstrap identity from `.env`, run:

```bash
docker compose run --rm operator-console npm run config:import-env
```

Required bootstrap values are documented in `.env.docker.example`; Docker Compose also provides local defaults for Postgres, Redis, ports, and development-only placeholder secrets. The default Compose project owns Postgres, Redis, and the persistent auth/media/log volumes, but it does not own a runnable WhatsApp bot identity. Named WhatsApp runtime bindings use project-scoped Docker network aliases such as `wabp-whatsapp-bot-platform-postgres` and `wabp-whatsapp-bot-platform-redis` plus `WABP_SHARED_VOLUME_PREFIX` so they update the intended operator-console database, share whatsmeow SQL state, and see the same Web and Baileys feature-provider auth storage. Do not reuse generic aliases like `wabp-postgres`, `wabp-redis`, or `wabp-bot` across multiple Compose projects; set `WABP_POSTGRES_NETWORK_ALIAS`, `WABP_REDIS_NETWORK_ALIAS`, and `WABP_BOT_NETWORK_ALIAS` to unique project-scoped names. If host tools need direct DB/Redis access, opt in with `docker-compose.host-ports.yml` and unique `POSTGRES_HOST_PORT` / `REDIS_HOST_PORT` values. Normal mutable config is DB-backed through `RuntimeBindingConfig`, `RuntimeSetting`, `BotSetting`, plugin scope config, and domain tables.

In the Topomare deployment (`docker-compose.production.yml`), the Gallery integration's service-OAuth credential, legacy hosted-calendar publication credential, and Workspace connector client credential are separate, file-backed secrets. Set `PIWIGO_WABP_CONFIG_GID` to the numeric group ID that owns `PIWIGO_WABP_CONFIG_DIR`, for example with `docker exec <piwigo-container> stat -c %g /var/www/html/piwigo/local/config/topomare-wabp-gallery-service-oidc-client-secret`. Do not use a host-side user-namespace overflow ID such as `65534`. Compose grants that supplemental group to bot and worker processes while they continue to run as the non-root `node` user. Every configured secret file must be an exact absolute, non-symlink regular file with mode `0400`, `0440`, `0600`, or `0640`; an unsafe, unreadable, empty, or malformed file stops startup. `EVENT_CALENDAR_PUBLICATION_MODE=legacy|dual|workspace` controls the reversible calendar cutover: `dual` requires both publication paths, while `workspace` requires the complete Workspace client configuration and forbids mounting the legacy Piwigo publication secret. There is no direct secret environment variable or cross-purpose fallback.

The reverse Piwigo callback uses a different service identity. Configure the account runtime with `TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE=wabp-gallery-callback` and `TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID=topomare-piwigo-gallery-callback`; the existing `TOPOMARE_OIDC_ISSUER` supplies discovery and JWKS. WABP verifies public signing keys and must not mount or read Piwigo's `PIWIGO_TOPOMARE_CALLBACK_OIDC_CLIENT_SECRET_FILE`. The exact callback endpoint is `POST /integrations/piwigo/album-upload-observed`; it is not available through `/internal/admin/actions`. In that deployment, account-runtime containers require an explicit `ACCOUNT_RUNTIME_HOST_PORT`, published only on `127.0.0.1`; it has no default and never falls back to the container-internal `APP_PORT`. The standalone base file doesn't publish it.

Central Topomare authentication may use one selected account runtime only through the separate private `POST /v1/whatsapp/topomare-login-otp` receiver. It implements the exact Keycloak delivery contract, requires a dedicated receiver configuration GID, strict bearer and stable fingerprint-key files, plus an artifact-derived runtime receipt, authenticates and revalidates release evidence before parsing JSON, and returns an empty `204` only after a whatsmeow-pinned acknowledged send and durable HMAC-only receipt. The receiver is absent unless all three receiver files and the dedicated group are configured on that account binding. Rollback blanks the receiver GID, all three receiver host-source settings, and all three container-target settings together after disabling the upstream route; it never removes durable receipts. It is not a Piwigo authentication surface or a generic messaging API. The private TLS gateway prerequisite (port 443; `:8443` is only a retained rollback listener), file ownership, release-bound readiness, request/response details, rate limits, rollback, and audit-data boundaries are documented in [Topomare MFA WhatsApp Delivery](topomare-mfa-whatsapp-delivery.md).

Mock runtime is still used until `ENABLE_WHATSAPP_RUNTIME=true`. When the real runtime is enabled, `WA_PRIMARY_TRANSPORT_PROVIDER=whatsmeow` is the default provider id: the selected primary-eligible socket provider owns inbound runtime events, ready/disconnect state, stable sends, group metadata/admin operations, media downloads, deletes, quoted-chain reads, and archive history reads. Provider preference is the primary provider, then the secondary socket providers. Bots do not run WhatsApp Web: every transport operation, including conversation and contact operations, scheduled events, carousels and adding members with history, runs on whatsmeow or Baileys. The `web` provider link that the console lists belongs to the operator console's WhatsApp Web viewer, which links and logs out its own device; a bot never starts, pairs or unlinks it. Future socket libraries can be added as provider bindings/metadata without changing platform-level primary-provider enums. `WA_WEB_FEATURE_START_TIMEOUT_MS` and `WA_WEB_FEATURE_IDLE_TIMEOUT_MS` no longer have any effect. Start linking with **Connect account** in the operator console's outer **Accounts** drawer, then choose a primary socket provider. QR linking does not require an operator-entered phone number or display name. Pairing-code login asks only for the phone number needed to request that WhatsApp code, accepts international phone numbers with common formatting such as `+351 912 345 678`, and normalizes it before requesting one code at a time. Enter the displayed code from the dedicated WhatsApp session's linked-devices screen. The first successful primary-provider ready event creates or reuses a durable `WhatsAppAccount` for the account WID and attaches the `WhatsAppSession` linked-device session to it; mock transport startup does not claim a durable WhatsApp account. Feature-provider linking requires an existing account target. A session that is already bound to a non-mock WID still refuses to silently switch to a different WID.

All WhatsApp group and community control methods cross one mandatory, account-scoped governor at the shared transport-router boundary before provider selection. The governor serializes group-control work in admission order in the account runtime and applies the same policy to core services, jobs, admin flows, and plugins; ordinary message sends bypass this lane. By default, a completed mutation holds the lane for 2 seconds plus up to 500 milliseconds of jitter, while a completed group-control read holds it for 1 second. On top of that spacing, each kind of call goes at a rate per account, not against an hourly or daily budget (12-09): lookups one every 5 seconds with bursts of 10, group changes one every 10 seconds with bursts of 4, contact and account changes one every 10 seconds with bursts of 5, and group or community creations one an hour with bursts of 3, at least a minute apart ([private message safety](private-message-safety.md#pace-rates-not-quotas-12-09)). When one public operation expands into multiple provider-native mutations, the provider adapter also serializes those primitives and applies the same live mutation spacing and jitter between them.

Provider throttles are represented as structured `TransportRateLimitError` values. A provider-originated 429 rejects the current operation and opens an adaptive account cooldown; the governor does not replay that operation automatically. Create-group routing switches sockets only when the current provider proves it was unavailable before dispatch, never after an ambiguous provider outcome. If group creation itself succeeds but a participant result row is 429, the created-group result is returned without replay while the observation still opens the cooldown for subsequent traffic. The cooldown starts at 60 seconds, doubles for repeated strikes up to 15 minutes, adds up to 5 seconds of jitter, honors a longer provider `Retry-After`, and resets its strike count after 30 quiet minutes. Once a request reaches the head of the lane, it waits only when its remaining spacing or cooldown delay is within the configured eligibility-wait ceiling (10 seconds by default); queue backlog time is additional. A longer eligibility delay returns a structured local-cooldown error marked `not_attempted`, allowing best-effort callers to continue their lifecycle without guessing whether WhatsApp received a mutation. A plugin action refused this way waits in the bot's job queue (`plugin.deferredAction`) and runs when the pace allows, for up to 6 hours. Redis persists the account cooldown, strike count and pace buckets across runtime restarts; each Redis read or write is bounded to 2 seconds, and a failure opens a 60-second degraded circuit before another persistence probe while in-memory pacing and known cooldown state remain active. The live queue remains in process with the account's sole transport owner, so a standalone worker must not run concurrently against the same live linked-device session. Tune the live, no-restart account policy on Settings → **Delivery**. Standard is the default; Cautious doubles timings and halves bursts, and Extra cautious quadruples timings and quarters bursts, while the eligibility-wait ceiling remains 10 seconds. The main group covers spacing, the rates and bursts, and base cooldown; Advanced contains the other five controls.

Read receipts are a whatsmeow-owned platform operation with a live account policy on Settings → **Delivery** (formerly WhatsApp Accounts & Providers > Read Receipts). Group and private-chat selectors are independent. The default marks successfully processed messages in enrolled scoped groups and private messages from current members of those scoped groups; either selector can instead leave messages unread or cover all successfully processed chats of that type. Receipts are sent only after operational handling succeeds, are never sent for outgoing, duplicate, history, stale, update, system, ignored, or archive-only observations, and do not cause message handlers to replay if the receipt fails.

This governor reduces bot-generated bursts; it cannot guarantee zero 429 responses because WhatsApp's effective provider limits are undocumented, dynamic, and may include activity outside this client.

One provider-specific visibility limit remains: the upstream Baileys generic `groupCreate` API does not expose participant-row status attributes after parsing its create response. The platform still paces that operation and handles top-level structured throttles, but it cannot open cooldown from a participant-only 429 that Baileys did not return. Community-subgroup candidate creation uses the platform's strict response boundary and does preserve those rows.

For repeatable real-phone linking tests over ADB, use the [phone UI test driver](phone-ui-testing.md). It verifies the selected phone and WhatsApp account before entering the linked-device flow and supports private pairing-code input from the browser test context.

The operator console deletes account-local WhatsApp conversations through whatsmeow's native app-state operation. It works without a linked Web secondary, including after a group has been dismantled. Deletion uses a fixed message cutoff, preserves WABP archive data, and does not retry through another provider after an uncertain response. Retained archive data has its own explicit delete action.

The operator console also includes a plain `https://web.whatsapp.com` browser surface: each account's **WhatsApp Web** tab (Accounts → the account). It is separate from the bot transport stack and starts Chromium lazily only when the page or optional floating overlay requests it. The floating overlay is enabled by default and can be set to view-only, interactive, or locked mode from that page. Messages sent through this browser are ordinary WhatsApp Web actions and bypass bot plugin governance, bot rate limits, and command auditing.

WABP checks the published WhatsApp Web build hourly while the operator console is running. On the first observed Web build, each new public or linked build, and each operator console deployment, it runs the private-probe contract suite and Chromium checks for compact layout, touch, files and clipboard, workspace, Back navigation, and keyboard input. Failed suites retry on the next hourly check. **Operations → Attention** shows the failed check and build under the "WhatsApp problems" category and resolves the alert after recovery.

For checks against the signed-in WhatsApp UI, open **Accounts → WhatsApp Web → Session information** for each linked account to monitor and enable **Use this account for live compatibility checks**. WABP checks each selected account when added, every 24 hours, when the published build changes, and after an operator console deployment. Each live check measures the phone and desktop self-chat layout and checks private-probe availability. For a designated test account, the scheduler temporarily starts a stopped bot, waits for WhatsApp readiness, and stops it after the live checks. A bot already running stays up. Manual start, restart, and stop take precedence during a check. The console records temporary starts so it can finish cleanup after an interruption. The runtime Web provider returns to its normal idle timeout afterward. If the runtime reports that Web is idle, WABP runs the read-only probe detectors in the identity-verified test viewer. A capability that disappears after working on that account raises an alert. Setup and availability problems have separate notifications. When WhatsApp answers 429 (too many requests) to an account's Web session during a live check, WABP pauses that account's live checks as it pauses its own sends after WhatsApp throttles them: for 6 hours, doubled by each 429 within a day of the last, up to a day. A paused account gets no browser and no temporary bot start, even when the build or the viewer changes; its last results stand, and **Operations → Attention** shows the pause and when it ends. The account is checked again as soon as the pause is over. The machine Keycloak cohort can authenticate the WABP operator who selects the account. WhatsApp supplies its linked-device session.


Production allows up to 2 GiB RAM and 2 CPU cores for the console backend and this Chromium browser, with up to 512 MiB additional swap. Size the enclosing host service budget for the console plus the bot, PostgreSQL, and Redis; a smaller parent limit still constrains the browser. Browser crashes clear the displayed frame and report a failed session. Close and reopen the page or overlay to retry with the saved WhatsApp profile.

`WhatsAppAccount` is the durable WhatsApp WID and owns behavior, scopes, policy, plugin identity, locale preferences, archive policy, and its single runnable `RuntimeBinding`. `WhatsAppSession` is one linked-device/auth record: whatsmeow device state lives in the SQL store, while WhatsApp Web LocalAuth/RemoteAuth is feature-provider storage. `RuntimeBinding` is the concrete env/process binding for one account and one selected session. Scopes decide which groups and workflows are active for that account; there is no separate behavior-routing table or reusable behavior-template layer. Development uses `.env.*` files directly. Production stores mode-controlled `.env.bot-<binding-id>` descriptors under `/etc/topomare/wabp/runtime-bindings`; only the host lifecycle broker resolves and launches them. See `docs/account-runtime-isolation.md` for the account, session, runtime, Compose, and shared-DB boundaries.

`COMPOSE_INFRA_MODE=local` is the development default for the root `.env` project and starts local Postgres and Redis before migrations and bot startup. Named development env files and broker-launched production descriptors use external-infra mode against the configured project-scoped DB/Redis aliases. Set `COMPOSE_INFRA_MODE=external` in local `.env` only when `DATABASE_URL` and `REDIS_URL` point to services reachable from the app containers; lifecycle commands then use `docker-compose.external-infra.yml` and skip project-local Postgres/Redis startup.

`WA_REMOTE_AUTH_STORE_MODULE` and `WA_REMOTE_AUTH_BACKUP_INTERVAL_MS` configured whatsapp-web.js RemoteAuth for the bots' former Web feature provider. Bots no longer run WhatsApp Web, so they have no effect.

Baileys passkey-enforced linking requires an external WebAuthn assertion signer. Set `WA_BAILEYS_PASSKEY_SIGNER_MODULE` to a module that exports a signer function as `default`, `signPasskeyAssertion`, or `signer`; without it, passkey-required pairing is reported in transport status and cannot complete.

The operator console is started by Compose:

```bash
docker compose up operator-console
```

A standalone console serves the origins listed in `WABP_CONSOLE_PUBLIC_ORIGINS` (by default `http://localhost:3100` and `http://127.0.0.1:3100`). In the Topomare deployment its canonical browser origin is `https://wabp.topomare.de`. Its navigation, routes, refresh intervals, page labels, actions, and plugin pages are declared by backend/operator/plugin metadata and rendered by a small client renderer registry. New ordinary pages should use the safe generic renderers (`controls`, `resource`, or `workbench`); custom React renderers are reserved for first-party workflows that cannot be expressed with shared primitives. Installed plugin packages can contribute operator-console pages through `wa-plugin.json`, but only with safe generic renderers; package code cannot inject arbitrary JavaScript or React into the console. Plugins → Library & WABS owns discovery, registry sources, install/update, and package acquisition. The outer **Accounts** drawer owns account selection and phone linking. Rows show the WhatsApp display name, cached WhatsApp profile picture (initials when unavailable), phone number, connection state, and Running/Stopped badge. Each row’s gear opens the full-page **Account settings** workspace with Connection, Runtime, and WhatsApp Web tabs. The second rail contains WhatsApp, Plugins, Settings, and Operations for the selected account; tools that cover all accounts say so. Switching accounts clears account-specific chat, scope, dialog, and reply selections. Pending linking sessions remain available through **Finish linking**. In production those controls retain the attested release-mode checks and immutable, no-build/no-pull Compose commands also used by `ops/release/image_manifest.py account-run`. Bot-admin/domain operations belong in their domain pages.

Operator-console frontend additions should be built with Ant Design components and shared console primitives whenever practical. Prefer responsive lists, card-lists, description lists, trees, timelines, collapses, tabs, and workbench layouts for array data; use tables only for narrow, predictable datasets that do not create routine horizontal scrolling. Entity references such as users, groups, communities, scopes, profiles, sessions, accounts, and plugins should show human-readable labels first, with stable IDs as secondary reference text when useful. Add search or filtering for long lists, selectors with many choices, and workflows where operators locate entities by name or ID. Plugin operator-console controls must declare `ui.helpText`; the generic controls renderer displays it as a tooltip beside the label, and registry/package metadata without it is rejected. Action icons should follow the console's semantic set: cog/settings for manage, eye for view, pencil for edit, trash for delete, plus for add, refresh for sync, play/stop/restart for runtime controls, search for search, copy for copy, external-link for open, download for export, and shield-alert for dangerous or elevated actions. Avoid semantically duplicated controls or pages; reuse existing actions, metadata, renderers, and components unless a distinct workflow genuinely needs a separate surface.

`OPERATOR_CONSOLE_PORT` and `OPERATOR_CONSOLE_HOST` may be set in `.env` or the container environment, so multiple local Compose projects can run side by side when each profile has distinct published ports and `APP_PORT`. The old `PANEL_*` names are no longer read.

Operator-console actions that need live WhatsApp state are forwarded to the running bot over the bot app's internal runtime bridge at `APP_BASE_URL`. When `BOT_INTERNAL_ADMIN_TOKEN` is set, the bridge requires the same value in an internal header. When it is unset, the bridge accepts loopback callers only. Set `APP_BASE_URL` to a loopback or private-network URL reachable from the operator console process, and set `BOT_INTERNAL_ADMIN_TOKEN` when the bot app is reachable from anything other than local loopback.

Sign-in is pluggable: local accounts (the default), any OpenID Connect provider, or Topomare's central session; see [Operator console sign-in](operator-console-central-auth.md). With the `topomare-session` provider, the operator console accepts only the central Topomare browser session for the configured owner UUID. Every console/data API request is revalidated against the no-store central session projection; mutations additionally require the exact request origin and the central `x-topomare-csrf` double-submit token. There is no local token or anonymous console API fallback. WABP reaches Central only at `http://topomare-central-api:3200` on the external, internal-only `topomare-browser-control` Docker network; the session URL is pinned to the exact projection path and cannot be replaced with a public, host-gateway, loopback, or alternate service URL. WABP brokers the same-origin `/api/v1/auth/login`, `/api/v1/auth/callback`, and `/api/v1/auth/logout` paths to Central while preserving the canonical HTTPS host. App-managed Tailscale, alternate-host authentication and the remote-access setup UI have been removed. Owner-only local export and configured outbound calendar publication remain available.

WABS (WhatsApp Bot Store) is under Plugins → Library & WABS, with the tabs Installed, WABS, Updates and Sources. Sideload opens a focused installation drawer there. Old remote-access and secret-setup bookmarks redirect to Overview, Traffic status redirects to Traffic policy, and the old Sideload URL opens the WABS drawer.

Notifications are collected every 30 seconds independently of browser reads. Repeated problems retain their read/dismissed state, warnings and recoveries require 60 seconds of observation, and audit failures resolve after 15 quiet minutes. Problems, security changes and plugin updates are enabled by default; routine activity is opt-in. Category preferences are persisted, security changes are grouped in five-minute windows, and updates are grouped per plugin/version. The upgrade archives the previous feed once and starts a fresh audit cursor without replaying historical activity.

The exact gateway split, fail-closed session contract, configuration, and cutover checks are documented in [Operator console sign-in](operator-console-central-auth.md#topomare-central-session).

The console process may still bind privately behind the canonical domain gateway:

```env
OPERATOR_CONSOLE_HOST=0.0.0.0
OPERATOR_CONSOLE_PORT=3100
TOPOMARE_OPERATOR_CONSOLE_ORIGIN=https://wabp.topomare.de
TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID=<owner UUID>
TOPOMARE_OPERATOR_CONSOLE_SESSION_URL=http://topomare-central-api:3200/v1/integrations/operator-console/session
```

The console refuses broad binds such as `0.0.0.0` unless `OPERATOR_CONSOLE_ALLOW_BROAD_BIND=true` is explicitly set behind the domain gateway. Direct port exposure is not an authentication path.

The development operator console may mount `/var/run/docker.sock`. Production instead runs every WABP application process as reserved UID/GID 62003, drops all console capabilities, and mounts only `/run/topomare/wabp/lifecycle.sock`. The root-owned host broker authenticates that peer, resolves an allowlisted binding through a least-privileged PostgreSQL view, and executes only the immutable release gate with the signed coordinated-release digest. It rejects arbitrary paths, projects, commands, images, volumes, networks, and environment keys.

The canonical origin, owner UUID, central session endpoint, broker socket, and runtime root are coordinated deployment values and are not mutable console controls.

All production containers, including separate account runtimes, use `restart: "no"`. Only the storage-gated systemd lifecycle and attested host broker may start them; Docker restart policies must not bypass missing-storage admission. Each account's separate `Start on console boot` setting remains development-only when the console has local Docker lifecycle access.

Operator console growth is registry- and catalog-driven. Domain modules contribute a manifest and routes through the operator-console module registry, and the frontend discovers pages from `GET /api/v1/operator-console/manifest`. Controls and actions are described by `src/platform/operatorConsole/controlCatalog`; new knobs must register a descriptor or an explicit internal classification. See `docs/operator-console-control-catalog.md`.

Legacy host-process control is no longer supported. Host scripts are Compose wrappers, `.env` is bootstrap/recovery only, and long-running lifecycle operations must go through Docker Compose services rather than PID files or host Node process management.

## Commands

<!-- runtime-command-list:start -->
- `/help`
- `/whoami`
- `/am me`, `/am inspect`, `/am sources`, `/am explain`, `/am list`, `/am refresh`, `/am refresh-contacts`
- `/om new-owner`, `/om accept`, `/om refuse`, `/om block`, `/om unblock`, `/om list`, `/om revoke`
- `/so list`, `/so revoke`, `/so audit`
- `/gm status`, `/gm health`, `/gm leave`, `/gm restore`, `/gm ignore`, `/gm unignore`, `/gm ignored`
- `/audit recent`, `/audit search`, `/audit show`
- `/ops outbox`, `/ops outbox-show`, `/ops outbox-retry`
- `/chatarchive`
- `/subscriptions`
- `/plugin list`, `/plugin wabs`, `/plugin install`, `/plugin install-source`, `/plugin enable`, `/plugin update`, `/plugin disable`, `/plugin remove`, `/plugin removal-abandon`, `/plugin config`, `/plugin config-unset`, `/plugin config-reset`, `/plugin status`, `/plugin verify`, `/plugin trust`, `/plugin reload`, `/plugin explain`
- `/language list`, `/language install`, `/language validate`, `/language enable`, `/language disable`, `/language uninstall`, `/language set`, `/language reload`, `/language status`
- `/pm roles`, `/pm assignments`, `/pm overrides`, `/pm effective`, `/pm matrix`, `/pm who-can`, `/pm why`, `/pm simulate`
<!-- runtime-command-list:end -->

`/help` may be invoked by any known account in private chat or from a managed group. The bot continues the help conversation privately and normally returns one compact, localized feature index. Root, feature, and topic pages are replyable WhatsApp choices: vote in the poll when one is available, or reply to the numbered fallback with the local choice number. Quoted and unquoted private numeric replies both continue within the selected managed scope, while explicit paths such as `/help --page 2`, `/help community-admin`, `/help community-admin members`, and `/help community-admin remove` remain available. These paths move from feature to topic to exact usage, requirements, confirmation notes, and examples; `/help /admin remove` is an equivalent leaf lookup. Help keeps the whole list on one page whenever the numbered text fits the message budget. Each title is bold, with its description underneath and a blank line between entries. Longer lists page at entry boundaries. A leaf contains one action and at most three examples. The catalog resolves inherited plugin enablement and filters every node by invocation surface, access plane, principal, current group membership, effective permission, member-access configuration, and live bot capabilities. Features with no visible child are omitted, and danger/confirmation labels appear only where they help make a decision.

Natural-language questions such as `/help how do I remove someone?` first use deterministic exact/ranked matching. When the question is ambiguous and the scoped assistant is authorized and available, help-only AI may search the already-filtered catalog and select visible feature/topic IDs. Those IDs are validated before exact commands are rendered deterministically. Help mode has no command-execution or mutation tools and receives neither ambient conversation nor archive context; disabled assistants, denied access, quota exhaustion, and provider failures fall back to ranked deterministic results or the compact root. In a private chat with several eligible managed scopes, the bot opens a WhatsApp choice poll using human group/community names; prefixing `/help` with an exact human-readable name remains available, and internal scope IDs are never required.

`/chatarchive` starts a guided private browser over exactly the archived chats the caller may read. Choose scopes and chats, then download or search. `/chatarchive --search <query>` starts a literal, case-insensitive search immediately: in PM it searches all readable chats; in a group it searches that group's readable scope (or that group alone when unscoped). `/chatarchive --search --<groupname>-- <query>` narrows this to a named group, preferring an exact name and otherwise offering matching partial names. For example: `/chatarchive --search --Praia da California-- marés`. All group invocations continue privately. Search reports counts per conversation. A single match offers the full conversation, a snippet with 15 visible messages before and after, or both; identical full/snippet exports are sent only once. Multiple matches offer only the full conversation and explain how to refine. At that step, reply with a plain, more detailed query to search only the conversations already chosen, without repeating the command. `/back` restores the previous step/query and `/cancel` cancels. Finally choose PDF, HTML, or both. PDFs use phone-sized pages, readable text, and compact media. The old `/chatarchive search ...` syntax returns usage.

Community event commands use an explicit command family: `/event new` creates an event, `/event edit [event ID or title]` updates one through the same structured and location-disambiguation flow, `/event list` shows upcoming events, and bare `/event` shows usage. Every event is explicitly a day trip (at least one minute and less than 24 hours) or a multi-day event (24 hours through 30 elapsed days), with an exact end time; completion and subgroup cleanup are scheduled from that end instead of the start. Creation and editing start with the day-trip or multi-day choice. Creation then offers the choice to publish a poll or skip it and create the event group directly, for both day trips and multi-day events, before selecting a profile; editing reviews every applicable question with its saved answer shown beside the = shortcut. Replying = keeps that answer, including an unanswered optional field; numbered choices or a newly typed answer replace it. Multi-day events use date-only starts and skip the start-time question and later start-time agreement polls. Direct group creation uses the unplanned-event lifecycle. The template builder and real poll titles share date formatting: {startDate} and {endDate} use dd-mm-yy, with localized weekdays and matching numeric date parts in both previews. The creator can use `/event poll close [event ID or title]` to close an open attendance poll early for either event type, including polls replaced by an edit; multiple matching events use the searchable event picker. End-date templates can use `{{#if isMultiDay}} até {endDd}-{endMm}-{endYy}{{/if}}`; `isMultiDay` follows the selected duration option, while `{endDate}`, `{endTime}`, `{endWeekday}`, `{endYyyy}`, `{endHour}`, and `{endMinute}` expose the local end date and time. Event templates support validated nested `{{#if token}}…{{else}}…{{/if}}` blocks, so punctuation and time text can disappear together when an optional answer is absent. Profiles may separately opt new date-only events into a two-round private Poll Assistant workflow that lets rolling event-group participants choose the part of day and exact start time, uses an audited bot draw for ties, falls back to the organizer after zero responses, and keeps the calendar event tentative and date-only until agreement. Participant rounds wait for the first non-organizer response before starting their full configured response window, use a 120-minute activation timeout, obey Poll Assistant automation working hours, and fall back rather than shortening the window when it cannot fit before the event-day cutoff; organizer-only fallback rounds remain publication-anchored. Editing while the WhatsApp poll is open normally keeps the stable event and calendar identity while publishing a replacement poll and resetting responses. If the edited poll deadline has already passed, the same event instead converts durably to the unplanned-event route, ignores the retired poll's votes, and retains its event identity. Event-owned groups cannot be renamed through raw `/title`. Moving a closed-poll event into the past requires confirmation and keeps the configured post-end cleanup offset; cleanup runs immediately only when that calculated deadline has already elapsed. Cancellation is limited to events that have not ended. It durably retries deletion of tracked polls and announcements, records whether WhatsApp confirmed, merely accepted, or rejected each deletion, and posts one cancellation notice beside any artifact that remains unconfirmed after the retry window. The operator-console profile builder can atomically rename question keys and all stored/template references, and can enable a localized, durable announcement for confirmed semantic edits. Its Events view combines search with span and lifecycle filters, cleanup status, manual retry, and dates furthest in the future first. WhatsApp community subgroup-suggestion conversion is separately opt-in and defaults off. When enabled for an eligible managed community, the bot starts a fresh blank event-creation flow with the authoritative suggestion creator before rejecting the exact native suggestion; it never stores or prefills the untrusted suggested title. A separately configurable, default-enabled private notice explains the refusal immediately before the first event-flow prompt; operators can disable the notice or replace its localized default text, but cannot interpolate suggestion titles or metadata. The native suggestion remains pending whenever the private flow cannot be started safely.

Event date templates use three-letter weekdays for both `{weekday}` and `{endWeekday}`. Published titles and the operator preview use the scope locale.

Enabled event weather uses one schedule for day trips and multi-day events: 15, 12, 7, 2 and 1 days before the start, the start day, and each remaining occupied event day. Open-Meteo's 16-day forecast window includes today, so the earliest event forecast is 15 days ahead. Groups created inside that window receive an immediate forecast and then the remaining checkpoints; elapsed checkpoints are skipped. Updates use the profile's local send time and contain every remaining event day available within the provider window, including today during the event. Meteorological and marine messages cover the same date range. Events outside the window wait for their first scheduled update without provider retries; temporary service and transport failures retain durable retries. Startup recovery also replaces obsolete pending weather retries with the current schedule. The former poll-close/daily trigger flags remain readable for stored-profile compatibility; the weather enable switch and send time control the shared schedule.

Poll Assistant is an official-catalog plugin for durable Decide, Measure, and Tally polls. Operators configure named creation presets in the Operator Console, marking each policy field as asked, suggested, or fixed; one preset may be the default, while `/poll <preset ID>` selects another explicitly. Presets independently control ballot delivery (`group` or `private`) and voter disclosure (`named` or `hidden`): hidden forces private delivery, private delivery may remain named, and group delivery is necessarily named. Private polls send identity-bound ballots at a paced account-runtime maximum of 30 per minute (also capped per scope) to a configurable electorate of at most 250, coalesce results in the originating group, and reconcile ordered joins and leaves until cutoff. Deadline modes include an absolute time, a duration after publication, and a duration after the first eligible non-creator response; creator-only ballots activate the latter only at its configurable timeout, while no ballot finalizes as no response. Every authoritative publication is followed by a durable localized group summary, including private-ballot lifecycle details, and first-response polls send a second anonymous update when their exact deadline is armed. Automated polls snapshot weekly working hours in the scope-local IANA timezone supplied by their authorized integration, falling back to the Poll Assistant timezone for older integrations (default Sunday–Thursday 12:00–23:00 and Friday–Saturday 12:00–01:00); publication and initial activation wait for an allowed window, votes remain recorded while waiting, and an armed deadline runs continuously. Authorized integrations may explicitly snapshot a working-hours bypass, while `/poll open [poll ID or question] [--confirm]` provides an audited schedule-only override for an existing deferred automation. `/poll` and `/poll create` start guided setup in the originating managed group; `/poll list`, `/poll status`, `/poll open`, `/poll close`, `/poll cancel`, and `/poll resolve` inspect or manage the lifecycle. Open and close can omit their target: one manageable current-group candidate goes to confirmation and several are listed question-first for selection. The natural-language assistant can list group polls and retrieve stored aggregate results. Open-poll event tallies are returned only when the operator enables them and are labelled provisional; finalized results remain authoritative. A request such as `@bot close the poll and give us the result` resolves the poll in the originating group, requires explicit confirmation plus creator or `polls.manage` authorization, records the cutoff, and queues the authoritative result back to that group. Native publication, authoritative cutoff readback, ordered result delivery, retries, durable publication-audit intents, lifecycle announcements, schedule snapshots, and plugin-owned voter-level retention are persisted in the account SQLite database; private voter/address/message identifiers are removed after receipt release and retention, while chat-archive copies follow the separate archive policy. Exact-lifecycle operations are pinned to whatsmeow, publication uses the core polls capability, and v1 announces decisions without executing arbitrary external effects.

The official Piwigo gallery plugin does not own user registration, account linking, passwords, OTPs, resets, credential validation, or login. Topomare owns accounts and gallery access centrally at `https://topomare.de`; WABP exposes no Gallery command, Piwigo method, callback, or external action that creates or authenticates a Piwigo account. The canonical `upload-only-boundary.v1.json` is enforced before outbound service-token acquisition and is copied byte-for-byte into the official catalog. Its canonical SHA-256 is bound into the WABP MFA runtime receipt so the Topomare rollout can cross-check the running image's exact Gallery surface.

Integration Manager (`official.integration-manager`, which replaced `official.workspace-connector`) connects each bot account to one external workspace. It discovers capability aliases from that authenticated workspace, invokes them with stable identity IDs, publishes generation-fenced projections, polls generic outbound deliveries, and hands bounded media bytes to opaque workspace sessions. It contains no Piwigo, Gallery, registration, calendar, Rockdev, rock database, or climbing-ingest business rules. Mount its separate file-backed client secret with `docker-compose.workspace-connector.yml`; the host file must be a regular non-symlink file owned by container UID 62003, use mode `0400`, and be passed with both `WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_HOST_FILE` and the container target `WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE=/run/secrets/workspace-connector-oidc-client-secret`. Installing the plugin does not enable it for a scope. The current Piwigo upload-only plugin remains a rollback target until the Workspace-owned Gallery handler passes live ownership and ACL checks, then it is disabled rather than repurposed.

The connector also publishes generation-fenced authoritative scope membership for Workspace-owned capabilities such as `/register`; stale publication is explicit and never inferred as a leave. WABP only relays the opaque interactive actions returned by Workspace and never receives a password. When `TOPOMARE_REGISTRATION_PROVISIONER_OIDC_AUDIENCE` and `TOPOMARE_REGISTRATION_PROVISIONER_OIDC_CLIENT_ID` are both configured, the account runtime exposes one no-store internal endpoint that lets that exact service principal bind an existing stable WABP identity to an opaque Topomare/Keycloak subject. The binding is collision-checked, audited, and durably idempotent; issuer/provider configuration alone leaves the endpoint disabled.

Piwigo upload setup starts with `/gallery upload` either in a managed group or in a private chat. The questions continue privately; if a group-originated flow cannot be delivered privately, the bot explicitly falls back to that originating group. A private command resolves the actor's authorized gallery scope and never asks them to choose among physical child groups. When exactly one gallery is available it is selected automatically; genuinely distinct galleries use the shared scope choice flow, while `--scope` remains an explicit fast path. If the Event Manager plugin is enabled in that scope and the Piwigo server advertises event-album support, setup offers either manual album details or a recent/upcoming eligible event; an event selection supplies the album place and date and is revalidated before document collection begins. After confirmation, document collection stays in the chat where `/gallery upload` originated: private uploads remain private, while group-originated uploads collect in that exact group. The bot sends an explicit active-collection message in the inbox, every accepted original-quality document resets the configured idle deadline, and `/gallery upload` in the same inbox queues finalization immediately. Repeating the command while finalization is queued or running reports the current state without enqueuing another job.

Completed uploads made through Piwigo's Admin or Community WebUI are also eligible for new-album announcements when the Piwigo integration resolves the album to one explicit WABP scope and `newAlbumAnnouncementsEnabled=true` there. The source-neutral callback requires the immutable Piwigo album ID and aggregates new image IDs during the configured quiet period. Each scoped album is announced at most once for its lifetime: callback retries and additional files before delivery merge into the pending announcement, while later uploads do not reopen a terminal announcement. Empty, unmapped, ambiguous, or rejected uploads are not announced; moderation-pending media remains held until approved.

Piwigo workflow state is stored transactionally in an account-scoped, plugin-owned SQLite database. There is no runtime legacy import or link/OTP compatibility path. The destructive schema-011 subject cutover is owned by the offline identity-cutover tool: it requires the reviewed schema-010 capture manifest and receipts, rejects active Gallery flows, prompts, plugin-data records, Redis jobs, and SQLite work, rehearses the exact migration, and applies only an explicitly reviewed plan. Normal bot startup never applies that operator migration. Upload recovery reuses one durable v4 remote idempotency key and proceeds only after the exact subject-bound release preflight succeeds, with staged documents retained through bounded backoff retries. WABP authenticates outbound Gallery calls with its Topomare OIDC service identity; the configured WABP and Piwigo provider namespaces pin both sides of the exchange. Piwigo-to-bot callbacks use the plugin's declared, schema-validated external actions; all require an installed plugin, and scope actions additionally require that plugin to be enabled for the requested scope.

`/gm status`, `/gm ignored`, `/pm assignments`, `/pm overrides`, and `/pm effective` are read-only bot-admin inspection commands. Use the Bot Profiles page of the console to inspect and manage Bot Profiles.

`/gm health` and `/gm leave` accept an explicit group chat id and fall back to the current group in group chat. `/gm health` also accepts `--group chatId`. `/gm leave`, `/gm restore`, `/gm ignore`, and `/gm unignore` are dangerous bot-admin commands that update WABP's local group registry. WhatsApp membership stays the same. The registry does not store a reason for ignoring a group.

`/ops outbox` and `/ops outbox-show` are private, bounded, sanitized read-only operations commands for persisted outbox state.

`/ops outbox-retry` is a dangerous bot-admin command that moves one `FAILED` outbox record back to `PENDING`, clears its persisted retry time, and wakes the dedicated outbox worker. It does not send directly from the command path, and it does not retry `SENT`, already-`PENDING`, or already-`RETRYING` rows.

Plugin package lifecycle is distinct from scope activation. `/plugin install`, `/plugin install-source`, `/plugin update`, `/plugin remove`, `/plugin verify`, and `/plugin trust` mutate installation or review state and are dangerous private bot-admin commands. Structural lifecycle changes advance a durable global plugin revision. Each running account runtime and standalone worker keeps its loaded command/event/service graph immutable, reports its loaded revision, then exits gracefully after the reply grace period; Docker restarts it from the existing image and shared plugin volumes. `/plugin reload [plugin.id|all]` forces the same coordinated recycle without pretending to hot-reload only part of the graph. Pending outbox/jobs remain durable across the recycle. If a crashed process can never supply its exact drain acknowledgement, `/plugin removal-abandon plugin.id consumerKey processInstanceId CONFIRM` is the explicit, audited recovery path; operators must verify that exact process cannot still write plugin data before using it, then retry `/plugin remove`. `/plugin list`, `/plugin enable`, `/plugin disable`, `/plugin config`, `/plugin config-unset`, `/plugin config-reset`, and `/plugin status` accept an explicit `scopeId` or `--scope scopeId` where applicable, while still falling back to the current/global scope. Enablement and configuration remain live operations and do not require a recycle. `/plugin config-unset` and `/plugin config-reset` remove explicit config overrides only; they do not install, remove, reload, or delete plugin config.

The local/private operator console is the preferred place to manage plugins. Its Library & WABS page shows bundled and installed plugins and those in WABS (`WABS_INDEX_URL`); accepts other plugin sources, such as a JSON index on GitHub Pages; installs compatible packages locally; and always exposes audited sideloading in the Advanced tab. WABP bundles AI Assistant. Other official plugins have independent repositories in WABS; browsing fetches metadata, and Install fetches the selected archive package into persistent plugin storage. Their implementation code, Portuguese catalogs, and geocoding data are absent from the WABP source and container. Its Installed tab and each plugin's page handle installed packages, including verify, update, remove, trust, per-scope enablement, safety review, and per-plugin configuration. Failures are shown per source and do not break the page. Plugin sources only provide metadata and package URLs; they cannot mutate a bot remotely.

For development, run `npm run test:fixtures` after installing dependencies. The integration suite uses the exact repository commits and registry digest in `tests/fixtures/official-plugins.lock.json`, verifies exact archive SHA-256 checksums, and stores source and package fixtures under ignored `.cache/official-plugin-tests`. Container builds do not fetch or copy these test inputs. Update the lock through dependency review when an official plugin changes.

Existing bundled or local-catalog installations require the coordinated in-place adoption procedure before activating an image without the old payloads. Preserve plugin IDs, scope instances, raw configuration, database and session volumes, delivery receipts, and language customizations. Installing fresh defaults or uninstalling the old plugin is not an adoption procedure. Historical Gallery-to-Workspace cutover files are retained unchanged under `ops/historical/gallery-workspace-cutover` for use with their matching earlier release.

`/pm who-can` accepts an explicit Bot Profile ID or `--scope scopeId`. `/pm why` and `/pm simulate` accept `--scope scopeId`. Delegate Mod in Admin Assistant. Use the console permission controls to edit permission overrides.

`/audit recent`, `/audit search`, and `/audit show` are private, bounded, sanitized audit inspection commands. Bulk export stays operator-only through `docker compose run --rm operator-console npm run audit:export`, which writes redacted output locally by default and does not expose audit history over WhatsApp.

Language packs can be installed globally or into `group`, `me`, or `scope` targets with `/language install /path/to/pack [global|group|me|scope] [scopeId]`. Group messages resolve the group language first and do not use individual language scopes; private messages may use the sender's individual language scope before falling back to scope/global settings.

`/language uninstall` is a dangerous bot-admin command that removes installed/custom language-pack registrations from a target scope without deleting committed repository files. `/language reload` refreshes runtime language catalogs and cache from the current source of truth without installing or removing packs.

Generate or sync a local language pack from the current built-in core and plugin message catalogs:

```bash
docker compose run --rm operator-console npm run language-pack:generate -- --locale pt-BR --out ./language-packs/pt-BR --pack-id community.pt-br --display-name "Portuguese (Brazil)"
```

The generator preserves existing translated values, adds newly introduced source keys, and reports obsolete keys. New keys default to empty strings; use `--mode source` to copy English source text or `--mode todo` to prefix placeholders with `[TODO locale]`. Obsolete keys are kept by default and can be pruned with `--obsolete prune` or moved into `_obsolete.json` with `--obsolete file`.

Language packs include the source keys of installed packages. A plugin installation or update schedules a candidate revision for each enabled pack. Existing wording continues to render while the worker prepares the changed keys. **Language packs** shows the changed keys, the revision state and the actions to retry or restore a revision. Community edits remain scoped and take precedence over public wording.

Machine translation uses enabled AI Accounts qualified for the exact source and target languages. The router prefers local accounts and enforces inherited local-only settings, account and installation limits, context size and timeouts on fallback. The database migration copies an existing encrypted `openai.apiKey` reference into a translation account. Manage credentials in **Settings → AI Routing → Accounts and usage**. For this transition, `--provider` and `--translation-model` filter the eligible accounts.

To qualify a model, evaluate the 40 public examples on its account. A reviewer fluent in the target language grades each row of the resulting file as `accepted`, `style` or `meaning`. Approval requires all structural checks, at least 38 accepted outputs and zero meaning errors. Each direction has its own approval. Choose a new report filename for each evaluation.

```sh
npm run language-pack:qualify -- evaluate --account ACCOUNT --from en --to pt-PT --report trial.json
npm run language-pack:qualify -- approve --account ACCOUNT --from en --to pt-PT --report trial.json --reviewer NAME
npm run language-pack:generate -- --installed --locale pt-PT --out ./language-packs/pt-PT --translate --translate-stale
```

Offline `npm run language-pack:check` uses the shipped source snapshot. It validates placeholders, slash commands, conditions and line breaks. `--no-translate` overrides the sync-time toggle for a run. Regular WhatsApp sends render stored text. An explicit plugin content translation runs through the scoped SDK and returns its result to the caller.

Export bounded audit history locally with:

```bash
docker compose run --rm operator-console npm run audit:export -- --since 2026-06-01 --until 2026-06-11 --action permission. --out ./exports/audit/permissions.jsonl
```

The export command is operator-only, redacts sensitive fields by default, and does not delete or modify audit history.

To check whether a committed pack has drifted from the current source catalogs without writing files:

```bash
docker compose run --rm operator-console npm run language-pack:check -- --locale pt-BR --out ./language-packs/pt-BR
```

Add `--check-translations` to also fail on missing, failed, or stale machine-translation metadata:

```bash
docker compose run --rm operator-console npm run language-pack:check -- --locale pt-BR --out ./language-packs/pt-BR --check-translations
```

Members can open `/subscriptions` in a managed group or in a private chat. The bot shows the enabled providers for the selected scope and sends choices privately. Community updates, archive delivery and sticker digests use their existing member preferences. Workspace Hub calendar feeds are managed on the authenticated calendar page.

Admin Assistant publishes the scoped rulebook through `/rules` and applies the configured moderation checks. Onboarding reads the published text for welcomes and update drafts.

## Command Planes And Conversations

Commands are classified by two independent concepts:

- Command plane: `bot_admin`, `group_operation`, or `system`.
- Interaction profile: where the command may be invoked and where the bot continues the conversation.

Bot administration commands are private-chat oriented and require a bot-admin access plane unless explicitly marked as system onboarding. Group operation commands are group-chat oriented, require a managed group scope, and require either group-member or group-admin access depending on the action.

Commands are for bot-admin and domain operations. They are not the host bootstrap or container lifecycle surface.

Interaction profiles are named clearly in code, such as `private_same_chat`, `group_same_chat`, `group_private_continuation`, and `group_ack_private_continuation`. Plugins can use these profiles for group-to-private workflows while retaining the original group scope.

## Known Accounts And Access Planes

Known type is the outer account classification. If an account is not known, it has no access planes. Stronger known types supersede weaker ones when an account qualifies for more than one:

- `bot_admin`: accounts with direct administrative relationship to the bot, such as the bound owner and active subowners.
- `bot_group`: accounts in groups the bot manages, with or without group privileges.
- `bot_contact`: accounts in the WhatsApp session's WhatsApp contact list that are not bot-admin or bot-group accounts.

Access planes describe the command surfaces a known account may use:

- `BOT_ADMIN`: the bound WhatsApp session/owner and active subowners.
- `GROUP_ADMIN`: group or scope administrators and WhatsApp group admins recorded from managed groups.
- `GROUP_MEMBER`: accounts passively observed as members of enrolled managed groups, or granted member-like scoped roles.

Managed-group participant records are refreshed from participant snapshots when groups are enrolled, checked, or used for help, and stale managed-group records are deactivated when members leave or admin/member state changes. Subowner and role revokes deactivate their access provenance. Bot-contact status uses a durable contact snapshot refreshed on startup, by the `contacts.refresh` worker job, and by `/am refresh-contacts`; unknown or uncached contact checks still fall back to live WhatsApp transport confirmation.

Unknown private messages are silent by default. Known non-admin private senders may reach system and audience-gated commands, but bot-contact accounts are limited to `/help` and `/om new-owner`. `/om new-owner` may be sent by a known WhatsApp contact even if that account has no existing bot relationship and is not in a managed group.

Use `/am me` or `/whoami` to inspect your own known type and access planes. Bot admins can use `/am inspect <wid>`, `/am sources <wid>`, `/am explain <wid> [scopeId]`, `/am list` for a displayname/lid/known-type/access-plane inventory, `/am list known-type bot-admin|bot-group|bot-contact`, `/am list access-plane bot-admin|group-admin|group-member [scopeId]`, and `/am refresh-contacts`. Group admins can run `/am refresh group` from a managed group to refresh participant and group-admin state.

## Owner And Subowners

The bound WhatsApp session WID is the inherent owner and bot-admin. Owner-manager commands are administrative private-chat commands.

Subowner onboarding is an owner-approved access request:

1. A known WhatsApp contact sends `/om new-owner` to the bot.
2. The bot creates a 5-minute owner approval session unless the requester is blocked, already has an active session, or is inside the per-account request cooldown.
3. The bot creates a single-choice `FlowPrompt` for the bound owner account and all active subowners with `Approve`, `Refuse`, and `Block` options. The deterministic controls are `/om accept sessionId`, `/om refuse sessionId`, and `/om block sessionId`.
4. The first valid bound-owner or active-subowner decision locks the session. Later visual changes to any copy of the poll are ignored. The bot replies to all owner recipients with the locked choice.
5. On approve, the requester immediately becomes an active subowner. Refuse terminates the request without granting access.

`Block` durably blocks future owner-onboarding requests from that requester until `/om unblock <wid>` is used. Repeated `/om new-owner` attempts from the same requester are deduped while a session is active and throttled for 15 minutes after each owner-facing request.

Use `/om list` to list active subowners, active owner approval requests, and blocked onboarding requesters. Use `/om revoke <wid>` to revoke an active subowner.

Subowners can also run `/so list`, `/so revoke`, and `/so audit`. Self-revocation is blocked unless the user is the last subowner and explicitly confirms. The bound owner account remains the maximum authority for the bot, so subowner revocation intentionally does not require quorum approval.

## Groups And Bot Profiles

A **Bot Profile** (formerly Shared Settings; code and database name `Scope`, Prisma model `BotProfile` mapped to the `Scope` table, its group links `ChatProfile` mapped to `ScopeGroup`) holds the settings a bot uses in its groups: plugins and their configuration, language, timezone, archive policy and AI policy. Plugins still receive its id as `scopeId`. Groups are modeled as logical scopes, not as hard dependencies on WhatsApp Communities. Scope kinds are `GLOBAL`, `GROUP_BUNDLE`, `STANDALONE_GROUP` and `SINGLE_GROUP`. A scope marked as a **member collection** (`Scope.memberCollection`, the "Member collection" switch of a Bot Profile) is one whose people count as members: one welcome per person, member preferences, and the collections a community's inheritance covers. It replaced the former `COMMUNITY_LIKE` kind (Core API 0.3.46).

Use the operator console to view group inventory, create Bot Profiles, and manage which Bot Profile covers a conversation. Use `/gm status` for persisted group details and `/gm health` to check live bot capabilities.

When the transport exposes WhatsApp Community metadata, discovery and enrollment persist the observed linked parent, community, and announce flags for inspection. Community metadata also drives automatic management when inheritance is enabled for a mapped community.

Community Governor controls inheritance per community. Attach one or more member collections to the community on the Bot Profiles page, then use the Governor controls to view or change its inheritance policy. When enabled, discovered or newly observed child groups linked to that community are automatically enrolled, inherit the community's directly attached member-collection scopes, and are initialized with the community group's management mode unless they were explicitly ignored or marked left. Inherited links retain their provenance: disabling inheritance or detaching a scope from the community removes inherited-only child links while preserving scopes attached directly to a child. Group command authorization prioritizes inherited community scopes, and plugin config and enablement inherit through the effective scope lineage while child-specific config can still override inherited config values.

Bot-wide runtime policy flags that are not scope- or community-specific can live in the durable `BotSetting` table as JSON values.

## Plugins And Permissions

Each operational plugin has a runtime manifest declaring ID, kind, version, core API compatibility range, commands, required permissions, required bot capabilities, config schema, dangerous actions, jobs, dependencies, optional plugin-owned data version, and assistant-facing workflow metadata. Plugin config inherits through the scope tree from parent to child, with more specific scopes overriding parent keys.

Plugin packages use a safe `wa-plugin.json` manifest that can be parsed without importing plugin code. Every package declares its own title (`name`) and `author` there (`schemaVersion` 2, or 3 with `memberSubscriptions`); WABP refuses packages that don't and shows exactly what the plugin declares (see [docs/plugin-store.md](plugin-store.md#plugin-title-and-author)). Registry listing, package validation, checksum calculation, and trust verification do not execute third-party code. Runtime code is imported only after compatibility and trust policy checks, and the exported `BotPlugin.manifest` must match the safe package manifest for identity, version, commands, permissions, capabilities, dangerous actions, jobs, dependencies, core API range, and data version.

Third-party packages must also classify every plugin config path for the operator console in `wa-plugin.json` under `operatorConsole`: list `configPaths`, provide plugin-scope config `controls`, or explicitly classify paths in `internalConfigPaths` with reasons. Package validation rejects uncovered or unknown paths, and trusted runtime loading verifies those safe paths against the actual plugin config schema defaults.

Assistant context is generated from runtime metadata, not plugin code or README text. New plugins and commands should provide manifest `assistant` metadata, command assistant hints where behavior is not obvious from usage, and operator-console controls for every assistant-relevant config path. The assistant context builder uses those controls to summarize scoped config while redacting secrets and collapsing arbitrary text to configured/unset state. Coverage tests fail official plugin additions that do not expose assistant metadata and control-backed config summaries.

The package lifecycle persists in `PluginInstallation`; scope enablement/config remains in `PluginInstance`. Installing or updating a package creates or updates installation and definition metadata but does not enable the plugin in any scope. Removing an installation refuses while the plugin is enabled or required by another installed plugin unless `force` is used; forced removal disables affected instances but preserves `PluginInstance.configJson` and plugin-owned database files for possible reinstall. Use `/plugin remove plugin.id purge-data` only when the plugin-owned SQLite files should be deleted too.

Dependencies are installed in registry order when resolvable. Enabling a plugin requires non-optional dependencies to be installed, compatible, trusted enough to load, and enabled in the effective scope lineage.

Plugin-owned durable data belongs in `PluginDataRecord`, a namespaced key/value area used by lifecycle migration hooks. Third-party plugins do not need Prisma schema changes for their own data migrations. `PluginDataMigration` records successful target versions per WhatsApp account; its `APPLIED` row is authoritative, while `PluginInstallation.dataVersion` is synchronized only after the account migration succeeds and is never used to suppress missing or failed work. The plugin manager exclusively owns startup schema and lifecycle migrations and serializes both with one account-and-plugin advisory lock.

Plugin package env controls:

- `PLUGIN_INSTALL_DIR`: local package installation directory.
- `PLUGIN_DATABASE_DIR`: plugin-owned SQLite database directory. Defaults to `/app/data/plugin-databases` in Docker.
- `WABS_INDEX_URL`: the WABS index; defaults to `https://batestinha.github.io/wabs/index.json`.
- `WABS_DISABLED`: stops loading WABS when set to true.
- `PLUGIN_SOURCE_INDEX_PATHS`: additional plugin sources: comma-separated local paths or HTTPS index URLs. The former names `PLUGIN_OFFICIAL_REGISTRY_URL`, `PLUGIN_DISABLE_OFFICIAL_REGISTRY` and `PLUGIN_REGISTRY_INDEX_PATHS` still work when the current ones are unset.
- `PLUGIN_ALLOW_LOCAL_DEV`: allows directory installs and local-dev runtime loading.
- `PLUGIN_MAX_PACKAGE_BYTES`: maximum remote package archive size in bytes. Defaults to 52428800.

Members can open `/subscriptions` and select **Automatic group history** to manage Archive Courier newcomer files for their community. The setting starts on wherever Courier is enabled.

**Bot News** posts each edition of the news about the bot once in the community's updates group (or the announcement group when there is none); `/updates` replies with the updates group's link, and leaving that group is unsubscribing. There is no private subscription. Scope administrators write and publish editions from the plugin's Bot news panel. Bot News was part of **Onboarding & Updates** up to 0.7.2: Onboarding 0.8.0 hands each scope's updates group, editions and draft over once, read-only, the first time Bot News works there. With **Onboarding**'s welcome gate on, newcomers are let into a welcome group, welcomed there and removed after a few minutes.

The official-catalog `official.archive-courier` plugin (Archive Courier) is disabled by default. With Onboarding, it sends no history of the welcome group to newcomers unless `onboardingGroups.welcomeGroupHistory` is on; with Bot News, it sends the updates group's history unless `onboardingGroups.updatesGroupHistory` is off. Enable it for a managed group scope to send the existing chat archive privately to new members when WhatsApp reports a direct join, admin add, or approved membership request. The `formats` multi-selector supports PDF, HTML, TXT, and JSON, defaults to PDF, and attempts each selected format independently in configured order. Outbound archive documents have a fixed 100 MiB limit: an oversized or failed format is omitted without suppressing later eligible formats, the configured caption moves to the first eligible document, and a localized note identifies omitted formats. Delivery requires at least one non-system, decoded message in the configured history window; a history containing only WhatsApp system/control messages or historical placeholder rows is not sent. New undecoded transport placeholders are rejected before archive ingestion, while placeholder rows captured by older runtimes remain reportable and present in mixed-history exports. Its operator-console settings include a Prepare History panel that checks archive policy, retained and sendable message counts, first/last archived message timestamps, and offers an explicit per-group size check plus an explicit history fetch action. Size checks render only the selected group's configured formats when requested; exports are never generated automatically on page load. The `ensureArchivePolicy` setting defaults to true and includes the scope in future archive capture when the plugin is enabled or prepared, but it does not replay old messages. Join events never replay or backfill archive data; they only export retained archive messages that already exist. The plugin setting `sendNativeHistoryBundle` defaults to off. When on, Courier still sends the archive file and then asks WhatsApp Web to share its recent 100-message history bundle with that member.

The bundled `official.nl-assistant` plugin is disabled by default. Enable it explicitly for a managed scope, then use `/assistant on` to allow scoped assistant ingress. Managed-scope membership is necessary for member ingress but is not an implicit assistant grant: the caller must have an effective `assistant.allowed` role/override or the scope must explicitly enable `access.allowScopeMemberMentions` (default false). The same decision governs group mentions, private messages, help discovery, and assistant execution. In groups, mentioning the bot starts a thread; quote-replying to an assistant message and mentioning the bot again continues from the quoted point. In private chats, a normal non-command message starts a thread after a single eligible human-readable target is resolved, or after the caller names one when several groups/communities are eligible; quote-replying to an assistant message continues without a mention. Quote-replying to an older assistant message branches from that message and excludes later sibling turns from model context. `/cancel` stops the current assistant request, pending approval, or guided interaction, while `/help` and `/help <question>` expose the scoped deterministic help catalog. Managed-group assistant context is limited to the current scope/group and includes filtered commands, plugin metadata, safe config summaries, safe message/media metadata, and registered assistant tools. Operators can optionally enable bounded ambient context for a scope; when enabled, the latest configured count of non-command group messages is supplied only as candidate background. Ambient timestamps and ages help the model assess possible topic drift but never exclude a message solely because it is old, and persisted archive rows can restore the bounded context after a runtime restart. The configurable ambient ceiling is 200 messages. Bot administrators can enable the plugin on the global scope for private platform-admin questions with curated operations context such as queue counts, outbox status counts, chat archive policy/status, scope/group counts, and plugin enablement counts. Choose **Deterministic replies** or **Routed AI** in the scope’s **AI Assistant → Model → Reply mode**. Routed replies use the shared accounts configured for conversations. The built-in replies are unmetered. External model calls use the scope’s quota configuration (defaults are 20 per account per day, 500 per month, and 200 per account per scope per day). Use `/assistant quota @user daily=20 monthly=500 scopeDaily=200 mode=enforce enabled=true` or `/assistant quota @user clear` for narrow per-account overrides. Assistant actions run through audited, Zod-validated tools. Read-only tools can run immediately; elevated tools are frozen and confirmed through WhatsApp before execution. When `official.admin-assistant` is enabled, registered assistant tools can preview exact group participant targets, require confirmation for mutations, and refuse destructive participant actions against the WhatsApp session. The assistant can delegate ordinary registered commands with the requester’s current permissions. WABP checks the exact arguments and resolved target before confirming a change and again before running the command.

PalhacoteCore supports opt-in semantic humour learning through the existing personality controls. See the [activation and limits guide](palhacote-semantic-humour.md).

During a choice prompt, ask a question about the step to get an explanation and keep the prompt open. WABP offers help after an unclear reply or repeated input errors. Select the desired option through the original prompt.

The AI Assistant requires requester confirmation of changes, then continues its owned commands and menus. Plugin authors register ordinary commands once. The optional shared command input contract supplies syntax, schema and a read-only preview. Polls can attach multiple declared plugin actions, with result conditions, option mappings, dependencies and an explicit automatic-or-confirmed application policy. Inspect, review, retry or cancel remaining actions with `/poll actions <poll ID> [status|review|retry|cancel]`. The existing creation preset builder includes these settings. See [confirmed workflows](confirmed-workflows.md) for behavior and plugin integration.

Member and Admin follow WhatsApp membership and administrator status. Admin Assistant delegates Mod. Bot ownership and subownership are installation access records. `/pm why` explains why an action is allowed or denied, including plugin state, permissions, bot capability, and role hierarchy.

### Assistant identity and its own activity

The AI Assistant speaks as the bot account itself. Every message the account sends is its own, including automatic posts, reminders, polls and replies from enabled plugins, so it answers about them in the first person instead of disowning them. Not remembering something in the conversation is never treated as proof that it did not happen. A single identity grants no extra access: the assistant reads only the current chat, through the chat archive's usual visibility and retention rules.

- **Quoted messages.** When a requester replies to a message that is not part of an assistant thread, the assistant receives that message. The bot's own messages are always included. Another member's message is included only in a private chat or where the scope already enables ambient context.
- **What a message shows.** The invoking message, a quoted message and ambient messages carry what they show besides their text. That means a poll's options and counted votes (with voters' names unless the poll hides them), an event card and its answers, a form's questions or the answers someone submitted (typed own answers included), contacts without their raw vCard, a location, a list or buttons offered or tapped, a table, and a description of media (kind, file name, size, length, and whether the archive still holds it). Each summary has a budget (4,000 characters; 1,200 for an ambient message) and carries no WhatsApp addresses. The assistant cannot see images or hear audio yet, and says so when asked what one shows.
- **Questions with likely answers.** When the assistant needs to ask something that has a few likely answers, it offers them as a choice (2–10 labels). WABP decides how to show them: buttons, a list or numbered text, as for any flow prompt. Tapping one answers with its label, and typing still works. In a group, where the question is not moved to the requester's private chat, the choices are listed under it as text. When each likely answer is an image already in the private chat, WABP may show the choice as a carousel of those images. When the assistant needs several such answers at once, it asks them together (2–5 questions): WABP sends one form where the account allows forms, and the submitted answers reach the assistant as each question with its answer. Where no form can be shown, the questions go as one text message, answered in one reply.
- **Native replies.** A reply can carry one native message after its text:
  - a plain poll (2–12 options), for a group decision; polls with deadlines or announced results still go through the poll plugin's actions;
  - a sticker from the bot account's WhatsApp favourites, chosen by the emojis it is tagged with (the read-only `assistant.stickers.favorites` tool lists them), or several as a sticker pack;
  - a new sticker made from a photo or sticker in the conversation;
  - a photo, video, voice note or document already in the conversation, sent again (only from the same chat; from the archive, or the transport for the message being answered and the one it quotes);
  - a file it writes (CSV, Markdown, JSON, calendar or plain text, up to 50,000 characters).
  - a contact card for the phone numbers in one message of the same chat: a contact card there is sent again with its name and the numbers it writes with a country code, and numbers written in a text message with their country code (+…) become one card under the name the assistant gives. It never takes a number from anywhere else, so it only shares what the requester can already see in that chat.

  Every send is an ordinary paced send. A malformed request is dropped and the text still goes out; one that cannot be sent here adds "I could not send that here." The assistant never sends an event card itself: events are created and announced through Event Manager's actions.
- **Own recent posts.** Where ambient context is enabled, it also carries the bot's latest six text posts in the chat, at most 400 characters each, in a separate window that never displaces member messages.
- **`assistant.activity.recent`.** This read-only tool lists what the bot sent in the current chat during the last 1–168 hours (72 by default), plus messages queued for that chat that are still waiting, retrying or failed. Managed groups see feature names. Platform administrators also see plugin IDs and delivery errors.
- **Send origins.** Each send records which plugin, assistant reply or operator message produced it, using the surrounding plugin hook, job, action, command or outbox row. Records go to Redis for 30 days, keyed by the account and the WhatsApp stanza ID, and hold no message text. Authentication codes are never recorded. An unrecorded message is still the bot's own; it just has no feature label.
- **Why a message was sent.** Each origin also records its cause: the message the send answered (such as a member's `/weather` command) or a plugin's scheduled job. The answered message is read from the same chat only, so a member's private request never shows in a group; one from elsewhere is reported as "not in this chat's history". A command's text is always shown. Another member's ordinary text follows the quoted-message rule.
- **`assistant.activity.upcoming`.** Plugins that report schedules list their upcoming member-visible posts for the current chat, such as reminders, poll closes or digests. This read-only tool merges those reports, names the features it checked, and says that others were not checked. See [Reporting upcoming posts](plugins/upcoming-posts.md).

### AI routing

AI Routing inventories the models each enabled account can access on connection, on demand and daily. In **Accounts and usage → Model inventory**, choose a model to see tiers by effort, assign a tier, or explicitly benchmark one configuration with three synthetic requests. The benchmark grades poll extraction, a structured event summary and a constrained schedule. The catalog records the tested ceiling, correctness and timings. Its initial OpenAI API profiles reflect three samples per configuration. An unfamiliar model stays unclassified until evaluated or assigned. Existing configured models retain their assignments when no measured profile exists. Each account shares its monthly limits across models and efforts. The reference catalog uses dated standard API prices per million tokens to estimate short-request costs. [OpenAI pricing](https://developers.openai.com/api/docs/pricing)

Plugins declare a minimum tier and optional minimum and preferred reasoning effort. The router filters for scope consent, qualifications, context, deadlines and budgets, then tries the lowest ready eligible tier. Within that tier it honors effort preferences, account model selections and locality, then compares estimated cost per successful response and observed latency. Unpriced subscriptions retain operator order. Under automatic effort, assistant replies use the question and tool results to inform the same planner. The preview uses configuration and counters. Usage records the model, tier and effort for each attempt, including failover.

Replies request Balanced. Translation and semantic humour request Fast. A task may automatically move from Fast to Balanced to Frontier. Frontier requests require a Frontier model. Translation qualification covers the exact model, effective effort and language direction. Use `--model` and `--effort` with the translation qualification tool to evaluate or approve a specific tier model. Humour can use only the accounts selected in Personality and the remaining scope allowance.

Open **Settings → AI Routing** to see how WABP routes assistant conversations, translation and humour recognition. **Accounts and usage** manages provider sign-in and keys, models, failover order, connection tests and monthly call and token limits across the installation.

**Route preview** shows installation-wide availability. Choose a bot and a scope to see the first eligible account, fallbacks and the effective locality policy. Enter a source and target language to inspect that translation direction. The preview reads stored settings and counters and consumes zero model calls. Request size, caller-specific quotas and provider health at dispatch can affect a particular request.

### Assistant reasoning effort

In **Plugins → AI Assistant → Settings → Model**, choose **Auto (by prompt)** under **Reasoning effort**, or run `/assistant config model.reasoningEffort=auto` in the scope. Auto requests low effort for greetings and quick lookups, medium for ordinary questions, and high for reasoning tasks such as comparing options against constraints. Quoted follow-ups and multiple tool results can raise the effort on a later turn. Accounts set to **Use feature default** follow this choice. The shared router applies this preference to eligible model and effort combinations. A fixed account setting further restricts the available configurations. Subscription clients receive an explicit named effort.

### Assistant personality development

In **Plugins → AI Assistant → Settings → Personality**, select the bot and the shared setting. Each bot has one persistent personality per scope. Feedback on its ordinary replies in any enrolled group contributes to that profile. Once established, habits and local vocabulary apply in all groups in the scope and in private replies to its current members. PMs use the normal assistant routing and permissions. Private messages never train the profile.

**Review** collects group feedback for inspection. **Active** also uses established habits in replies. **Paused** keeps the evidence and suspends learning and use. Scopes start off. **Forget learning** requires confirmation and clears this bot’s personality, evidence, and previous group-only learning in that scope. Previous group-only opt-ins start paused and their evidence stays separate from the new scope profile.

With conversation learning enabled, selected groups (including retired groups with retained history) contribute humour evidence automatically. The learner looks for dry humour, sarcasm, absurdity, wordplay and playful teasing. A laugh counts as comedic feedback when it directly answers or reacts to a recognizable joke. For an unmarked short remark, laughter from two different members plus a playful cue or a conversational setup can establish the connection. Short, well-received replies give evidence about timing. Recurring references require independent uses by different speakers over several days. An explicit request to keep a subject serious applies immediately. Open a humour habit in the console to inspect its evidence and the messages being answered.

In Active mode the provider receives established observations and aggregate counts. A shared reference can be echoed when it occurs in the current exchange. The archive review runs locally.

A scope administrator can inspect or change the same setting from an enrolled group with `/assistant personality [status|review|active|pause|forget confirm]`.

Learning uses replies and reactions to conversational answers the bot actually sent. Corrections and reuse carry more weight than emoji. Establishing a habit requires independent members and separate dates across the scope. The personality job uses the configured assistant model without tools. A short group reply excerpt expires after seven days and pending feedback after thirty minutes. Long-lived evidence contains scope-specific digests, the observed practice, date and weight.

## Flow Prompts

In `/help`, a menu with one visible entry opens that entry automatically. Navigation stops at the first real choice or at the command's help, including topic guidance and examples. Pagination uses all entries visible to the caller.

Flow authors can set `navigation.singleOption` to `'open-submenu'` on a routing-only choice with a declared `nextStepId` or `nextStepIdByValue`. A single visible destination opens without recording an answer or adding a Back checkpoint. Use ordinary choice and confirmation steps wherever the user must supply a value or authorize an action. Command-owned menus can use `resolveFlowMenu` from `@wabs/plugin-sdk/flow-engine` with their full permission-filtered list of destinations before creating a prompt.

`FlowPrompt` is FlowEngine's transactional choice primitive. Choice options can supply a localized `description` alongside their `label` to use the same numbered text layout as help. Use it when a flow or command needs one or more humans to choose option(s), whether the result advances a flow step or commits a system action. Private single-choice prompts prefer native WhatsApp polls; multiple-choice prompts require one submitted numbered text reply because WhatsApp multiple-answer polls have no final-submit event.

Durable FlowEngine sessions expose `/cancel` when their first prompt is delivered. Choice-first sessions use a localized, durable preface so the escape instruction survives retry and restart; text and confirmation starts include it in their existing prompt help. After a flow advances beyond its first step, `/back` returns to the previous step while `/cancel` still cancels the entire session. Exact `/back` is core-owned: without an active FlowEngine session it reports that there is no active flow instead of reaching plugin or unknown-command routing. Standalone `FlowPrompt` calls do not receive flow-session guidance or navigation controls automatically.

FlowPrompt rules:

- Entries are always numbered and stored with stable option IDs. Text-delivered entries bold the number so the expected reply format is easy to scan.
- Callers choose `SINGLE` or `MULTIPLE`, plus optional min/max selection counts.
- `SINGLE` prompts may use native WhatsApp polls. If there are more options than allowed in one poll, the logical FlowPrompt is split into multiple physical polls whose later parts use a continuation title.
- `MULTIPLE` prompts never use native polls. They render numbered text with an explicit minimum/maximum and lock only after the voter submits all choices in one reply, such as `2 3 4 11`.
- Poll selections and readback reconciliation are accepted for `SINGLE` prompts. Numbered text replies work for both rules and accept generous separators such as spaces, commas, semicolons, slashes, pipes, plus signs, ampersands, and `and`.
- Every choice delivery includes localized instructions appropriate to its form: vote in the poll, send one number, or send all required numbers in one message. In groups, text instructions tell the voter to reply to the choice message so the answer is associated with the prompt.
- Every non-root FlowEngine choice step puts the localized **Go back** control first. Root choices do not offer it. On `MULTIPLE` prompts, Go back must be the only selected option; combining it with business choices leaves the prompt open and returns localized corrective guidance.
- Non-choice FlowEngine steps beyond the root accept the exact `/back` command. Plain text such as `back` is not a navigation control and remains an ordinary answer (or an invalid choice) according to the current step.
- Going back restores the prior value of the answer being revisited, redraws that step, and leaves earlier completed answers intact. Sessions created before navigation checkpoints were deployed can go back only across steps completed after the deployment; reaching that pre-deployment boundary reports that the user is already at the first available step.
- Text replies may use a displayed number or an exact, uniquely matching option label. Invalid, ambiguous, out-of-range, or incomplete replies receive localized corrective guidance and leave the prompt open.
- The first valid eligible voter selection that satisfies the selection rule locks the FlowPrompt. Later vote changes are ignored.
- After lock, the bot echoes the locked choice(s) in each recipient chat, quoting the relevant choice message where possible. Flow-owned prompts advance the active flow; command-owned prompts dispatch through FlowEngine prompt handlers.

## Jobs And Outbox

General BullMQ jobs use `bot-jobs.<runtimeBindingId>`; durable outbound delivery uses the separate `outbox-jobs.<runtimeBindingId>` queue. The account runtime starts both single-concurrency workers after WhatsApp is ready so jobs share the app-owned whatsmeow connection and any on-demand Web feature-provider browser profile. The standalone worker starts the same pair. Do not run the `worker` Compose profile concurrently with the app when `ENABLE_WHATSAPP_RUNTIME=true`; two processes must never consume either queue while owning transport state for the same linked-device session.

`outbox.send` remains a recognized general job only for rolling upgrades. A new worker forwards that legacy job into the dedicated queue and never sends a message from the general worker. PostgreSQL `OutboxMessage` rows remain the source of truth; BullMQ entries are idempotent wake hints.

For mock-runtime development or future transport-sharing deployments, a standalone worker service remains available:

```bash
docker compose --profile worker up worker
```

Both queues are scoped by `RUNTIME_BINDING_ID`, so runtimes sharing Redis do not consume each other's jobs. Runtime diagnostics report general-job and outbox-queue counts separately.

The outbox stores outbound payloads before sending, deduplicates by key, and marks sent only after transport success. Every dedicated worker turn selects and claims one eligible row. `INTERACTIVE` command responses and synchronous command-triggered outbox actions take priority over `BACKGROUND` hooks, schedules, recovery, and later plugin jobs; FIFO order is preserved within each class, with one background turn after eight consecutive interactive sends when both classes are waiting. Deduplication may promote an unsent background row to interactive but never demotes it.

Transient failures persist `nextAttemptAt` 60 seconds in the future and stop automatically after five attempts. Legacy `RETRYING` rows without a retry timestamp are immediately eligible. A successful or manual retry clears `nextAttemptAt`. Successful sends retain 750 ms post-send pacing, and each turn yields back to BullMQ before another row is selected.

Inspect persisted outbox state locally without starting WhatsApp runtime:

```bash
docker compose run --rm operator-console npm run outbox:status -- --status PENDING --limit 10
```

Queue one `FAILED` outbox record for retry through the normal worker path:

```bash
docker compose run --rm operator-console npm run outbox:retry -- --id outbox-id
docker compose run --rm operator-console npm run outbox:retry -- --id outbox-id --confirm
```

The status and retry scripts are local-only, redacted by default, and bounded. `outbox:retry` changes persisted state and publishes an idempotent Redis wake; it does not send directly or require WhatsApp runtime. Persisted job status inspection is not exposed yet because the current runtime does not maintain a trustworthy `JobRecord` mirror for BullMQ worker state.

After a sequential, rate-limited self-chat or organic command sample, verify first-attempt interactive dwell from the deployment timestamp:

```bash
docker compose run --rm operator-console npm run outbox:latency -- --since 2026-09-01T12:00:00Z --min-samples 20 --max-p95-ms 3000
```

The check excludes retried/provider-failure rows, requires at least 20 samples, and fails unless nearest-rank p95 from `createdAt` to `sentAt` is strictly below three seconds. See [dedicated outbox delivery](outbox-delivery.md) for queue ownership, recovery, diagnostics, and rollout verification.

Inbound WhatsApp messages are recorded in `WaMessage` with a body hash and processed timestamp before command routing. For WhatsApp accounts with multiple linked-device sessions, account-level archive receipts dedupe archive capture and account-level processing receipts dedupe routed command/plugin handling across devices without storing full message text.

The optional chat archive stores searchable plaintext for future query tooling. Archive capture is always enabled in runtime policy, and plaintext archival defaults to enrolled managed groups plus normal private chats with the bot. Polls, events, locations, contacts, and interactive responses use one validated versioned payload contract across live inbound capture, outbound capture, history replay, and JSON export; only safe semantic fields cross the transport boundary. Display text stays concise while a separate search document includes useful object content such as poll options, event/location details, approved contact fields, and selected interactive labels.

Poll votes, event RSVPs, and live-location changes are retained as idempotent append-only state events against the original message. Transcript projections derive state at the requested export cutoff: the original poll card shows the vote totals it had at that moment, while every observed vote, changed selection, and cleared vote also appears chronologically as a system-style timeline entry, alongside reaction events. Event cards include the cutoff RSVP summary, and live-location cards use the latest update available at the cutoff. The operator console and HTML/PDF/text exports consume the same safe object projection; JSON retains the full canonical payload and state stream. Archive replay also reconciles complete whatsmeow poll readback so retained polls recover the latest available per-voter snapshot; transitions already reduced to text or no longer available from WhatsApp cannot be reconstructed.

Manage capture from the live `chatArchive.policy` runtime setting: turn off automatic group capture to limit archival to included scopes, turn off private-chat capture to omit PMs, and use per-scope include flags when bot-message, command, or member-access behavior needs narrower control. Expiration and redaction clear rich payloads, semantic search text, and associated state events as well as ordinary message text; location coordinates and vCards therefore follow the same retention policy. CommunityRootGroup rows, the non-interactive WhatsApp community container chats, are omitted from normal archive views and capture. The operator console shows private conversation candidates discovered from the hashed message ledger, then uses WhatsApp history replay to fetch plaintext into the archive. `/chatarchive` opens the private guided scope/chat/action/search/export flow; group invocations acknowledge in the group and keep archive choices, search results, and documents in the caller's private chat. Operators can replay recent WhatsApp group history from the operator-console archive tools.

```env
CHAT_ARCHIVE_RETENTION_DAYS=90
```

The operator archive and authenticated Chat Archive share conversation previews
(message count, latest sender, timestamp and excerpt), cached conversation photos,
and a draggable, keyboard-accessible divider whose width is remembered per app.
The operator archive and authenticated Chat Archive use the same themed browser
from `@topomare/archive-ui`. Opening a conversation loads a bounded 50-message
rich page, newest first at the top. First/Previous/Next and an oldest-first
option work in both applications; switching order starts at page one. Operator
maintenance and raw message inspection remain secondary actions. Portable HTML
uses the same ordering and media previews. Previews reuse retained attachment
URLs, while unavailable attachments show a clear placeholder.

## Backups And Dependency Updates

Whatsmeow, Baileys and whatsapp-web.js use the weekly [transport release job](../ops/dependencies/README.md#transport-releases). The general npm updater skips these transports.

Create an on-demand backup:

```bash
docker compose run --rm operator-console npm run backup
```

Backups are written to `BACKUP_DIR` as timestamped `.tar.gz` archives plus a `.sha256` sidecar. Each archive contains a version-3 manifest with per-entry checksums and exact non-special POSIX permission modes, PostgreSQL custom-format dumps, a Redis RDB snapshot, plugin SQLite backups, and the configured container runtime paths. Restore verification extracts restrictively, validates every entry, then reapplies the recorded regular-file and directory modes through no-follow descriptors before any state is restored. Before a schema-scoped PostgreSQL dump, the backup inventories the database's installed non-system extensions and selects only those actually present; an inventory failure aborts the backup. The manifest records that exact extension set so restore verification can reject omitted or unexpected extensions. The archive layout is:

- `databases/postgres/platform.pgdump`: Prisma/platform schema from `DATABASE_URL`.
- `databases/postgres/whatsmeow.pgdump`: whatsmeow SQL store schema when present.
- `databases/redis/dump.rdb`: Redis/BullMQ/plugin ephemeral state from `REDIS_URL`.
- `databases/plugin-sqlite/...`: plugin-owned SQLite databases copied with SQLite `VACUUM INTO`.
- `paths/...`: configured non-database runtime paths.
- `manifest.json`: backup metadata and SHA-256 checksums.

The archive doesn't include the `instance-data` volume, which holds the key that encrypts stored credentials (unless `SECRET_ENCRYPTION_KEY` is set) and the console's internal bot token. Back it up separately, with the archives.

Configure:

```env
BACKUP_DIR=/app/backups
BACKUP_INTERVAL_MINUTES=1440
BACKUP_RUN_ON_START=true
BACKUP_RETENTION_COUNT=14
BACKUP_INCLUDE_POSTGRES=true
BACKUP_INCLUDE_WHATSMEOW_POSTGRES=true
BACKUP_INCLUDE_REDIS=true
BACKUP_INCLUDE_PLUGIN_SQLITE=true
BACKUP_INCLUDE_FILESYSTEM_PATHS=true
BACKUP_INCLUDE_PATHS=/app/data/wwebjs_auth,/app/data/baileys_auth,/app/data/operator-console-whatsapp-web,/app/data/media-storage,/app/data/plugin-installations,/runtime-bindings
```

`npm run backup` must be run inside a container and requires PostgreSQL client tools plus `redis-cli`; the repository image includes those tools. Use a `pg_dump` major version compatible with the PostgreSQL server major version; mismatched newer clients can generate dumps that older servers cannot restore. If `REDIS_URL` points at a managed provider that blocks RDB export, disable `BACKUP_INCLUDE_REDIS` and use the provider's native snapshot as the Redis backup source. Because backups include database secrets, runtime auth, plugin code, and media paths by default, treat every backup archive as secret material: store it encrypted, restrict access, and do not attach it to issues or logs. Do not include `BACKUP_DIR` itself in `BACKUP_INCLUDE_PATHS`.

Run periodic automatic backups as a separate supervised process:

```bash
docker compose run --rm operator-console npm run backup:scheduler
```

The scheduler creates a backup on startup by default, then every `BACKUP_INTERVAL_MINUTES`. It prunes old archives after each successful backup according to `BACKUP_RETENTION_COUNT`. Its backups are not coordinated: writers keep running while it captures. The maintainers' production deployment uses `topomare-wabp-coordinated-backup@<capture-id>.service` instead; that controller serializes against lifecycle operations, stops every writer, verifies the signed release and canonical authority containers, invokes the one-shot `backup` profile, and leaves writers stopped for the recovery controller.

Receipt-ordering corrections for already finalized Event Manager polls use the digest-bound, idempotent procedure in [Historical Event Poll Receipt Repair](event-poll-receipt-historical-repair.md).

For restore, stop every account runtime, worker, operator console, backup/cutover job, whatsmeow daemon, browser-profile writer, and any retired Tailscale sidecar that shares the capture epoch. Restore only into empty targets, and restore `platform.pgdump`, `whatsmeow.pgdump`, Redis, every plugin SQLite database, runtime/auth paths, and externally owned Piwigo secret/config files from the same epoch before starting services and running migrations. The executable disposable gate, complete authority inventory, exact restore order, and limits are in [WABP coordinated backup and restore rehearsal](wabp-backup-restore-rehearsal.md).

Run the isolated destroy/restore gate from a clean checkout:

```bash
npm run rehearsal:backup-restore
```

`npm run deps:update -- --check`, also the console's dependency check, verifies the dependency inventory of the running release image. Version selection, qualification, release and rollback are the maintainers' tooling in the private `wabp-maintainers` repository; the patches and regression tests stay here, see [WABP dependency releases](../ops/dependencies/README.md).

## Testing

```bash
docker compose run --rm operator-console npm run typecheck
docker compose run --rm operator-console npm run lint
docker compose run --rm operator-console npm test

# Run one test file (the operator-console build and language-pack check still run).
docker compose run --rm operator-console npm test -- tests/commandParser.test.ts

# Run one named test from that file.
docker compose run --rm operator-console npm test -- tests/commandParser.test.ts -t "supports quoted arguments"

# Limit Vitest CPU use during a targeted run.
docker compose run --rm operator-console npm test -- tests/commandParser.test.ts --maxWorkers=1 --no-file-parallelism

# Run tests affected by the current Git changes.
docker compose run --rm operator-console npm test -- --changed
```

Tests use mock transports and do not require a live WhatsApp session. Arguments after `npm test --` are passed to Vitest; without arguments, `npm test` runs the complete test suite.

## Troubleshooting

- The console answers "Untrusted request host": add the exact address you typed (scheme, host and port) to `WABP_CONSOLE_PUBLIC_ORIGINS` and run `docker compose up -d` again.
- Forgotten console password (local accounts): reset it with `localAccountCli.js reset-password`, as shown in the [README](../README.md#signing-in).
- Config validation fails: compare `.env` with `.env.docker.example`.
- Prisma engine cache fails in restricted environments: scripts set `XDG_CACHE_HOME=.cache`.
- WhatsApp pairing code never appears: confirm the selected primary provider is linkable, the pairing-code form in the account's Transport Providers tab has an international phone number, database-backed whatsmeow state is available for whatsmeow primary linking, and the relevant socket provider is healthy. Avoid repeated pairing-code requests; WhatsApp rate-limits them. QR linking on the same page does not require a phone number. Web LocalAuth/RemoteAuth only affects Web feature-provider coverage.
- Owner mismatch on startup: use the originally linked WhatsApp session, or unlink/relink the session intentionally from the operator console.

## Reproducibility

Keep Prisma migrations in Git. A future clone should be able to build the image, migrate, test, restore the latest backup archive, and start from the committed files plus a minimal `.env`.

## Security Notes

Do not paste secrets into group chats. The key that encrypts stored credentials is `SECRET_ENCRYPTION_KEY`, or, when that isn't set, the key the console created in the `instance-data` volume on first start. Rotate it carefully because local encrypted secret refs depend on it. Credentials use local AES-GCM encryption only. Preserve the existing deployment-owned key across releases; the console cannot edit it. Before upgrading an installation with Vault references, run `npx tsx scripts/migrate-vault-secrets.ts` with the existing database, encryption key and legacy Vault credentials. The migration verifies every credential before committing; it is idempotent and never prints plaintext. Run the WhatsApp session with the minimum WhatsApp group privileges needed. Review audit logs for owner, group, plugin, and permission changes.

Plugin runtime loading is not a strong Node sandbox. The operator console warns before proceeding with unverified plugin installs or sideloads, but unverified packages are not blocked by a runtime policy toggle. Local development directories still require `PLUGIN_ALLOW_LOCAL_DEV=true`. Checksums support review and tamper detection, but in-process plugins still run with normal Node privileges after they are installed and loaded.

Commands marked as dangerous are durably rate-limited per actor, action, and scope. Commands that declare `auditAction` are centrally audited in the application runtime, including allowed, denied, and failed outcomes. Commands that declare required bot capabilities are checked against live group capabilities before execution.

The adapter supports documents from in-memory buffers or file paths. Scheduled events use native chat support when available and otherwise fall back to a formatted text event message.

## Roadmap

- Additional managed-group operational plugins.

## Topomare integration details

The rest of this reference describes integrations of the maintainers'
Topomare deployment and some console details.

Topo & Maré account admission uses the private registration-link service's
`resolve-whatsapp` operation to resolve an exact, known WhatsApp contact. The
Integration Manager membership hook reads authoritative whatsmeow snapshots;
transport failures stop membership publication instead of refreshing cached
membership timestamps. Account acceptance remains owned by the Platform Hub.


### Browser registration and authenticated Chat Archive

The private OIDC endpoints `/v1/internal/topomare-registration/membership` and
`/v1/internal/topomare-registration/otp` use the existing registration provisioner
client and `topomare-api` audience. OTP delivery requires the configured MFA
receiver and release readiness, a known exact WhatsApp identity, and current
WhatsApp membership in a scope whose Integration Manager enables
`account.registration.v1`. Registration uses the same sensitive acknowledgement,
rate-limit and idempotency receipt service as sign-in and recovery. Code and
explanation provenance is stored before sending; transport history, echoes and
quoted copies are excluded from the archive without storing code bytes.
Before HTTP startup, retained login and recovery receipts are matched against
exact historical WhatsApp message IDs and quote targets. Only proven matches
receive durable suppression markers; ordinary numeric messages remain visible.
Startup logs unresolved receipt counts without message contents, and later
private capture/replay can recognize an old address from the same receipt keys.

The separate archive reader `/v1/internal/topomare-chatarchive/read` requires
`TOPOMARE_CHATARCHIVE_MODE=active`, `TOPOMARE_OIDC_ISSUER`, a dedicated
`TOPOMARE_CHATARCHIVE_SERVICE_OIDC_CLIENT_ID` with audience `wabp-chatarchive`,
explicit `TOPOMARE_CHATARCHIVE_SCOPE_IDS`, and canonical HTTPS
`TOPOMARE_CHATARCHIVE_PUBLIC_URL` (normally `https://chatarchive.topomare.de`).
Apply the additive archive migration before activation. Startup backfills durable
scope provenance from existing links and audit evidence; unresolved chats remain
inaccessible through the web reader. Current membership is checked against
whatsmeow for every read, alongside the verified central subject link.

When Chat Archive enables website access for an eligible scope, the private
`/chatarchive` menu can offer a link for the selected chat. The website checks
current membership and archive access when the member opens it. Administrators
can enable a separate private notice and set its wording in Chat Archive. It
inherits the existing scope or account template when left blank and supports
`{archiveUrl}`, `{scopeName}` and `{userDisplayName}`. Archive Courier handles
newcomer files and administrator-requested sends. WABP handles capture,
retention, search and export.

### Persisted plugin wording

Every plugin also exposes its catalog in **Messages**, using the shared source
editor, variable chips, previews and automatic translations. Platform replies
have Settings → **Bot replies**, with bot defaults and community/group overrides.
At startup, WABP saves current package and installed language-pack wording as
account-owned configuration without calling AI. Existing saved wording wins;
upgrades seed only new keys. Legacy plugin catalogs use separate host storage,
preserving their existing configuration and custom builders. Fields start with
the current wording. A source edit is stored at once, without the AI; a
concurrent edit preserves the draft and leaves saved text unchanged. Since 12-09
its translations follow in the background, once editing has paused for 30 s (at
most 2 minutes after the first change, or at once when the editor is left or
**Update translations** is pressed). Until then each other language keeps its
previous translation, and the settings page says which texts are waiting. A
failed translation never undoes the save: it retries after 1, 2, 5, 10, 30 and
then every 60 minutes, and the page shows the next try with a **Try now** button.
The queue is kept in `JobRecord` rows (`configured-text-translation`), so a
console restart resumes it. Translations stored in the background never count
as an edit conflict.

Plugins can declare `configuration.configuredMessages` and `configuration.localizedText` using SDK 0.3.25 / core API 0.3.13. Saved community catalogs use `messages` with a version, owning namespace, default language and language catalogs. Authored fields use the SDK localized-text value and remain canonical at their existing config paths. Runtime hydration uses the router's selected language or the scope/identity language for background work. The translator reads fresh saved catalogs when resolving a scoped operation, and never falls back to package wording for a namespace owned by that community.

Configuration migration callbacks receive the original layers plus enabled persisted language packs inside the same serializable snapshot transaction. Safe maintenance rollback is available through `node scripts/restore-plugin-configuration.mjs PLUGIN_ID ACCOUNT_ID BACKUP_KEY --apply` in the application's image with its normal database environment. Stop affected runtimes first and coordinate the matching code/package rollback. A new atomic snapshot preserves current edits before restoration; the original snapshot is retained.

Older packages organized long settings with the shared `workbench` renderer (`rendererOptions.pluginId` and ordered `settingsSections` of control IDs; controls declare `ui.settingsPath` for Configure links). Current packages declare `operatorConsole.settings.sections` instead; see [the console's plugin vocabulary](operator-console-control-catalog.md#plugin-console-vocabulary). The shared message builder sends segmented field paths with expected values and stable array-item guards, keeping dots in message IDs literal. Autosaves retain active drafts and show conflicts without reloading the workspace.

The Messages workspace edits one source value per message. Other languages are read-only generated copies, persisted with the source in the same optimistic write. Source edits update the scope language and all previously saved languages using a qualified model through AI Accounts. Templates, conditions, mentions, commands and URLs are protected; translation or schema failures keep the draft and leave the stored configuration unchanged. Changes through structural configuration controls also regenerate changed source fields. Changing a scope or global language prepares and validates missing translations before committing the preference. Existing translations remain intact until their source is edited or the operator chooses Update translations.

Authored localized templates expose **Original language** beside their editor.
Select the language the text was written in; you can search existing languages
or enter another language tag. Correcting a mislabeled original keeps its exact
text, replaces the conflicting generated copy for that language, and regenerates
only other languages. It never promotes the old translation to the original.
The source language is excluded from translation previews; a community using it
receives the original unchanged. Save an active wording draft before correcting
its language. Language and text changes use the same guarded, atomic save.

The message list has its own scroll region beside the editor on desktop and tablet. Small screens use list/detail navigation with Back to messages; drafts and selection survive navigation and resizing. A save response merges only the edited source and its generated translations, without reloading the control catalog or remounting the custom text editor.

### Operator workspaces

The console opens on WhatsApp conversations. Its primary navigation is Accounts, WhatsApp,
Plugins, Settings and Operations. Existing console URLs remain valid. Select a
bot in the header before using account-specific workflows; changing bots clears
conversation and scope selection.

WhatsApp uses one conversation workspace: chats and contacts on the left, history
and a composer on the right. Each conversation opens its WhatsApp settings and
scope settings in place, without losing the conversation list or its draft.
Communities open their subgroup conversations; inherited scope settings clearly
identify the community and the other conversations affected by a change. Contact
address books are account-specific; legacy global contact snapshots are retained
as historical provenance and are not copied into every account. Use Sync WhatsApp
to populate an account's directory. Manual bot-access grants preserve derived
roles and ownership.

Manual messages use the interactive outbox and do not enroll conversations or
change bot permissions. Files are uploaded through bounded, account-bound opaque
attachment IDs. Recorded audio is converted to OGG/Opus with FFmpeg. The console
shows provider acceptance separately from delivery; failed manual sends require
inspection before retrying. WhatsApp Web feature-gap operations require its
linked provider. The standalone Chat Archive application remains read-only.

Plugins → Library & WABS contains the tabs Installed, WABS, Updates and Sources. In **Updates**, the owner can update all eligible packages, enable hourly automatic updates, or exempt individual plugins from automatic updates. Plugin workspaces
open from the library or plugin detail page. Operations → Attention lists unresolved
warnings and errors; Diagnostics shows the health of the bots, their connections, the database and plugins.

Operator drafts stay in the current browser tab per account and conversation, including attachment references and reply selection, until sign-out. Attachments expire after 24 hours; queued deliveries retain their files. Manual sends expose queue/provider-acceptance status and require inspection after an uncertain failure. Failed manual sends appear in Attention with the exact conversation link. Group invite joins distinguish confirmed membership from requests awaiting approval; join-request controls require actual WhatsApp administrator capabilities.

Integration Manager coordinates the scoped Calendar, Piwigo and Chat Archive apps. The runtime release procedure covers upgrades from Workspace Connector, standalone Gallery checks and receipt-preserving rollback. workspace plugin cutover record (kept with the maintainers' release records)
