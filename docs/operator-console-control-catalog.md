# Operator Console Control Catalog

The operator console is catalog-driven. Every user-facing control or action must declare ownership, validation, UI metadata, restart behavior, sensitivity, audit behavior, and safety metadata in `src/platform/operatorConsole/controlCatalog`.

## UI Architecture

Operator-console pages are metadata-driven. Backend modules and installed plugin packages declare page descriptors: route, label, refresh interval, runtime-context requirements, actions, renderer ID, and renderer options. The React client resolves renderer IDs through a small registry and should not contain ad-hoc domain conditionals for product pages.

Use these generic renderers before adding custom React:

- `controls`: schema-backed control forms from the control catalog.
- `resource`: a single read-only structured resource view.
- `workbench`: metadata-driven cards made from approved primitives such as tables and resource views.

Custom renderers are first-party exceptions for workflows that need substantial bespoke interaction, such as WhatsApp account linking or group management. Plugin-contributed pages may use only safe generic renderers and cannot inject arbitrary plugin JavaScript or React into the console. Installed plugin pages are merged into the authenticated manifest; no manifest API is public.

## Plugin contributions

Plugins extend the console through declarations in `operatorConsole`. They can declare pages, settings, panels, tools, work queues, chat placements and composer drafts. WAAP validates the declarations, checks applicability and permissions, then renders them with its own components. A plugin supplies labels, fields, data and declared operations through those contracts.

When a plugin adds an extension outside its own workspace, WAAP gives that contribution a transparent surface, a yellow dashed outline, and a tag showing the name from the installed manifest. These contributions include panels embedded in native settings, composer tools and work queues. When several plugins share a panel, the console identifies each contributor. A plugin’s own pages use the standard workspace layout. The host owns the styling and source attribution. Plugin packages have no CSS or component injection interface.

### Configuration in the plugin workspace

Every setting exposed by an extension must also be editable in the owning plugin’s Settings.
Mark its panel with `purpose: "configuration"`, including mixed task and settings panels.
The same builder, target checks and operations handle both entry points. Use `purpose: "task"`
for single actions, queues and inspection. The console keeps unclassified older packages on
the Extensions tab until their next release. See the [SDK guide](../packages/plugin-sdk/README.md#console-extensions).

## Placing console extensions in a chat

Core API 0.3.93 adds optional `operatorConsole.chatPanels`. A package can place controls it already owns inside a chat. For example, a plugin with two existing settings can put them under Permissions.

```json
{
  "id": "delivery",
  "title": "Member delivery",
  "targets": ["group", "community"],
  "placement": "permissions",
  "paths": ["sendNotices", "noticeText"],
  "visibleWhen": [{ "path": "noticeText", "enabledBy": "sendNotices" }]
}
```

The host resolves the serving bot and profile, labels the plugin, shows which chats share settings and uses the normal configuration editor. A hidden dependent setting retains its stored value. To embed an extension, supply its declared `extensionId` and a subset of its `panelIds`. Reserve installation maintenance, cross-chat queues and other specialist work for the plugin workspace.

- Use `member` for one person in a group or community. The host resolves the member identity in that context. The handler must enforce the same target on every mutation.
- Use `availableOperation` for a read that returns `{ "available": true }` only where the extension applies. Recheck the destination on submit.
- Use `messageOperation` to resolve a provider message ID to a table row. Match the exact chat, scope and message. Return a null `rowId` when the match is missing.
- For a composer draft, use `chatComposer[].placement` with `paperclip` for a direct choice or `event` for an option inside Event. Preparing a draft must leave sending to the operator.

The SDK schemas live in `packages/plugin-sdk/src/console-extensions.ts`. Run the offline browser checks against a built client with `CONTEXTUAL=1 INLINE_PANELS=1 WIDTHS=1440,390 node tests/consoleFlows.cjs dist/operator-console-client`. Set `CHROME_BIN` to a local Chromium executable when needed.

### Community directory

Core API 0.4.1 supports `operatorConsole.communityDirectory: { stateOperation: "communityDirectory" }`. Declare an operator read operation with that name. It runs locally in the community root’s selected profile and receives `{ runtimeBindingId, unitId, input: { rootId, chatIds } }`. It should read saved state only. The optional `host.community-directory.v1` provider implements the `communityDirectory` method for authorized member archive rows using the same inner input.

Return `{ sections: [{ id, label, labelPt?, order?, chatIds }] }`. Use a stable ID and order across batches of up to 1,000 current children. The host ignores extra IDs and repeated assignments. Missing, invalid or ambiguous contributions leave ordinary rows available. The host owns chat access, selection, sort order within sections and the separate former groups fold.

Deploy the `20261222160000_community_membership_intervals` migration before the new account runtime. Membership starts at a complete roster observation. No history is inferred from first contact. The archive access provider must opt in to `host.archive-membership.v2` on its existing service to receive dates, former status and request-local subject numbers. Old providers keep their existing evidence shape.

## Runtime Planes

Controls and actions are classified into one of these planes:

- `compose-bootstrap`: `.env.docker.example` / `.env` bootstrap and recovery values needed before DB config is available.
- `container-runtime`: WhatsApp account bot container state and per-account lifecycle controls.
- `db-runtime-binding-config`: `RuntimeBindingConfig` values applied by restarting the `bot` service.
- `db-runtime-setting`: live runtime policy in `RuntimeSetting`.
- `db-bot-setting`: global durable bot settings.
- `db-domain-state`: groups, scopes, permissions, plugins, language, audit, outbox, and archive domain state.
- `plugin-scope-config`: plugin instance config per scope.
- `runtime-bridge-action`: live bot actions forwarded to `/internal/admin/actions/:actionId` at `APP_BASE_URL`.
- `docker-lifecycle-action`: Docker Compose actions such as build, migrate, start, stop, restart, logs, backup, and dependency checks.
- `internal`: explicit non-user-facing classification with a reason.

## Descriptor Rules

Each control descriptor must include:

- `id`, `label`, `description`, `plane`, `domain`, `section`, `order`
- `visibility`: `host`, `bot_admin`, `group_admin`, `developer`, or `internal`
- `configurable`
- `storage`
- schema metadata and UI hint
- default value when known
- restart requirement
- permission or access requirement when applicable
- `dangerous` and confirmation metadata when dangerous
- sensitivity/redaction metadata
- audit action or explicit audit exemption
- related command/action IDs
- internal reason when visibility is `internal`

Each action descriptor must include schema-backed input metadata. Dangerous durable actions must require confirmation.

Plugin-scope controls must also declare `ui.helpText`. The operator console renders this as an inline tooltip beside the label, so plugin configuration metadata must explain the operational effect of each setting instead of relying on terse labels or hidden defaults.

## Control UX

Operator-console controls should auto-save by default, including non-dangerous secret fields. Use explicit save/apply buttons only when the control is dangerous or otherwise requires a deliberate confirmation step. Dangerous controls should still prompt and save as soon as the field loses focus or changes, with the explicit button kept as a fallback. Auto-save should not reload the whole page or move the user's scroll position; update inline status and leave the user where they are.

Multi-value string selectors should render through the shared `StringListInput` / `SchemaValueInput` string-list path. Direct Adwaita `<Select mode="multiple">` or `<Select mode="tags">` usage is reserved for documented exceptions where the control is not a plain editable string list, such as sentinel options, custom non-string selection semantics, grouped hierarchical selection, or very-large virtualized lists. Exception sites must include a nearby `StringListInput exception:` comment so reviews and static checks can distinguish deliberate custom selectors from incidental divergence.

## Config Ownership

`.env.docker.example` is bootstrap/recovery only. It covers DB/Redis reachability, Compose infrastructure mode, selected WhatsApp session and account, HTTP bridge/bind values, secret-provider bootstrap, log level, and operator-console bind/auth bootstrap.

Normal mutable config lives in the database:

- `RuntimeBindingConfig`: whatsmeow runtime/auth, WhatsApp Web feature-provider auth/Puppeteer settings, media/plugin runtime paths, and plugin loading policy.
- `RuntimeSetting`: live account policy such as scope-bound `chatArchive.policy` and transport-wide `transport.groupControlGovernor`.
- `BotSetting`: durable bot-wide settings.
- `PluginInstance.configJson`: plugin scope config.
- Domain tables: groups, scopes, permissions, language, audit, outbox, archive, and plugin store state.

### Transport policy API

The console has no pacing or message format editor. Administrators can use authenticated `GET` and `PATCH` requests to `/api/v1/operator-console/controls/:id`. Read the descriptor and effective value first. Send the new `value` with the previous `expectedValue` and include `confirm: true` for changes that require confirmation. These settings apply across bots, with separate counters and cooldowns for each account.

| Policy | Example control ID |
| --- | --- |
| Group operations | `runtime.transport.groupControlGovernor.lookupBurst` |
| Message pacing | `runtime.transport.privateMessageSafety.privateBurst` |
| Allowed range | `runtime.transport.trafficLimits.groupControlGovernor.lookupBurst.max` |
| Native message formats | `runtime.transport.nativeControls.list` |

For a complete pacing preset, post `{"presetId":"standard"}`, `{"presetId":"cautious"}` or `{"presetId":"extra-cautious"}` to `/api/v1/operator-console/actions/group-control-traffic.apply-preset`. This replaces the timing and message limits together.

### Group-Control Traffic Controls

The `transport.groupControlGovernor` fields are stored as live `RuntimeSetting` values. The running account runtime refreshes its cached policy on demand within five seconds. Plugins and platform domains do not own separate pacing settings because every group/community control method enters the same governor at the transport-router boundary. Provider adapters also apply the live mutation spacing and jitter to consecutive provider-native mutation primitives inside a compound public operation.

| Field | Default | Purpose |
| --- | ---: | --- |
| `mutationSpacingMs` | 2 seconds | Quiet interval after a mutation completes. |
| `readSpacingMs` | 1 second | Quiet interval after a group-control read completes. |
| `spacingJitterMs` | 500 milliseconds | Maximum random delay added to mutation spacing. |
| `baseCooldownMs` | 60 seconds | Initial cooldown after a structured provider 429. |
| `maxCooldownMs` | 15 minutes | Exponential cooldown cap, unless a provider supplies a longer `Retry-After`. |
| `cooldownJitterMs` | 5 seconds | Maximum random delay added to an adaptive cooldown. |
| `strikeResetAfterMs` | 30 minutes | Rate-limit-free interval after which the strike count resets. |
| `maxEligibilityWaitMs` | 10 seconds | Longest head-of-lane spacing/cooldown/pace wait before returning a local 429 marked `not_attempted`; queue backlog is additional. |
| `lookupIntervalMs`, `lookupBurst` | 5 seconds, 10 | Lookups: one per interval in the long run, up to the burst back to back. |
| `changeIntervalMs`, `changeBurst` | 10 seconds, 4 | Group and community changes. |
| `contactSaveIntervalMs`, `contactSaveBurst` | 10 seconds, 5 | Contact saves and other account changes. |
| `createIntervalMs`, `createBurst`, `createSpacingMs` | 1 hour, 3, 1 minute | Group and community creations. |

The hourly and daily budgets `mutationsPerHour`, `mutationsPerDay` and `readsPerHour` were retired on 12-09; a saved row that still holds them is read without them. The message pace (`transport.privateMessageSafety`) is described in [private message safety](private-message-safety.md).

The governor never automatically replays the operation that received a provider 429. A successful group creation whose participant result contains a 429 is returned as created, without replay, while the participant throttle still opens cooldown for later work. Redis persists the account cooldown, strike state and pace buckets; the serialized request queue stays in the single transport-owning account process. Redis operations are bounded to 2 seconds, with failures opening a 60-second degraded circuit before the next persistence probe while in-memory pacing and known cooldown state stay active.

The same page (formerly Traffic status) shows the selected account runtime's queue, current wait, provider cooldown, cooldown-persistence health, and counters, refreshing every five seconds. These controls reduce bot-generated bursts but cannot guarantee zero 429 responses under WhatsApp's undocumented and dynamic provider limits.

## APIs

The operator console exposes:

- `GET /api/v1/operator-console/catalog`
- `GET /api/v1/operator-console/manifest`
- `GET /api/v1/operator-console/session`
- `GET /api/v1/operator-console/controls`
- `GET /api/v1/operator-console/controls/:id`
- `PATCH /api/v1/operator-console/controls/:id`
- `POST /api/v1/operator-console/actions/:id`
- `GET /api/v1/operator-console/catalog/search?q=...`
- `GET|POST /api/v1/plugins/:pluginId/:unitId/operations/:operation` (Core API 0.3.38): any installed plugin's declared console operation, by name. `GET` reaches read operations only; `runtimeBindingId` is required in the query or body.

Control value responses include descriptor metadata, effective value, default value, source, env fallback, DB override, pending/restart metadata, redaction state, validation warnings, and last changed metadata when available.

## Adding Knobs

When adding a new platform knob:

1. Decide the owning plane and storage owner.
2. Add a curated descriptor or explicit internal classification.
3. Add validation metadata, UI hint, restart behavior, sensitivity, audit metadata, and confirmation metadata when needed.
4. If the knob belongs to an official plugin, add it to that plugin's `controls.ts`.
5. Update coverage tests if a new RuntimeSetting key, plugin schema path, or command/action surface is introduced.

Coverage tests fail when app config keys, bootstrap keys, account keys, runtime settings, official plugin config paths, dangerous actions, mutable controls, secret-like keys, numeric unit controls, enum controls, or command parity entries lack required catalog metadata.

Bot container lifecycle controls belong to the `container-runtime` plane (each account's runtime panel in the console) and must be scoped to a WhatsApp account/runtime binding. Bot-admin commands are for bot-admin/domain operations, not host bootstrap. Legacy host-process lifecycle and PID-file-centered process control are not supported.


## Plugin settings workspaces

The platform generates one `pluginSettings` page per configurable installed or bundled plugin at `/bot/plugins/:pluginId/settings`. Sidebar names use plugin display names; Configure links preserve the runtime and scope. The Scopes view links to these pages instead of nesting an editor drawer.

Packages may declare `operatorConsole.settings.sections` as ordered `{ id, title, controlIds }` records and `routeAliases` for existing settings URLs. Packages without this metadata use their existing control sections and order. Builders (see below) are editors inside the workspace. Legacy workbench `settingsSections` normalize into the same renderer during upgrades.

A `localized-text` widget edits the saved source and previews generated translations. Catalog `textDefinitions` may specify `placement: { sectionId, controlId?, slotId?, groupId, groupLabel }`; builder controls declare supported `builderTextSlots`. Every catalog definition in an explicitly organized workspace must have a valid placement. The platform renders compact reply groups at these slots and search opens the target group. Placement and layout are package data; the generic workspace does not branch on plugin IDs.

Autosaves share the control mutation queue, retain focused drafts, and compare expected saved values. Field edits retain literal message-key segments and stable array identity guards. Reordering or concurrent edits must fail visibly instead of applying text to a different item.

## Plugin console vocabulary

Plugins never ship code into the console. A plugin describes its settings and
panels in `operatorConsole`, in both its runtime manifest and `wa-plugin.json`.
The host draws them with its own components. The host names no community
plugin: `scripts/neutral-host-boundary.baseline.json` is empty, and
`npm run boundary:check` keeps it that way.

**`settings.sections`** (`{ id, title, controlIds }`, in order) say which
settings belong together. A link may select one with `section=<id or title>`.

The host decides where they go, and a package cannot opt out
(`pluginSettingsPages` in `src/platform/operatorConsole/pluginSettingsLayout.ts`).
Every plugin's settings follow this order:

1. **General**: sections called General, Overview, Defaults, Basics or after the
   plugin. The plugin's own `enabled` switch is always first; `dryRun` and
   `exemptGroupChatIds` are always last here.
2. **Feature pages**, in the package's order. A title does not repeat the
   plugin's name: "Weather units" in Weather is shown as "Units".
3. **Messages**.
4. **Integrations**: every plugin this one works with, on one page.
5. **Advanced**: sections about providers, caches, limits, retention or
   diagnostics, or called Advanced.

A plugin with at most ten plain settings gets one General page with headings
instead of a page per feature. A message catalog with its own Messages page is
edited only there; its `placement` applies when it has none. Section IDs never change, so message placements
and saved links keep working.

**`controls`** are one per configuration path. Each declares:

- its schema and `ui.helpText` (required);
- either a `ui.widget` or a `ui.builderId` with `ui.builderEndpoints`;
- optionally `machineRead: true` (Core API 0.3.48), so the read-only
  monitoring login may show the control's scalar value;
- optionally `configurable: false` (Core API 0.3.54), for a value the plugin
  writes itself: the console shows it and refuses changes.

**`panels`** (Core API 0.3.40) are views that aren't configuration. Each panel
is `{ id, label, description, section?, order, builderId, stateOperation,
builderEndpoints, helpText?, relatedCommandIds }`. The panel shows when its
`stateOperation`, a read operation, is registered.

**`consoleOperations`** are the plugin's bounded read and write operations,
registered with `registerConsoleOperations`.

- Every declared operation is reachable on the shared route
  `/api/v1/plugins/<pluginId>/<unitId>/operations/<name>`.
- Builder endpoints may only point at the plugin's own operations there, with
  IDs as query placeholders, for example
  `.../operations/terminateEvent?eventId=:eventId`.
- List the operations in `wa-plugin.json` in the order the code registers
  them. WAAP compares the two in order and refuses a mismatch.
- Operations that list authored texts must read the stored configuration
  (`configuration.read(unitId).configJson`). `configuration.resolve()` is the
  runtime view, where localized texts are already flattened to strings.

### Text limits and other plugins' variables (Core API 0.3.73)

- **WhatsApp surfaces.** A text control names where its text goes in WhatsApp with `ui.textSurface` (`message`, `caption`,
  `group-name`, `group-description`, `community-name`, `community-description`, `channel-name`, `channel-description`,
  `poll-question`, `poll-option`, `contact-name`; limits in `@waaps/plugin-sdk/text-surfaces`, counted in code points). A
  builder's text capabilities carry the same as `surface`. Every text builder counts the rendered preview against the
  limit ("57 / 100 characters · WhatsApp group name"). It refuses a template whose own words (every field empty) cannot
  fit, and warns when the sample values run past it. A plain text field with a surface shows the same counter. The
  plugin fits what it sends with `fitWhatsAppText`. `ui.textSurface` is about the rendered text; `schema.max` and a
  capabilities `maxLength` stay limits on the stored template.
- **Other plugins' variables.** A provider declares `services[].textVariableSets` in its manifest: an id under its plugin
  id, a label, a context (`place-day`: a place and a day in the place's time zone), the read method that fills it, and
  the variables. A consumer offers a set in a text's `ui.templateIntegrationSets` (conditional-values-v2 only), or in a
  capabilities text's `integrationSets`. `GET /api/v1/operator-console/controls?pluginId=` returns `textVariableSets` for
  the peers the plugin declares (dependencies and integrations, version in range), each with `available` (the peer is
  enabled in the scope). The builder lists a set's variables as "From <plugin>: <set>", optional, with a note when the
  peer is off. At render time the consumer calls `readIntegrationTextValues` (`@waaps/plugin-sdk/integration-text`) with
  the tokens the text uses. A provider that is off, absent or failing leaves them unavailable, and the text's
  `{{#if available(token)}}` decides what shows.

### Date formats in value templates

A plugin can opt a dynamic text variable into the shared format picker by returning
`dateFormat` on that variable in its text capabilities. For example, a date can offer

```json
{
  "token": "arrival",
  "label": "Arrival",
  "sampleValue": "6 December 2026",
  "dateFormat": {
    "kind": "date",
    "selected": "long",
    "parts": {"DD": "06", "MM": "12", "YY": "26"},
    "presets": [
      {"pattern": "long", "label": "Long", "example": "6 December 2026"},
      {"pattern": "DD-MM-YY", "label": "Compact", "example": "06-12-26"}
    ]
  }
}
```

The base token follows the profile default. Each explicit format is a separate
display variable with the suffix `__fmt_` and the pattern, with each non-letter
encoded as an underscore and two lowercase hex digits. For example,
`{arrival__fmt_DD_2dMM_2dYY}` renders the compact date. Conditions use the base
token. Custom patterns use up to 32 characters of the supplied symbols, spaces,
dots, commas, colons, slashes or hyphens. Longer symbols match first.

The plugin must validate the pattern and resolve the display value from the actual
event in its local time zone. Leave the display value absent when the source is
missing. Only advertise the picker for supported variables. Reserve formatted
names so that they cannot collide with user-defined fields.

### Builders the host provides

| Builder | Used for |
| --- | --- |
| `generic.console-view.v1` | Panels and controls whose `state` endpoint returns a `console-view.v1` document (Core API 0.3.41). It can hold headings, text, alerts, stats, tables with row actions, forms (including workflow and date fields, and `visibleWhen`) and actions. A button may carry `fields` (Core API 0.3.55): it then opens a dialog with them. Limits: 50 blocks, 500 rows, 12 columns, 40 fields, 12 actions, 4,000 characters of text. Actions name endpoint keys, so they can only reach the plugin's own operations. |
| `generic.configured-messages.v1` | A plugin's authored message texts (Core API 0.3.51). Its `capabilities` endpoint gives the community language and, for each text path, the variables, mentions, template dialect, activation and length the editor offers, and (Core API 0.3.73) the text's WhatsApp `surface` and the other plugins' `integrationSets` it offers. |
| `generic.structured-list.v1` | A configuration value that is a list of objects (Core API 0.3.52), laid out by the plugin's `layout` endpoint (`structured-list.v1`: sections, fields, nested lists, `optionsFrom`, `visibleWhen`, permission fields; `collapsed` sections and `advanced` fields since Core API 0.3.55; `structured-list.v2` timelines, previews and conditions since Core API 0.3.75, [below](#structured-lists-the-v2-vocabulary-core-api-0375)). The whole value is saved through the ordinary configuration save, which validates it against the plugin's schema. Edits save on their own once typing pauses; only new entries wait for Save, because their IDs are fixed once saved. What still waits stays in view at the bottom of the screen, and a draft that has not saved survives leaving the page. |
| `generic.picture.v1` | The picture of a group the plugin makes (12-08). The value is `''` (the plugin's default), a catalog icon name, or `photo:<16 hex>`. Its `icons` endpoint (GET, `path`) answers `{ icons: { name: svg-for-24x24 }, suggested, defaultValue, defaultLabel? }`: the whole catalog, searched in a picker with the suggestions first and previewed as images (black on #E4E4E4, as the plugin draws them). `upload` (POST `{ path, image }`, a base64 JPEG/PNG under 60,000 characters: the console crops the photo to its centred square and shrinks it to fit the 64 KiB body limit) keeps the photo in the plugin and answers `{ value }`; the console then saves the setting. `photo` (GET, `value`) answers `{ dataUrl }` for the preview. Picking, uploading or going back to the default saves at once. |
| `generic.message-catalog.v1` | The source and translation editor for a plugin's message catalog. |
| `generic.operation-permissions.v1` | Who may run each of the plugin's operations, and who holds the permissions its list items carry. It is the only place they are edited: `allowScopeMembersConfigPath` switches and `permission` fields of structured lists appear here, not on other pages. Bundled plugins get it too. |
| `generic.endpoint-action-panel.v1` | One button per builder endpoint; runs it and reports the result. |
| `generic.endpoint-status-card.v1` | A status card showing the result of the `state` endpoint. |
| `official.nl-assistant.access.v1`, `.accounts.v1`, `.personality.v1` | The installed AI Assistant's own editors. |
| `official.sticker-thief.gallery.v1` | Sticker Thief's sticker gallery. |

The SDK modules `console-view`, `structured-list`, `configured-text` and
`console-operations` define these contracts and their limits.

### Structured lists: the v2 vocabulary (Core API 0.3.75)

`generic.structured-list.v1` also draws `structured-list.v2` layouts. A plugin
returns v2 only when its `coreApiRange` requires Core API 0.3.75; a v1 layout
draws exactly as before, and v2 words in a v1 layout are refused.

- **`view`**: `{ kind: 'form', sections }` (v1's stacked sections) or
  `{ kind: 'timeline', stages }`, the item as an ordered story. Each stage has
  `id`, `title`, `help`, an `icon` from the console's set (`people`, `question`,
  `place`, `time`, `poll`, `group`, `invite`, `card`, `edit`, `calendar`,
  `weather`, `settings`), the `fields` it edits, `preview` blocks and an
  optional `panel`. `enabledPath` is the stage's on/off switch: an off stage is
  drawn dimmed and keeps its values. `steps: { list, preview, insertable }` draws
  one of the stage's list fields as one step per row, edited beside the timeline,
  with "Add here" between steps when `insertable`.
- **Settings and several timelines** (Core API 0.3.76): a timeline view may
  separate plain configuration from sequences. `settings` are form sections
  drawn above the timelines and edited in place; `timelines: [{ id, title,
  help, stages }]` (up to 4) replace `stages` when the item has more than one
  sequence, for example the private conversation, then what happens to an event
  over time. A stage's `when` says what starts it ("When the poll closes,
  {poll.closeOffsetHoursBeforeStart} h before the start"), drawn on the line
  before it; `visibleWhen: { path, values }` draws it only while the item holds
  one of the values. A stage with no fields, steps or panel is the plugin's own
  fixed step (a summary the bot shows, a lookup it does): drawn for orientation,
  marked "Built in", never edited. Do not put configuration that is not a step
  of a sequence on a timeline: it belongs in `settings`. Up to 40 stages in all,
  20 in one timeline. A `rowRole` may carry `condition`, the plugin's own rule
  for when the row holding the role is used (a start time question only for a
  day trip): drawn on that row as a built-in "Only when …" and read by the
  sample event like the row's own condition.
- Built-in steps and operators' variables (Core API 0.3.80). A field with
  `shared: true` is the same for every item: its path is from the plugin's
  configuration root, under the path of another configurable control of the
  plugin, which saves it with the list (a question asked before an item is
  chosen, such as "What type of event?"). It is drawn with "Shared by all
  <noun>s", only in a section or stage, as text, textarea, template, switch,
  select or number. Kind `variable` picks one of the variables its texts may use
  at its path (`variableTypes` narrows them); kind `option-values` holds one text
  for each answer of the variable a sibling `variablePath` names, stored as
  `[{ option, template }]`, each text with the capabilities of its own path. A
  stage's `provides` names the variables it gives later texts (a built-in step's
  answer), drawn as chips by label, fixed stages too. The top-level item's
  `variables: { list, name, template?, description? }` names the list whose rows
  define variables (its item `provides: { variable: name }`); texts offer them
  like any variable. Since 12-10 the console has no "New variable" in texts: a
  text never makes a variable (USER: "remove variable creation and edition"). A
  row's own variable (`provides.variable`, e.g. a question's key) is shown at the
  top of its editor as "Answer variable" and on its card as "Gives {key}".
- Built-in steps among the rows (Core API 0.3.82). A stage's `steps` may carry
  `builtIns: { orderPath, entries }`: each entry `{ id, stage, fixed?,
  passesFixed?, condition? }` names another stage of the same timeline (one
  without steps of its own), drawn inside the sequence, not in its own place, as
  a stage card marked "Built in" that is selected and edited like any stage. The
  item's string list at `orderPath` says where each built-in sits: built-in ids,
  and `'*'` for each row in the rows' own order ("the next row"), so rows keep
  their ids and order and renames never touch it. Move up and Move down cross
  the next entry: two rows swap in their list; a row and a built-in swap in the
  order list. A `fixed` entry has no Move buttons and rows never cross it (a
  summary after every question); a `passesFixed` entry may cross it (a question
  asked before or after the summary). "Add … here" appears only where a row may
  go, and "Add …" right after the last row. Removing a row (safe delete too)
  removes its `'*'`. `condition` is the plugin's rule for when the step is asked,
  drawn as a built-in "Only when …" and read by the sample event; a skipped
  entry takes back what its stage `provides` from the steps after it. The
  console draws the list made whole (`structuredSequence`) and writes it whole on
  every change; an issue at `orderPath` is placed on the steps stage. A core
  before 0.3.82 ignores `builtIns`.
- Row identity is the console's (12-09). A row's ID (`idPath`) is the plugin's
  data and may change while someone types (a new row's ID follows its label,
  `idFrom`), so the console never builds a React key from it: rows, cards and
  timeline steps keep their own keys, and IDs only tell which row is which when
  rows are added, removed or moved. A plugin cannot make a field lose focus by
  how it names or derives its IDs. The schema settings form does the same for
  key/value objects (a key being typed is never the row's key, and a row whose
  key is cleared for a moment stays). Both use `useRowKeys`
  (`client/src/components/rowKeys.ts`); a test fails on any key built from row
  data in either editor.
- **Previews** are WhatsApp surfaces rendered from the item's texts with the
  editor's sample event, counted against each surface's limit: `message`,
  `reply` (the member's sample answer), `poll`, `group`, `card`,
  `calendar-entry` and `note` (a line with `{path}` values). In `steps`, paths
  are relative to the row. A value the plugin gives no example for (no
  `sampleValue`, or its label) is drawn as a stand-in placeholder, and counted
  without the marks; give a realistic `sampleValue` where one exists.
- **Fields**: kind `condition` (a condition in the `{{#if …}}` language; `''`
  means always), `keepWhenHidden` (kept while `visibleWhen` hides it),
  `optionsFrom.where` (only rows whose `path` holds one of `values`), and
  `rowRole: { label }` on a select of a list's rows, also drawn as a
  one-of-a-kind switch on each eligible row.
- **Items**: `provides: { variable }` (the row defines a template variable, as a
  question's key) or `{ option }` (the row is a value of its parent row's
  variable, as a choice's id), which drive branch markers and safe delete;
  `idFrom` (a new row's id is made from that path and follows it until saved);
  `summary` badges; and `display: 'inline'` for small rows.
- A timeline row can group its fields with `item.editorGroups`, an ordered
  array of `{ label, fields }` sections. Each path names a field on the row.
  Field visibility applies within the section. Unassigned fields remain
  accessible in More settings.
- A layout with `draftSamples: true` receives the optional `sample` map alongside
  `item` and `index`. Each entry is a declared row variable and its sampled option
  ID, or null when unavailable. The field response can include a `placeholder`,
  `hideEmptyPicker` and a `choicePreview` with `labels`, `more` and an optional
  human-readable `scope`. The console keeps the selected token when rendering
  these display labels.

- **Endpoints**: `draftCapabilities` answers POST `{ item, index }` in the
  `capabilities` shape for the unsaved item, so pickers, previews and the
  editor's own check follow the draft. Capability variables may carry `group`.

The editor checks every visible text and condition before it saves and holds
the save while one needs attention, saying where with Go to. A refused save
answers `issues: [{ path, message }]` (paths from the configuration root); an
issue about one language of a saved text ends with `'$text', locale`
(`localizedTextIssuePath`), and the save then stores the source wording in that
language until it is translated again. Removing a row that `provides` something
lists its uses in every text, language, condition and select, and offers to
rewrite the source wording so it reads the same for every answer still
possible.

When a plugin moves an editor from a host builder to a generic one:

1. Release the core with the new Core API version, still keeping the old builder.
2. Release the plugin with `coreApiRange` at that version.
3. Remove the old builder only in a later core, once no installed version
   declares it.
