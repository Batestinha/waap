# Plugin runtime

This describes the plugin runtime through **Core API 0.3.100**. The file
keeps its old name (`plugin-runtime-v0.2.md`) because other repositories link
to it. [Core API versions](#core-api-versions) lists what recent versions added.

The runtime lives under `src/platform/pluginRuntime`. It verifies and loads
packages installed from WAAPS or another plugin source (see [WAAPS](wabs.md)).
AI Assistant uses the verified `host.conversation.v1` contract and is installed
as `official.nl-assistant`. Upgrades from the bundled Assistant preserve its
existing installation identity and configuration.

A plugin exports a `BotPlugin`: a manifest plus optional `registerCommands`,
`registerHooks` and `registerServices` functions. Lifecycle install, update
and remove hooks use the `lifecycle` property. Plugins import host types and
helpers only from the SDK (`packages/plugin-sdk`), never from WAAP's source.

See [replaceable plugin workers](plugin-workers.md) for live activation,
drain receipts, durable function compatibility and rollback.

## Package manifest

A package carries `wa-plugin.json` next to its compiled code:

- **`schemaVersion`:** 2, or 3 for packages that declare `memberSubscriptions`.
- **`name` and `author`:** the title and author the console shows.
- **`coreApiRange`:** the Core API versions the package works with, for
  example `^0.3.52`. Installing or loading at a core outside the range fails.

The rest mirrors the runtime manifest:

- commands, permissions, event subscriptions and background jobs;
- dangerous actions, services, dependencies and integrations;
- databases and member subscriptions;
- `consoleOperations` and `operatorConsole`.

WAAP compares the package manifest with what the code declares when it loads
the plugin, and refuses a mismatch. `consoleOperations`, for example, must list
the operations in the order the code registers them.

The console side (settings sections, controls, panels and the generic
builders) is described in
[the console's plugin vocabulary](operator-console-control-catalog.md#plugin-console-vocabulary).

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

`registerHooks(context)` returns hook handlers. The context exposes logger, audit, scoped config lookup, persistent plugin data, ephemeral plugin data, queue, i18n, and scoped platform helpers such as `exportChatArchive`. Archive exports require a `unitId`, and the runtime verifies that the requested chat belongs to that plugin scope before rendering the document. Core API 0.3.16 adds `archivedStickers`: `list` returns one page (up to 200, ordered by media id) of a scope chat's stored, unredacted, unexpired, user-visible archived stickers, excluding sensitive messages, and `stage` copies one of them into the plugin's own media store through `stageBuffer`, with the same size, naming and hashing rules as a live download. Both calls verify that the chat belongs to the requested plugin scope, and each non-empty listing is audited as `plugin.archive.stickers.listed`. No other archived media type is exposed. Core API 0.3.20 adds `accountStickers.setFavorite({ unitId, files, favorite })`: it adds (or removes) 1–30 WebP stickers to the bot account's favourite stickers, the only sticker collection WhatsApp syncs to all of an account's devices (installed packs stay local to each phone). The whatsmeow daemon uploads each sticker and sends one `favoriteSticker` app state mutation per sticker (regular_low, version 7, indexed by the file's SHA-256). The plugin must be enabled in the scope, and each call is audited as `plugin.account.stickers.favorited` or `.unfavorited`. When the favourites list on the server no longer matches the bot's copy, the daemon asks the primary phone for a repair; core API 0.3.21 reports such pending repairs in the runtime status (`appStateRecovery`), the operator console raises a WhatsApp notice once one has waited 30 minutes, and plugin console operations may read the plugin's own staged media (`context.mediaStore.read`) to show it to operators. Core API 0.3.22 adds `commandsPassThrough` to prompt handler registrations: a menu registered with it (the core help navigation uses it) lets a typed command run instead of answering "unrecognized option", and `/cancel` closes such open menus even when no flow is active. The context does not expose raw WhatsApp transport.

Hooks receive scoped group events:

- `onMessage(event)` for normalized group messages.
- `onParticipantChange(event)` for joins, leaves, admin changes, removals, and membership requests.
- `onPollVote(event)` after FlowPrompt handling.
- `onPluginJob(event)` for queued plugin jobs.

Hooks return `PluginAction[] | void`. They cannot consume messages or cancel command routing.

Other hooks:

- `onRuntimeReady` (Core API 0.3.1) recovers a plugin's work after the host has verified the account's identity, before the worker starts.
- `onScopeTransfer` (subscription `scope.transferred`, Core API 0.3.45) tells the receiving account's plugins about every applied "Move a community". It runs at ready and every 2 minutes, at least once per binding, so a bot that was stopped during the move hears about it at its next start. Rolled-back transfers are not delivered.

## Commands

Plugin command handlers may continue returning ordinary command text. The command context also exposes plugin-scoped config/data/ephemeral-store helpers, declared plugin databases, and `enqueuePluginJob` for bundled and installed runtime plugins that need stateful commands.

When a plugin command returns `pluginActions`, the reply router passes those actions through `PluginActionExecutor` with the resolved scope, group, and management mode. Command handlers should not call transport directly.

## Services

`registerServices(context)` exposes versioned methods declared in `manifest.services`. Callers use `context.services.call({ serviceId, method, unitId, input })`; the registry verifies that the provider and caller plugins are enabled for the scope, validates method input and output with Zod, applies method permissions when declared, times out slow calls, and audits mutation calls. Services are the supported cross-plugin API boundary; plugins should not add provider-specific callbacks directly to command or hook contexts.

Service-only plugins may omit commands, event subscriptions, hooks, jobs, and assistant metadata. `official.geocoder` is distributed through WAAPS as a service-only example: consumers call `official.geocoder.v1.geocode`, `reverseGeocode`, or `mapLinks` and render the structured response themselves. Expected misses are represented as empty results or `null`; provider, validation, timeout, and cancellation failures reject the service call.

The ephemeral store also exposes an atomic expiring set-if-absent operation for distributed provider request leases. Provider plugins should use it when calls may originate from both the account runtime and worker, then recheck their response cache after acquiring the lease.

## Member subscriptions

Schema 3 packages declare `memberSubscriptions` in the runtime manifest, the safe package manifest and WAAPS release metadata. Use `[]` for plugins with no offers. Existing schema 2 packages continue to load. The `@waaps/plugin-sdk/member-subscriptions` export supplies declaration validation, service metadata and handler registration.

Each offer has a provider-local ID, a localized title, a provider-owned service ID and a scope (`current` or `community`). An internal offer declares localized choices and implements `read` and `set` using its existing member preference store. Repeating a choice must preserve scheduled work. Both methods receive the host-verified actor and scope and return `{ choice }` or `null` for an ineligible member. The host can bind a declared boolean identity setting to the caller when a setter runs.

An external offer implements only `read`. It returns a credential-free HTTPS management page and a choice of `on`, `off` or `null` for unknown status. The authenticated provider owns changes. In the Calendar integration, the choice describes issuance of the Workspace Hub feed. Members open `/subscriptions` to discover eligible offers and make changes privately.

## Private messages

Plugins queue private messages with ordinary `message.sendText` actions, and
WAAP's account-wide private-message limits pace them. Plugins don't pace
themselves. See [Private message safety](private-message-safety.md) for the
limits and for who counts as a newcomer.

- `deliverBy` (Core API 0.3.42): a message still held when it would pass this
  time goes to its `privateDeliveryFallback` group as a mention. Without a
  fallback it is dropped. Either way it fails with a clear reason, audited as
  `outbox.private_message_expired`, so a burst never arrives days late.
- `privateDeliveryStatus(unitId, keys)` on the hook context reads where the
  plugin's own queued messages stand: queued, held (with `nextAttemptAt`),
  retrying, sent, failed, fell back, expired or unknown. It covers only the
  messages that plugin queued in that scope on this binding.
- `privateDeliveryEstimate(unitId, recipients)` on the hook context (Core API
  0.3.61) says how long private messages to these people would take under the
  bot's limits if queued now, and how many of them never contacted the bot.
  Nothing is sent or reserved; the plugin decides whether it is soon enough.
- A batch (`executeMany`, or the operator capability `executeActions`) reports
  each action's outcome in order (Core API 0.3.44): executed, deferred (a
  group fallback was queued), rejected or failed, each with its reason.

## Identity

Plugins see people as stable identity IDs, never as WhatsApp addresses they
resolve themselves.

The optional `identityAccess` capability returns verified identities and their
enabled scope memberships. Since Core API 0.3.53 a federated sign-in link names
the person's account with a generic `accountId`
(`VerifiedFederatedSubject.accountId`). `topomareUserId` remains as a
deprecated optional alias.

## Crews and host contracts

- `operator.crewWorkers()` (Core API 0.3.45) lists the worker bots of the crew
  this bot employs, with each one's identity, WhatsApp ID and whether it is
  running; it returns `[]` otherwise. Onboarding and Bot News, for example,
  create their groups with a worker bot rather than a person.
- `hostContracts` (Core API 0.3.47) declares a host role the plugin fulfils,
  as `[{ contract, serviceId? }]` with contract names like `host.<area>.v<n>`.
  The runtime finds the workspace-registration owner and the archive-access
  provider this way. Exactly one declaring plugin wins; two make the lookup
  fail closed.

## Controlled Actions

Plugins request side effects by returning controlled actions such as `message.sendText`, `message.sendDocument`, `message.sendMedia`, `message.sendSticker`, `message.delete`, participant add/remove/promote/demote, group locks, invite revoke, subject/description updates, membership approval/rejection, `plugin.enqueueJob`, and `audit.record`.

The executor audits every action as `plugin.action.executed`, `plugin.action.rejected`, or `plugin.action.failed`. Document-send audits summarize filename, MIME type, and size instead of storing document buffers. `message.sendSticker` (core API 0.3.15) sends an `image/webp` file as a native WhatsApp sticker: it takes no caption or mentions, and transports reject non-WebP files instead of degrading them to images. `message.sendStickerPack` (core API 0.3.17; up to 60 stickers from 0.3.18, previously 30) sends WebP stickers as one native WhatsApp user-created sticker pack: the whatsmeow daemon builds the pack layout (a store-only zip, without data descriptors so Android can read it, of `base64(sha256).webp` stickers with `/` replaced by `-`, plus the first sticker as tray icon, uploaded as `sticker-pack`, and a 252px 2×2 JPEG chat-card thumbnail uploaded as `thumbnail-sticker-pack` with the same media key). From core API 0.3.19 the host makes every pack sticker meet WhatsApp's pack rules first: it scales it onto a transparent 512×512 canvas and recompresses it to at most 100 KB (still) or 500 KB (animated), thinning animated stickers to every other frame with doubled delays when quality alone is not enough; compliant stickers pass through unchanged and conversions are cached by content hash. Only whatsmeow implements `sendStickerPack`; on other transports the action fails and is audited, so plugins should keep a single-sticker option. Dangerous actions must be declared in `manifest.dangerousActions` and pass bot capability checks before transport mutation.

## Member Standings (retired)

Core API 0.3.24 added `member.setStanding` and `member.clearStanding`, and `context.memberStandingsForScope(unitId)`. WAAP no longer keeps moderation state:

- Both actions now fail, and the host provides no `memberStandingsForScope`. The SDK still declares them, but only so that older plugins still validate.
- A moderation plugin keeps its own cases and publishes them to other plugins as a read service. Group Administration 1.5.0 and later does this through `official.community-admin.standings.v1`.
- Consumers decide what a case means for them. Examples: Chat Archive for archive reads, Integration Manager for registration and membership projections, Onboarding for withholding welcomes.
- They enforce that through host decisions such as `access.restrict` (capabilities `chat-archive.read` and `private-commands`).

A moderation plugin subscribes to `message` and `participant.change`, keeps flood/link counters in the ephemeral store, records observations through audit actions, sends warnings in `ASSIST`, and requests deletion and removal only in `MANAGE` with the corresponding `dangerousActions` declared. It works over whatever groups its scope covers (`coveredGroupsForScope`), whether that is a community or standalone groups.

## Core API versions

The Core API is the contract between WAAP and plugin packages
(`PLUGIN_CORE_API_VERSION` in `packages/plugin-sdk/src/version.ts`). Versions
within 0.3 are meant to stay compatible: a package built for an older 0.3
version keeps loading. A retired capability, like member standings above,
still validates but no longer works.

| Core API | What it added |
| --- | --- |
| 0.3.31 | Versioned plugin relationships: `dependencies` and `integrations` in both manifests. |
| 0.3.32 | Member subscription providers (`memberSubscriptions`, package schema 3). |
| 0.3.33 | Plugin assistant reads and integration settings. |
| 0.3.34 | Versioned operation metadata; permission IDs shared across surfaces. |
| 0.3.35 | A plugin can own community inheritance: `resolveTopologyCoverage`, for roots an operator granted it. |
| 0.3.36 | Plugin-recorded access restrictions (`access.restrict`), enforced by the host; Chat Archive owns archive access for moderated members. |
| 0.3.37 | `interactionPolicy` for commands and flows ([command interactions](plugin-command-interactions.md)). |
| 0.3.38 | The shared console route for plugin operations: `GET/POST /api/v1/plugins/:pluginId/:unitId/operations/:operation`. |
| 0.3.39 | Plugins grant private command reach; workspace registration leaves the host. |
| 0.3.40 | `operatorConsole.panels`: plugins declare their own console panels. |
| 0.3.41 | `generic.console-view.v1`: panels return a console view that the host draws. |
| 0.3.42 | Paced private messages: `deliverBy`, fallbacks and `privateDeliveryStatus`. |
| 0.3.43 | Community creation works again; join requests say how they were made. |
| 0.3.44 | Per-action outcomes for action batches. |
| 0.3.45 | `operator.crewWorkers()` and the `onScopeTransfer` hook. |
| 0.3.46 | Collections say whether their people are members (replaces the `COMMUNITY_LIKE` scope kind). |
| 0.3.47 | `hostContracts`: host roles found by contract instead of plugin ID. |
| 0.3.48 | `machineRead: true` on controls the read-only monitoring login may show. |
| 0.3.49 | Console views: workflow fields and `visibleWhen`. |
| 0.3.50 | Console views: date fields, the archive history fetch as a panel endpoint, action notices. |
| 0.3.51 | `generic.configured-messages.v1`, the configured-messages editor for any plugin. |
| 0.3.52 | `generic.structured-list.v1`, an editor for lists of objects described by the plugin. |
| 0.3.53 | Neutral identity: federated links carry a generic `accountId`. |
| 0.3.54 | `configurable: false` on packaged controls that only show a value. |
| 0.3.56 | Scoped, transient content translation through `ctx.i18n.translateText`. WAAP distributes target language catalogs for installed plugins. |
| 0.3.55 | Dialog `fields` on console-view buttons; `collapsed` sections and `advanced` fields in `structured-list.v1`. The console puts every plugin's settings in one fixed order. |
| 0.3.57 | `aiTasks`: named AI tasks with model tiers, declared in the runtime manifest and `wa-plugin.json`. |
| 0.3.58 | `group.setInviteLinkAdminsOnly` and transport `setGroupInviteLinkAdminsOnly`: only admins, or everyone, can share a group's invite link. |
| 0.3.59 | `getOperatorBots()`: every bot of the operator, with its addresses, in hooks, jobs, commands and console actions. |
| 0.3.60 | Plugin AI tasks can declare a minimum and preferred reasoning effort. |
| 0.3.61 | `privateDeliveryEstimate`; human pace: hourly and daily budgets on every native WhatsApp call (private and group messages, group changes, lookups). Since 12-09, with no new version and no SDK change: rates with a burst replace the budgets, and a plugin action the pace refuses before anything happened returns `deferred` and is replayed by core, unless a later action changed the same thing first ([private-message-safety.md](private-message-safety.md)). |
| 0.3.62 | Archive documents expose `oldestSendableMessageAt`. An automatic archive document with `unlessHistoryBundleShared` is delivered unless WhatsApp confirmed a bundle of that size for the same recipient and group earlier in the batch. |
| 0.3.63 | Group actions use current enrollment and scope coverage. Legacy SDK mode fields reflect coverage. Plugins that declare roles get a scoped People and roles panel. WhatsApp supplies per-group membership and administrator status. A plugin subscribed to `participant.promotion.authorize` can veto native and plugin promotions through `authorizeParticipantPromotion`. |
| 0.3.64 | `whatsappAdministration` for managed-group plugins: WhatsApp group and community administration for an authorized command, limited to the command's scope. |
| 0.3.65 | Native flow choices are persisted and inline forms resume after a restart. `releaseContext` reads published release evidence; console views gain `link` nodes; a role can be `humanOnly`; messages carry `fromPrimaryPhone`. |
| 0.3.66 | `form` steps, a step's `introduction` and the flow's `completionOutput`, `completionAction`, choice `carousel`, `confirmationMode`, native workflow actions (event, channel, subgroup) and `getNativeEventAttendance`. |
| 0.3.67 | Archived list prompts carry `actionLabel`, the text on the list's button. The `table` flow output is retired: it still validates, but the engine sends nothing. |
| 0.3.68 | A flow option can carry an `imageId`: WAAP shows options that all have pictures as a carousel. WAAP decides how confirmations, open choices and runs of choice questions appear, sending several questions as one native form where every answer leads to the same next question; `confirmationMode` and `carousel` are deprecated. Operators can turn each native control type off per account. |
| 0.3.69 | `flowEngine.announceEvent` and `cancelEventAnnouncement`: a plugin declares an event announcement (what a WhatsApp event card shows, extras the card can't show, and an optional whole-message fallback) for an enrolled group of its scope; WAAP sends a card or text, then keeps it matching the event after every repeated call. `ScheduledEventInput` gains `call` and `extraGuestsAllowed`. |
| 0.3.70 | `message.sendContacts` and the optional transport method `sendContacts`: 1–20 contact cards (name, 1–5 international numbers, optional organization) as one WhatsApp contact message. WAAP writes the vCards; providers without contact cards (only whatsmeow sends them) reject the action. |
| 0.3.71 | `accountStickers.listFavorites`: the bot account's current favourite stickers, as the hex SHA-256 of each sticker file. WhatsApp keeps favourites with the account, so registering it again on a new primary device can empty them; a plugin compares the list with what it favourited and favourites the missing ones again. |
| 0.3.72 | `countNativeHistory` (hook context, and the console archive capability): how many archived messages one native WhatsApp history share could carry for a member who joined at a given time, counted with the share's own archive rules, window and limit. Archive Courier compares it with what the share carried. |
| 0.3.73 | WhatsApp text surfaces and other plugins' text variables (SDK 0.3.84). `@waaps/plugin-sdk/text-surfaces`: each surface's limit in code points (message 65536, caption 1024, group/community/channel name 100 and description 2048, poll question 255 and option 100, contact name 100), `whatsAppTextLength` and `fitWhatsAppText`; a text control names its surface in `ui.textSurface` and a builder's text capabilities in `surface`, and the console's text builders count the rendered preview against it (its own words must fit; a longer sample only warns). `@waaps/plugin-sdk/integration-text`: a provider declares `services[].textVariableSets` (id under its plugin id, context `place-day`, a read method, variables); a consumer offers a set in `ui.templateIntegrationSets` (conditional-values-v2 only) or a capabilities text's `integrationSets`; the controls response lists the declared peers' sets (`textVariableSets`, with `available` when the peer is enabled in the scope); at render time `readIntegrationTextValues` asks the provider only for the tokens the text uses and never throws. |
| 0.3.74 | Community setup and source names for member news (SDK 0.3.85). `PluginReleaseContext.setup()` (optional; absent before) returns `{ facts }` for the executing scope: plain-English sentences about optional core features there (which archive website serves the community, if any, and whether the AI assistant answers its members), each saying which changes do not reach the members when the feature is off or served by something else. `PluginReleaseEvidence.name` is the source's display name ("WAAP", or the plugin's manifest name), and `partial` (already sent since 12-08) is now typed. Bot News 0.10.0 gives both to its AI drafts. |
| 0.3.75 | Richer console layouts, readable save errors (SDK 0.3.86). `structured-list.v2` layouts for `generic.structured-list.v1`: a `view` that is a `form` (v1's sections) or a `timeline` of stages with WhatsApp-surface previews (`message`, `reply`, `poll`, `group`, `card`, `calendar-entry`, `note`), `steps` that draw a list as one step per row, `enabledPath` stages, `condition` fields, `keepWhenHidden`, `optionsFrom.where`, `rowRole`, and items with `provides`, `idFrom`, `summary` and `display`; the optional `draftCapabilities` endpoint answers `capabilities` for the unsaved item. A refused settings save answers `issues: [{ path, message }]`; an issue about one language of a saved text ends its path with `'$text', locale` (`localizedTextIssuePath`), and the save then keeps the source wording there until it is translated again. `validateTemplatePredicateIssues`, `simplifyValueTemplateForRemoval`, `valueTemplateUsesRemoval`, `simplifyTemplatePredicateSource` and `structuredSlug` are new pure helpers. |
| 0.3.76 | Timeline layouts separate settings from sequences (SDK 0.3.87). A `structured-list.v2` timeline view may carry `settings` (form sections drawn above the timelines and edited in place) and `timelines` (up to 4 titled timelines, e.g. the private conversation, then what happens to an event over time) instead of one `stages` list. A stage gains `when` (what starts it, drawn on the line before it, `{path}` values like a note) and `visibleWhen` (drawn only while an item path holds one of the values); a stage with no fields, steps or panel is the plugin's own fixed step, shown but not edited. Up to 4 timelines and 40 stages (20 in one). `rowRole.condition` is the plugin's own rule for when the row holding the role is used, drawn on that row and read by the sample event. Previews mark values the plugin gave no example for as stand-ins. Long field palettes fold behind "Insert a field". A layout with `stages` reads as before. |
| 0.3.77 | Plugin-recorded permission suspensions (SDK 0.3.88). Actions `permission.suspend` (identity, `ref`, 1–32 `permissions`, optional `endsAt`, reason) and `permission.restore` revoke a person's permissions inside the executing plugin's scope tree, for a while or until restored; the host denies them on every check (commands, workflows, tools, `permissionHoldersForScope`) whatever roles, exceptions and membership allow, never for the owner or a subowner. The host refuses unless an operator lets plugins revoke permissions on the bot (console Access page, off by default), and for owners, subowners, permissions no installed plugin declares, the host's governance permissions (`permission.*`, `plugin.*` management, audit, ops, scope management), and permissions whose plugin is enabled nowhere in the scope's tree. Readers `permissionSuspensionsForScope` (the plugin's own) and `suspendablePermissionsForScope` (`{ allowed, permissions }` with plugin names and operation titles). Operators see and restore every suspension on the Access page. Command metadata `permissionDefault: 'allow'`: the command's `permission` is held by everyone the command's other rules let in, so a command anyone may use can declare a permission an operator denies per person (an exception) or a plugin revokes; help shows the command the same way. The plugin command context no longer carries the host's permission manager (`permissions`); no plugin used it. |
| 0.3.79 | Queue priority (SDK 0.3.90). `PluginManifest.queuePriority: { reason }` (1–300 characters, checked against the package manifest). Every call to WhatsApp goes through the account's pace gate, with no exceptions; work a plugin starts (hooks, jobs, actions, outbox messages) runs in the background tier unless it answers someone. A plugin that declares queue priority gets a switch in the console (Queue priority, per account, off by default, asks first); when an operator turns it on, the plugin's work runs at the critical tier: it never waits for the pace and skips "one message until they reply", but it still counts against the pace, and WhatsApp's rate-limit pause still stops it. Hosts before this ignore the field. See `docs/private-message-safety.md#the-pace-gate-no-exceptions-12-09`. |
| 0.3.80 | Built-in steps and operators' variables in structured lists (SDK 0.3.91). `structured-list.v2` fields may be `shared: true` (a value at a path from the configuration root, saved through the plugin's control at that path, drawn "Shared by all <noun>s"), kind `variable` (picks one of the variables its capabilities offer, `variableTypes` narrows them) and kind `option-values` (a text for each answer of the variable a sibling `variablePath` holds, `[{ option, template }]`). A stage's `provides` lists the variables it gives later texts. The top-level item's `variables: { list, name, template?, description? }` names the list whose rows define variables, and every text palette offers "New variable". Additive; v1 layouts are unchanged. |
| 0.3.82 | Built-in steps among a steps list's rows (SDK 0.3.93). A `structured-list.v2` stage's `steps` may carry `builtIns: { orderPath, entries: [{ id, stage, fixed?, passesFixed?, condition? }] }` (up to 8): each entry names another stage of the same timeline (one without steps), which the console then draws inside the sequence instead of in its own place, where the item's string list at `orderPath` puts it. That list holds the built-in ids and `'*'` for each row in the rows' own order, so renaming or reordering rows never breaks it. The console moves rows past built-ins (and built-ins past rows) by changing the list, keeps it whole when rows are added or removed (safe delete included), never moves a `fixed` entry or lets a row cross one, lets a `passesFixed` entry cross fixed ones, and draws `condition` (the plugin's rule for when the step is asked) as a built-in "Only when …" read by the sample event; a skipped entry takes back the variables its stage `provides` from the steps after it. An issue at `orderPath` is placed on the steps stage. `structuredSequence` (the list made whole for a row count: unknown and repeated ids dropped, missing ones added) and `structuredSequenceEntries`, `structuredSequenceMove`, `structuredSequenceRowSlots`, `structuredSequenceInsertRow`, `structuredSequenceRemoveRow` are pure helpers in `@waaps/plugin-sdk/structured-list` for the plugin's own normalizing and validation. A core before 0.3.82 ignores `builtIns` and draws those stages in their own place, so a plugin that relies on the order requires `coreApiRange` ≥ 0.3.82. |
| 0.3.85 | Grouped timeline row editors and scoped sample answers (SDK 0.3.96). A structured list can declare `editorGroups` and opt in to `draftSamples` for dependent option previews. |
| 0.3.87 | Branches in structured lists (SDK 0.3.98). A `structured-list.v2` stage's `steps` may carry `branches: { path, rowPath }`: the item keeps its branches at `path` (`StructuredBranch[]`: `{ id, on, in?, arms: [{ id, values }], otherwise?: { id } }`, nested through `in`) and each row names its path at `rowPath`. The console draws a branch as one block with its paths, and lets operators select several rows to move, copy, place in a path or delete together. `structuredBranches`, `structuredBranchArms`, `structuredBranchPath`, `structuredBranchArmIds`, `structuredBranchArmCondition`, `structuredRowBranchCondition`, `structuredBranchTree`, `structuredBranchStep`, `structuredBranchArmSlot` and `STRUCTURED_BRANCH_LIMITS` are new pure helpers; the plugin applies `structuredRowBranchCondition` with the row's own condition. |

Earlier versions are noted where they appear above (for example archived
stickers in 0.3.16 and sticker packs in 0.3.17). The SDK README lists the
capabilities by module.

### Core API 0.3.90 and SDK 0.3.101

A hook can check `canApproveMembership(unitId, groupWid)` before handling a delegated join request.
The dispatcher checks authority again before approval. A grant does not change management mode.
A plugin can opt into crew SQLite storage with `crewSharedData` after a coordinated migration.
Its delivery receipts follow the active crew. `PluginDataStore.compareAndSet` conditionally replaces one
record after checking the previous JSON value, with undefined meaning the record must be absent.
Archive documents can name a declared `retryJob` to reconstruct one unsent part after a pace hold.
The payload must contain identifiers and selection parameters only. Use the existing delivery estimate
for voting deadlines. Legacy reply quotas and independent private poll caps no longer apply.

### Core API 0.3.97 and SDK 0.3.107

A plugin can declare `crewMentions: true`. A mention of any bot of the crew serving a group (running or
not, by phone number or LID) is then a request to the crew: one crew bot handles it, chosen like all
shared work (synergetic: the bot that can start soonest, ties spread by a hash of the work). Its
message events carry `mentionsCrew` and `crewMentionIdentityIds`; `mentionsBot` still means this bot
itself. A message that quotes a crew bot's own message stays with that bot while it can take it, so
conversations, approvals and workflows keep their owner. The host records routing for crew mentions
(`plugin.crew_request.routed`, no message text) and flags `plugin.crew_request.unhandled` when the
plugin that took one returned nothing, so an opted-in plugin should always return an action (an
`audit.record` outcome will do). The installed AI Assistant opts in.

### Core API 0.3.102 and SDK 0.3.112

A `console-view.v1` panel can embed a single item in the shared structured editor using a
`structured-list` block. Its declared save operation receives `{ item }` and returns the
updated block, including any revision guards for its buttons. A plugin can describe template
chips at the path `['item', 0, field, '$text']` and refresh them through a declared
`draftCapabilities` operation. Set `tokenChips: true` on a `token-substitution-v1` text capability
to show its tokens as chips in the editor. The item, its validation and its storage belong to the plugin.

A `workflow` field can declare `routing` with exact answer choices and labeled destinations.
The workflow builder returns a program with `host.workflow.route` nodes. A node has an optional
`answer` equality condition and a `destination` input. The plugin validates the program and
applies its own routing rules.

### Core API 0.3.103 and SDK 0.3.114

A setting, field, action or section that only works with another plugin names it in `requires`
(`plugin-requires.ts`). The console shows "Needs <plugin>" beside it and, while that plugin is not
installed or is turned off in the Bot Profile being edited, greys it out with the reason and a link to
turn the plugin on. A manifest control may only require its plugin's declared dependencies or
integrations. `GET /api/v1/operator-console/plugin-requirements?runtimeBindingId&unitId` lists the
installed plugins with their names and whether each is on in that Bot Profile.

When a managed subgroup is created for a person and WhatsApp does not let the bot add them, the host
now tells that person privately what happened and how to join (the group link, or the WhatsApp
invitation already sent), once per group, person and outcome, in their language
(`core.subgroup.creatorNotice.*`). Plugins no longer send this notice themselves.
