# Plugin Runtime v0.2

The plugin runtime platform lives under `src/platform/pluginRuntime`. Bundled first-party plugins live under `src/plugins/official`; installed plugin packages are loaded through the runtime manager. Plugins export a `BotPlugin` with a manifest plus optional `registerCommands`, `registerHooks`, and `registerServices` functions. Lifecycle install/update/remove hooks use the `lifecycle` property.

## Manifest

Use `eventSubscriptions` to opt into runtime hooks:

- `message`
- `participant.change`
- `poll.vote`
- `plugin.job`

`commands` can be empty when at least one event subscription or service is declared. `services` declares versioned plugin-to-plugin APIs such as `official.weather.v2`; every runtime registration must match the manifest declaration. `backgroundJobs` lists plugin-local job names, and `dangerousActions` must list every mutating controlled action the plugin may request.

Third-party package manifests must include safe operator-console config metadata under `operatorConsole` when the plugin has config defaults. `configPaths` lists every leaf config path, `controls` lists plugin-scope config controls the console may render, `pages` lists optional plugin-contributed console pages, and `internalConfigPaths` classifies paths that intentionally have no console control. Plugin pages are limited to safe generic renderer IDs such as `controls`, `resource`, and `workbench`; packages cannot inject arbitrary JavaScript or React into the operator console. Package parsing rejects uncovered or unknown paths without importing plugin code; trusted runtime loading also verifies that declared paths match `manifest.configSchema.parse({})`.

Plugins that need relational local state declare SQLite databases in `manifest.databases` and package `databases`. Each declaration names a database, uses `engine: "sqlite"`, uses `scope: "account"`, and points `migrations` at a package-local directory of ordered `.sql` files. Install/update applies those migrations into `PLUGIN_DATABASE_DIR/<whatsAppAccountId>/<pluginId>/<name>.sqlite`; command and hook contexts expose only declared databases through `context.databases.open(name)`. Plugin status and operator-console plugin detail report declared database file sizes. Plugin removal preserves these files by default; pass `purge-data` to `/plugin remove` or `purgeData=true` through the operator-console operation only when plugin-owned database files should be deleted. Plugins should use this API for serious plugin-owned state instead of overloading `PluginDataRecord`.

Lifecycle data migrations use an account-scoped `PluginDataMigration` ledger. Only an `APPLIED` row for the current WhatsApp account and target data version suppresses execution; absent and failed targets are retried even when package installation metadata already names that version. The plugin manager is the sole startup migration owner and serializes schema preparation plus lifecycle work with one PostgreSQL advisory lock per account and plugin, including across different deployed data versions. Source-backed installation metadata advances its `dataVersion` only after the runtime owner completes the lifecycle migration. Read-only catalog and operator-console definition syncs refresh safe metadata without executing lifecycle code or claiming a data version.

## Hooks

`registerHooks(context)` returns hook handlers. The context exposes logger, audit, scoped config lookup, persistent plugin data, ephemeral plugin data, queue, i18n, and scoped platform helpers such as `exportChatArchive`. Archive exports require a `scopeId`, and the runtime verifies that the requested chat belongs to that plugin scope before rendering the document. Core API 0.3.16 adds `archivedStickers`: `list` returns one page (up to 200, ordered by media id) of a scope chat's stored, unredacted, unexpired, user-visible archived stickers, excluding sensitive messages, and `stage` copies one of them into the plugin's own media store through `stageBuffer`, with the same size, naming and hashing rules as a live download. Both calls verify that the chat belongs to the requested plugin scope, and each non-empty listing is audited as `plugin.archive.stickers.listed`. No other archived media type is exposed. Core API 0.3.20 adds `accountStickers.setFavorite({ scopeId, files, favorite })`: it adds (or removes) 1–30 WebP stickers to the bot account's favourite stickers, the only sticker collection WhatsApp syncs to all of an account's devices (installed packs stay local to each phone). The whatsmeow daemon uploads each sticker and sends one `favoriteSticker` app state mutation per sticker (regular_low, version 7, indexed by the file's SHA-256). The plugin must be enabled in the scope, and each call is audited as `plugin.account.stickers.favorited` or `.unfavorited`. When the favourites list on the server no longer matches the bot's copy, the daemon asks the primary phone for a repair; core API 0.3.21 reports such pending repairs in the runtime status (`appStateRecovery`), the operator console raises a WhatsApp notice once one has waited 30 minutes, and plugin console operations may read the plugin's own staged media (`context.mediaStore.read`) to show it to operators. Core API 0.3.22 adds `commandsPassThrough` to prompt handler registrations: a menu registered with it (the core help navigation uses it) lets a typed command run instead of answering "unrecognized option", and `/cancel` closes such open menus even when no flow is active. The context does not expose raw WhatsApp transport.

Hooks receive scoped group events:

- `onMessage(event)` for normalized group messages.
- `onParticipantChange(event)` for joins, leaves, admin changes, removals, and membership requests.
- `onPollVote(event)` after FlowPrompt handling.
- `onPluginJob(event)` for queued plugin jobs.

Hooks return `PluginAction[] | void`. They cannot consume messages or cancel command routing.

## Commands

Plugin command handlers may continue returning ordinary command text. The command context also exposes plugin-scoped config/data/ephemeral-store helpers, declared plugin databases, and `enqueuePluginJob` for bundled and installed runtime plugins that need stateful commands.

When a plugin command returns `pluginActions`, the reply router passes those actions through `PluginActionExecutor` with the resolved scope, group, and management mode. Command handlers should not call transport directly.

## Services

`registerServices(context)` exposes versioned methods declared in `manifest.services`. Callers use `context.services.call({ serviceId, method, scopeId, input })`; the registry verifies that the provider and caller plugins are enabled for the scope, validates method input and output with Zod, applies method permissions when declared, times out slow calls, and audits mutation calls. Services are the supported cross-plugin API boundary; plugins should not add provider-specific callbacks directly to command or hook contexts.

Service-only plugins may omit commands, event subscriptions, hooks, jobs, and assistant metadata. `official.geocoder` is distributed through WABS as a service-only example: consumers call `official.geocoder.v1.geocode`, `reverseGeocode`, or `mapLinks` and render the structured response themselves. Expected misses are represented as empty results or `null`; provider, validation, timeout, and cancellation failures reject the service call.

The ephemeral store also exposes an atomic expiring set-if-absent operation for distributed provider request leases. Provider plugins should use it when calls may originate from both the account runtime and worker, then recheck their response cache after acquiring the lease.

## Member subscriptions

Schema 3 packages declare `memberSubscriptions` in the runtime manifest, the safe package manifest and WABS release metadata. Use `[]` for plugins with no offers. Existing schema 2 packages continue to load. The `@wabs/plugin-sdk/member-subscriptions` export supplies declaration validation, service metadata and handler registration.

Each offer has a provider-local ID, a localized title, a provider-owned service ID and a scope (`current` or `community`). An internal offer declares localized choices and implements `read` and `set` using its existing member preference store. Repeating a choice must preserve scheduled work. Both methods receive the host-verified actor and scope and return `{ choice }` or `null` for an ineligible member. The host can bind a declared boolean identity setting to the caller when a setter runs.

An external offer implements only `read`. It returns a credential-free HTTPS management page and a choice of `on`, `off` or `null` for unknown status. The authenticated provider owns changes. In the Calendar integration, the choice describes issuance of the Workspace Hub feed. Members open `/subscriptions` to discover eligible offers and make changes privately.

## Controlled Actions

Plugins request side effects by returning controlled actions such as `message.sendText`, `message.sendDocument`, `message.sendMedia`, `message.sendSticker`, `message.delete`, participant add/remove/promote/demote, group locks, invite revoke, subject/description updates, membership approval/rejection, `plugin.enqueueJob`, and `audit.record`.

The executor audits every action as `plugin.action.executed`, `plugin.action.rejected`, or `plugin.action.failed`. Document-send audits summarize filename, MIME type, and size instead of storing document buffers. `message.sendSticker` (core API 0.3.15) sends an `image/webp` file as a native WhatsApp sticker: it takes no caption or mentions, and transports reject non-WebP files instead of degrading them to images. `message.sendStickerPack` (core API 0.3.17; up to 60 stickers from 0.3.18, previously 30) sends WebP stickers as one native WhatsApp user-created sticker pack: the whatsmeow daemon builds the pack layout (a store-only zip, without data descriptors so Android can read it, of `base64(sha256).webp` stickers with `/` replaced by `-`, plus the first sticker as tray icon, uploaded as `sticker-pack`, and a 252px 2×2 JPEG chat-card thumbnail uploaded as `thumbnail-sticker-pack` with the same media key). From core API 0.3.19 the host makes every pack sticker meet WhatsApp's pack rules first: it scales it onto a transparent 512×512 canvas and recompresses it to at most 100 KB (still) or 500 KB (animated), thinning animated stickers to every other frame with doubled delays when quality alone is not enough; compliant stickers pass through unchanged and conversions are cached by content hash. Only whatsmeow implements `sendStickerPack`; on other transports the action fails and is audited, so plugins should keep a single-sticker option. Dangerous actions must be declared in `manifest.dangerousActions` and pass bot capability checks before transport mutation.

## Member Standings

Core API 0.3.24 adds `member.setStanding` and `member.clearStanding`, two dangerous actions that record a moderation standing for one identity in the executing plugin's own scope:

- `member.setStanding { identityId, standing: 'suspended' | 'expelled', caseRef, endsAt?, reason }` records one case. Replaying the same case is a no-op. Recording a case ends any other active standing of that identity in the scope.
- `member.clearStanding { identityId, caseRef, reason }` ends the standing of one case.

A standing never changes WhatsApp membership and grants no group membership or permission. Plugins remove and re-add members with the ordinary group actions, and should emit `member.setStanding` first: a suspension captures the groups the identity belongs to at that moment. Both actions require `MANAGE` mode and a `dangerousActions` declaration, and are audited like every other action. `context.memberStandingsForScope(scopeId)` lists the active standings of a scope where the plugin is enabled.

What a standing means is decided by the host, not the plugin. In WABP:

- Chat archive reads keep a suspended identity's access to its scopes, and to the groups it belonged to when the suspension started (hidden community groups included). An expelled identity reads nothing of the scope, including groups the bot has left.
- Workspace Connector publishes suspended identities in the membership directory's optional `suspendedIdentityIds`. The Topomare platform lets them keep reading the chat archive there, while claims, roles and gallery access follow members only.

## Newcomer Guide And Linked Accounts

Core API 0.3.25 adds two read-only capabilities for onboarding plugins:

- `context.newcomerGuideFor({ scopeId, identityId, groupId?, groupWid?, maxEntries?, includeFamilies?, excludeFamilies? })` returns a short member guide for a scope where the plugin is enabled. The host renders it from the same help data as `/help`: only commands an ordinary member of that scope can use, in the identity's language. Pass the group the newcomer joined, because group commands are only listed with a group context. Families are help family keys.
- `context.identityAccess.hasLinkedAccount(identityId)` tells whether the identity has a verified, unrevoked sign-in link with the runtime's own configured issuer. The plugin never sees the issuer; without one configured, it is always false.

## Permission Holders

Core API 0.3.26 adds `context.permissionHoldersForScope({ scopeId, permission })` to hook, command and integration contexts. It is read-only. It lists who may use one of the plugin's own declared permissions (`requiredPermissions`) in a scope where the plugin is enabled. Each holder has an `identityId` and `via`, the ways they hold it, in this order: `owner`, `subowner`, `bot-admin`, `exception`, `role`.

The rules are the same as the host's command check:
- the account owner, active subowners and active bot-admin access records always hold it;
- operators can allow anyone else in that scope with an exception or a role, for example on the console's Access page;
- a deny exception in the scope leaves the identity out.

Use it to reach the people an operator chose. For example, a moderation plugin sends reports to whoever may moderate. Plugin jobs in the worker don't receive it.

## Management Modes

- `OBSERVE`: only `audit.record` and `plugin.enqueueJob`.
- `ASSIST`: also allows `message.sendText`, `message.sendPoll`, `message.sendScheduledEvent`, `message.sendDocument`, `message.sendMedia`, `message.sendSticker`, `message.sendStickerPack`, and `message.sendTextAndDocument`.
- `MANAGE`: allows declared dangerous actions when capabilities permit.

This lets future moderation or onboarding plugins run in observation mode first, then assist an admin, then manage the group only when explicitly configured.

## Jobs

Use the `plugin.enqueueJob` action for delayed or scheduled work. The job name must appear in `manifest.backgroundJobs`; the worker dispatches `plugin.job` to the target plugin's `onPluginJob` hook.

## Moderation Plugin Shape

A moderation plugin subscribes to `message` and `participant.change`, keeps flood/link counters in the ephemeral store, records observations through audit actions, sends warnings in `ASSIST`, and requests deletion, removal and member standings only in `MANAGE` with the corresponding `dangerousActions` declared. It works over whatever groups its scope covers (`coveredGroupsForScope`), whether that is a community or standalone groups.
