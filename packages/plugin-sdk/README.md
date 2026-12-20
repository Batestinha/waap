# waaps plugin SDK

`@waaps/plugin-sdk` is the only way a waap plugin reaches its host. It holds the
plugin contracts, types and pure helpers; runtime services, account ownership
and persistence stay in waap and are passed to plugins through their contexts.
The SDK never imports waap's source, production configuration or other plugins.

- **Version:** SDK 0.4.0, for **Core API 0.4.0** (`PLUGIN_CORE_API_VERSION`
  in `src/version.ts`).
- **Compatibility:** a package declares the Core API range it needs in
  `wa-plugin.json` (`coreApiRange`, for example `^0.3.52`).
- **What each Core API version added:**
  [the plugin runtime reference](../../docs/plugin-runtime-v0.2.md#core-api-versions).
- **Console UI** (settings sections, panels, console views, structured lists,
  configured messages):
  [the console's plugin vocabulary](../../docs/operator-console-control-catalog.md#plugin-console-vocabulary).

Import from the module subpaths, for example
`import type { ConsoleView } from '@waaps/plugin-sdk/console-view'`:

A console view select can declare a `lookup` for a read endpoint. The console sends its search text, page cursor and selected dependency values. The endpoint returns labelled options and a cursor when more results are available.

- **Plugin shapes:** `command-plugin`, `hook-plugin`, `service-plugin`, `durable-plugin`, `stateful-plugin`, `managed-group-plugin`, `integration-plugin`, `archive-hook-plugin`, `plugin-lifecycle`, `manifest`, `version`, `semver`.
- **Commands and conversations:** `commands`, `command-parser`, `command-metadata`, `command-interaction`, `command-targets`, `reserved-commands`, `flow-engine`, `flow-types`, `flow-prompts`, `flow-input`, `flow-preview`, `durable-flow`, `choice-parser`, `assistant-flow`, `assistant-tools`, `user-text`.
- **Actions and delivery:** `actions`, `operator-actions`, `operator-bots`, `external-actions`, `private-delivery`, `transport`, `transport-errors`, `transport-limits`, `message-ids`, `message-actor`, `cancellation`, `cancellations`, `error-identity`.
- **State, jobs and time:** `data-store`, `ephemeral-store`, `database`, `media-store`, `owned-data`, `workflow-store`, `jobs`, `clock`, `localized-date-time`, `date-template`, `chrono-locale`.
- **Configuration and the console:** `configuration`, `configured-text`, `controls`, `controls-types`, `console-operations`, `console-view`, `structured-list`, `templates`, `workflow-form`, `workflows`, `i18n`.
- **People, groups and access:** `identity`, `identity-access`, `participant-identity`, `participant-evidence`, `permission-holders`, `access-restrictions`, `access-types`, `member-standing`, `member-subscriptions`, `newcomer-guide`, `contacts`, `group-lifecycle`, `community-operations`, `community-errors`, `managed-group-operations`.
- **Polls:** `host-polls`, `poll-contract`, `poll-ordering`, `poll-readback`, `poll-vote-identity`.
- **Archive:** `chat-archive`, `archive-policy`.
- **Services and integrations:** `services`, `hooks`, `client-credentials`.

Core API 0.3.81 moves group participant identity evidence (`participant-evidence`) to version 2: `providerTargets: { baileys, whatsmeow }` becomes `targets: { phoneNumberJid, storageJid }`, named by use. `phoneNumberJid` is how a group create, add or link names the person; `storageJid` is the address WhatsApp stores them under (their LID when known, else the phone number). waap has had only the whatsmeow connection since 2026-12-09. The host builds evidence fresh for every operation and never stores it; a creator binding's `evidenceDigest` that a plugin kept from before stays a valid opaque reference. `GroupMetadataSnapshot.source` no longer lists `baileys.groupMetadata`.

`member-standing` describes the host standings of Core API 0.3.24, now retired:
the host no longer keeps them, and a moderation plugin publishes its own
standings service instead (Admin Assistant:
`official.community-admin.standings.v1`).

The sections below describe the contracts in the order they were added.

## AI tasks (core API 0.3.57)

Declare each model-backed feature in `aiTasks` in the runtime manifest and `wa-plugin.json`. Copy the same declarations into the waaps release entry. The description key belongs in the plugin's message catalog. Each declaration specifies the lowest usable tier and whether the feature can run without AI.

```ts
const aiTasks = [{
  id: 'translate-event',
  descriptionKey: 'official.event-manager.help.translate',
  operation: 'translation',
  requirement: 'required',
  tier: 'fast'
}] as const;

const result = await context.ai?.run('translate-event', { text, sourceLocale, targetLocale });
if (result?.kind === 'text') return result.text;
return t('official.event-manager.translate.unavailable');
```

Use `text` for a prompt and optional instructions, `structured` for a prompt with a JSON Schema, and `translation` for text and a language pair. Structured success returns a validated `value`. All three accept an abort signal. An unavailable result names the reason. A required feature reports unavailability, and an optional feature can continue using its fallback. waap binds the invocation's unit and plugin identity, selects the model and records usage.

Core API 0.3.60 adds optional task-level `reasoning.minimum` and `reasoning.preferred`. Both accept `low`, `medium` or `high`. For example, `tier: "balanced", reasoning: { minimum: "medium", preferred: "high" }` allows a qualified Balanced/Medium configuration. An unmet minimum yields an unavailable result. Omit reasoning for automatic selection. Publish the same declaration in all three manifests with a core range starting at 0.3.60 or later.

## Plugin relationships

Declare `dependencies` and `integrations` in both the runtime manifest and `wa-plugin.json`. Use an empty array when there are no entries. Each dependency names a `pluginId` and `versionRange` that waap must resolve before the plugin can run. Each integration also includes a `description` of up to 280 characters describing the feature it enables. waap shows these peers under **Supports**. A plugin must handle an integration being unavailable, including when the peer is disabled in the active unit. The registry version copies both arrays from the package. Use core API `^0.3.31` or a later compatible range so the host retains those declarations on installation.

Core API 0.3.103: a setting that only works with another plugin names it in `requires` (plugin ids, at most four; `plugin-requires.ts`). It is accepted on `console-view.v1` fields, actions and `form`, `structured-list` and `actions` blocks, on structured-list fields, sections and stages, and on a manifest control's `ui`, where each id must be one of the plugin's `dependencies` or `integrations`. The console draws "Needs <plugin>" beside the setting and, while that plugin is not installed or is turned off in the Bot Profile being edited, greys the setting out with the reason and a link to turn it on. Saved values are kept; the plugin still decides at run time what to do without the other plugin.

The SDK supplies portable plugin manifests, service declarations, command parsing and registration, assistant tool contracts, archive export contracts, durable flow and state interfaces, metadata-driven console controls, conditional templates, workflows, ephemeral storage and IANA timezone validation. Runtime services, account ownership and persistence stay in waap and are passed through plugin contexts. The SDK never imports host source, production configuration or optional plugins.

Console providers declare `consoleOperations` in signed package metadata and register their handlers through `registerConsoleOperations`. `PluginConsoleContext` fixes the account, runtime and owning plugin for each invocation. It supplies owned configuration reads, updates and compare-and-set, declared databases, account group lookup, unit clocks, audit and declared runtime actions. Read operations open SQLite in native read-only mode; resource-token routes cannot acquire operator or mutation authority. The provider validates its resource token and payload. waap loads the installed provider and manager from the same catalog snapshot and keeps database resources open until the operation settles. Plugins using this interface require core API `^0.3.4` or a later compatible range.

Core API `^0.3.5` adds account-checked unit ancestry, descendant lookup and console archive capabilities. The host rechecks chat coverage on every export and fixes the authenticated actor and maximum document size. Archive capture can add the selected unit while preserving existing coverage, privacy and retention settings. `configuration.profileEnabledOperationId` names an owned, declared operator mutation to run after unit enablement; its output is returned as `unitEnabledResult`. Providers decide whether their saved settings call for preparation. Resource-token routes cannot use archive capabilities.

The optional `identityAccess` capability binds membership lookup to the host's account, runtime and calling plugin. It returns stable identities and enabled unit memberships, with raw enabled configuration layers in inheritance order for preserving existing plugin merge contracts. It cannot query another plugin's configuration or resolve a WhatsApp address. Federated subject resolution requires current plugin membership and the runtime's configured issuer; the host retains verified identity and revocation authority. Managed plugins can register declared external actions through the same portable runtime capabilities.

Managed group plugins receive `ManagedGroupCommandContext`, `ManagedGroupRuntimeContext` and `ManagedGroupServiceContext`. The host supplies authorized group, archive and workflow operations. Group creation errors preserve uncertainty, completed creation checkpoints and recovery details across installed packages. Plugins must continue from those checkpoints and must not retry an uncertain creation as a new group. Lifecycle hooks receive only plugin-owned state and declared databases. A `resolveGroupTimezone` provider can expose a persisted resource timezone for a group in the requested unit; the host checks account and unit ownership before using it.

Durable plugins receive database and workflow interfaces through `DurablePluginCommandContext`, `DurablePluginRuntimeContext` and `DurablePluginServiceContext`. The host owns SQLite connections, migrations, workflow persistence, flow execution and transport effects. Plugins schedule their declared jobs through the host-bound `enqueuePluginJob` capability, which fixes the owning plugin ID. Poll readback, transport error classification, message IDs, date parsing and flow input reducers use shared pure helpers. Typed transport errors retain their identity across separately installed SDK copies, including delivery uncertainty and readback completeness.

Integration plugins use host-provided configuration, media storage and job scheduling. OAuth client-credentials helpers operate only on explicitly supplied connection settings. Shared unit clocks and resource timezones are injected through `clockFor`; a plugin's `unitClock.timezoneConfigPaths` declares derived defaults, while event-specific timezone snapshots remain resource data.

Stateful commands receive `StatefulPluginCommandContext`, with plugin-owned storage and a host flow engine. Flow definitions, snapshots, prompt locks and delivery metadata share canonical types with waap. `CommunityCommandPluginContext` and `CommunityServicePluginContext` expose subgroup lookup and creation capabilities; account ownership, authoritative creator identity, lifecycle transactions and transport mutations stay in the host. The host retains the assistant execution context; the SDK only carries its ownership schema and pure helpers.

Archive consumers use `ArchiveHookPluginContext` with `HookPlugin<ArchiveHookPluginContext>`. The host supplies archive exports, recipient locale resolution and diagnostics. The SDK contains document metadata and bounded-delivery contracts; archive queries, authorization, rendering and filesystem access stay in waap. Oversize export errors remain recognizable across independently installed SDK copies.

Service providers use `ServicePlugin` and `ServicePluginContext`; implement only the capabilities they need. Hook providers use `HookPlugin` and `PluginHookContext`, returning declared actions for the host to authorize and execute. Command providers use `CommandPlugin` and its registration context; command routing, guards and response delivery stay in waap. Assistant tools share canonical descriptors and results; their portable context exposes caller identity, unit, locale and cancellation. Diagnostics use the injected logger. Cancellation and service pre-invocation errors remain recognizable across independently installed SDK copies. Portable event, transport, actor and group lifecycle contracts share canonical definitions with waap. Stateful lifecycle context extraction is in progress. Plugins continue to declare their `coreApiRange` and exact package dependencies. Shared metadata cannot grant lifecycle or deployment authority.

Build with the repository's pinned TypeScript compiler: `npm run plugin-sdk:build`. Publication must include the compiled runtime, declarations, license and exact dependency lock.

Core API 0.3.1 adds `onRuntimeReady` for installed plugin recovery after host identity verification and before worker startup. Hooks receive `firstReadyForIdentity` and `startupBeforeWorker`; the host acknowledges readiness only after that plugin succeeds, retries failed recovery, and drains pending hooks on shutdown. Hook contexts expose owner-bound enabled units and job scheduling. Plugins using these capabilities must require `^0.3.1` or a later compatible core.

`ManagedGroupExternalActionContext` supplies host-bound command and runtime contexts for declared operator actions. The authenticated account administration endpoint retains its existing URLs; providers own input schemas and domain behavior. Recovery actions may operate on the plugin's persisted account resources even when a unit is disabled. Identity correlation and transport link probes remain host operations; a plugin supplies the persisted stable identity and participant checkpoint, and cannot manufacture evidence.

Core API 0.3.2 adds `PluginOperatorActionContext` for hook plugins' declared admin actions. Its `operator` capability filters audit history by the calling plugin and owned unit, checks current group coverage and management mode before executing plugin actions, and bounds archive exports to covered account chats. The host fixes the action owner and manifest; provider input cannot substitute them or authorize an unrelated group. This capability exists only on the authenticated administration registration context, not on ordinary message hooks.

Core API 0.3.3 adds signed `configuration` metadata. `changedActionId` must name the plugin's declared account mutation action; the console coalesces repeated changes separately for each runtime and plugin, without interrupting autosave. `permissionDeclarations` derives permission identifiers from validated array entries and never grants them to a principal. Controls may use `ui.defaultSource: "community-announcement-group"` for a contextual default. The host registers loaded controls against the exact manifest object, so assistant configuration summaries use installed metadata and its secret-redaction declarations. Shared checked-template and optional-name helpers keep previews consistent with plugin output.

## Typed message templates and mentions

Core API 0.3.6 and SDK 0.3.16 add the opt-in `conditional-values-v2` dialect.
Existing presence helpers retain their original behavior. Declare `valueType`,
canonical enum `options`, and optional raw `conditionSampleValue` on condition
fields. Display substitutions and `conditionValues` are separate: a translated
label such as “Privado” can have the canonical choice value `private`.

```text
{{#if ballotDelivery == "private"}}Check your private chat.{{else}}Vote here.{{/if}}
{{#if (count >= 2 && open == true)}}Ready.{{/if}}
{{#if (available(notice) || ballotDelivery in ["group"])}}{notice}{{/if}}
```

Comparisons are exact and do not coerce types. Missing values fail comparisons,
including negative comparisons. `false` and `0` are available. A legacy bare
`{{#if token}}` still tests the display string's presence. Expressions support
ALL/ANY groups, finite numeric thresholds, text matching and enumerated choices;
they never execute JavaScript. Use the shared parse, validation, rename and block
editing helpers instead of string replacement.

Declare `templateMentions` only on WhatsApp message bodies and captions. Fixed
people use stable identity IDs; groups use group JIDs. Native all-members mentions
and named group links are distinct. Example persisted source:

```text
{{mention person "identity-id" "Ana"}}
{{mention group "123@g.us" "Community walks"}}
{{mention target "creator" "Creator"}}
{{mention all}}
```

`renderValueTemplate` returns a `TemplateFragment`. Pass nested fragments as
substitution values, then resolve only the final fragment with
`resolvePluginTemplateMentions` or `resolveTemplateMentions`. Paginate with
`paginateResolvedTemplate` and persist each page's text and mention metadata
together before delivery. Do not parse interpolated display text as template
source. Plain-text destinations use `renderValueTemplateText`, which rejects
surviving mentions. `{{default}}` expands a supplied localized default fragment
without freezing a locale into configuration; recursive defaults are rejected.

The shared resolver marks new bodies with `inlineMentions`; preserve this flag with
the recipient metadata in actions, outbox rows and retry records. Transports use it
to keep mention tokens atomic and recipients local to each page. Old queued sends
without the flag retain their original chunk boundaries and recipient behavior.

Controls declare `ui.templateDialect`, `templateConditionVariables` and
`templateMentions`. Metadata-driven custom builders use `builderTemplateDialect`
and `builderTemplateMentions`; older installed plugins continue using their
original editor contract. Mention lookup requires the current account, runtime,
plugin and unit. The host checks group coverage before using cached contacts.

Lifecycle-only `migrateConfiguration` transforms owned configuration layers in a
serializable transaction. The host backs up original unit and identity layers
with the migration key before applying changes; repeating that key is a no-op.
It does not grant runtime hooks or console resources migration authority.

## Shared flow navigation (core API 0.3.7)

Set `navigationControls: true` on new definitions and declare `navigation.skip: 'option'` on optional steps (Core API 0.3.104). `/skip` always skips the step. Where native controls can be shown, the platform also offers a Skip control: a button under a text step's prompt, or a choice in its reply menu, choice menu or form. It never adds text to the plugin's prompt for this; a plugin that wants to mention `/skip` says so in its own wording. Every other reply, including a symbol alone, goes to the step's resolver. The same goes for Keep (`/keep`, `=`) when a saved answer exists. The older `navigation.skip: 'unreserved-symbols'` also skips symbol-only replies such as `.` unless a registered shortcut, label or alias owns the reply. `/keep` and `=` are reserved for keeping and never skip. An unavailable control reports an error and leaves the question open. Legacy `skipOnSymbolInput` definitions retain their old behavior.

For edits, declare `navigation.keep: { value, label }` with the original saved answer; use `null` for an omitted text answer and `[]` for an omitted choice. The host snapshots these descriptors when the session starts and retains them through edits, Back and reload. Ordinary text validators run on kept strings; use `resolveKeptInput` or `resolveKeptInputAsync` for typed answers and cross-field validation. A rejected saved value keeps the step open. Keep/Skip options are exclusive controls with reserved IDs, scoped to the owning flow, runtime and identity; business choice numbers keep their order. Persist a definition recipe and register a resolver for flows that must recover after process restart.

Core API 0.3.8 adds optional runtime `pinMessage`, `unpinMessage`, and `editMessage` capabilities. Edits remain owned by whatsmeow and preserve the existing message ID.

## Conditional contact writes (core API 0.3.11)

Hook and operator contexts expose `contacts.inspect`, `contacts.readSaveReceipts`,
and `contacts.save` from `@waaps/plugin-sdk/contacts`. The plugin must declare
`contact.saveToAddressBook`. The host checks the account and enabled unit;
writes also require current membership in a covered MANAGE group and exclude
the bot itself. `expectedName: null` creates only an unknown contact; an exact
string permits a conditional rename. A changed contact returns
`precondition-failed` without overwriting it. Writes serialize per account,
propagate execution failures, and return `saved` only after address-book
readback confirms the name. Persist intent with `dataStore` and schedule retry
jobs through `enqueuePluginJob`; a planned action is not proof of a saved contact.

Core API 0.3.12 includes the saved structured `firstName` in contact snapshots
when the provider supplies it. Repairs can also pass `expectedFirstName` to
preserve intervening edits to that field. Both values belong to the same saved
contact alias; a profile push name is never substituted for a saved first name.

## Command interaction policy (0.3.37)

A command or flow definition may declare `interactionPolicy`: `immediate`, `brief` or
`guided`, with `conversationAudience` and `resultAudience` chosen independently from
`requester`, `invoking_chat` and `target_group`. A declared policy is host-enforced.
- Personal guided workflows start in PM.
- Brief group clarification has a two-question allowance.
- The host awaits a group notice before any private follow-through and never falls back from a private send into the group.
- Retries, child flows, prompts and queued jobs share one durable conversation.

The field is optional. An undeclared command keeps its interaction profile's behaviour
and manages its own replies and fallbacks; `effectiveInteractionPolicy` reports the policy
that profile implies. Use `PluginCommandMetadata` to require a declaration in a migrated
plugin. See [the full contract](../../docs/plugin-command-interactions.md).

### Plugin translations

Declare source wording in `manifest.defaultMessages`, under your own message namespace. waap supplies installed target catalogs and applies unit overrides when a plugin calls its translator. For an explicit translation of authored content within a command or hook, call `ctx.i18n.translateText({ text, sourceLocale, targetLocale, signal })`. A successful result contains `{ kind: 'translated', text }`. Handle `kind: 'unavailable'` by retaining the original. The host bills the requesting plugin and applies the invocation unit's AI policy. The plugin decides whether to persist a returned translation in its own record.

## Console Extensions

Every operator-editable setting must be editable under **Settings** in the plugin workspace.
Chat and other console placements reuse those editors. Starting with Core API 0.3.101, declare
`purpose` on every `operatorConsole.panels[]` entry used by an extension or legacy tool.
Use `"configuration"` for settings, persistent permissions, destinations and mixed panels.
Use `"task"` for one-off work such as sending a draft or retrying delivery.
New WAAPS releases with extension panels must set a compatible minimum core version.
Use `validateConsolePanelPurposes(operatorConsole, coreApiRange, true)` before packaging.

Place configuration panels by their full control ID in `settings.sections[].controlIds`,
or let WAAP use their section and order. The workspace supplies the selected extension
target. Offer a `profile` target for profile-wide edits that a chat-specific view hides.
Test editing and reading the setting back with distinct profile and unit IDs.
A plugin with no editable settings needs no placeholder controls.


A package can publish a task from one or more places in the console with `operatorConsole.extensions`. Each declaration has a local `id`, a `label`, `targets` and an ordered list of `panelIds`. The console resolves the panels inside that package. Each panel keeps its existing read operation, action permissions and host renderer. Its settings page remains available.

```json
{"id":"events","label":"Events","targets":["community","group"],"panelIds":["eventsPanel"]}
```

The operation receives its configuration profile in the request and a verified target in `context.extension`. The target includes the selected identifier, profile and operational domain. The context also identifies the executing account and runtime. A package can publish ordinary work with `operatorConsole.workQueues`. The declared read operation returns `items` with an id, label, target and targetId for the queue’s extension. Set `extensionId` to the extension’s local ID.

An installation extension declares `targets: ["installation"]` and uses `generic.console-view.v1`. Its endpoints reference operations authorized as `installation-operator`. Export those handlers through `registerInstallationConsoleOperations`. The console admits full operators and loads handlers from verified installed packages. Installation extensions open without an account runtime or Bot Profile.

Existing packages can still declare `operatorConsole.tools`, use `toolId` for references and read `context.tool`. The console keeps the old `/tools/` URLs as aliases.

A package can describe a former chat relationship with `operatorConsole.historicalRelationships`. The host supplies verified dismantle facts that the enabled profile could see. The read operation returns pairs of `chatId` and `formerParentId` in `relationships`. Its declaration provides the display label.


## Structured conversation editors

A `structured-list.v2` row can group its existing fields with `item.fieldGroups`.
Each entry has a stable `id`, a display `title`, ordered `fieldPaths` and an optional
`collapsed` initial state. Groups follow their declaration order. Unlisted fields
keep their ordinary placement and each visible field is drawn once. A validation
link opens its group. Previously published `editorGroups` layouts retain their tabs.

A stage select's `rowRole.flagPath` can name a boolean switch on its steps list.
Each eligible row can then hold the role. The select's existing value identifies
the holder in profiles that predate the boolean. The first role edit preserves
that selection while recording the edited row's own membership.

Set `draftSamples: true` on a layout whose draft-capabilities operation uses sample
answers to look up dependent records. The request includes `sample`, a map from
declared row-variable names to selected option IDs. A null value means the sample
answer is unavailable. The draft response can set a field's `placeholder`,
`hideEmptyPicker` and `choicePreview` with `labels`, `more` and an optional `unit`.
These are display values. The chosen catalog and parent stay stored as their tokens.

## SDK and Core API 0.4.0

Use unit IDs for command targets, membership, clocks, hooks and flow choices. Use profile IDs for inherited configuration and console profile traversal. Manifest declarations for actions, cancellation, subscriptions and databases use `binding`. Language packs use subjects. Rebuild plugins with this SDK before upgrading the host. Older builds cannot run on this API.
