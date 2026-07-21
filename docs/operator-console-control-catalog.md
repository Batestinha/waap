# Operator Console Control Catalog

The operator console is catalog-driven. Every user-facing control or action must declare ownership, validation, UI metadata, restart behavior, sensitivity, audit behavior, and safety metadata in `src/platform/operatorConsole/controlCatalog`.

## UI Architecture

Operator-console pages are metadata-driven. Backend modules and installed plugin packages declare page descriptors: route, label, refresh interval, runtime-context requirements, actions, renderer ID, and renderer options. The React client resolves renderer IDs through a small registry and should not contain ad-hoc domain conditionals for product pages.

Use these generic renderers before adding custom React:

- `controls`: schema-backed control forms from the control catalog.
- `resource`: a single read-only structured resource view.
- `workbench`: metadata-driven cards made from approved primitives such as tables and resource views.

Custom renderers are first-party exceptions for workflows that need substantial bespoke interaction, such as WhatsApp account linking or group management. Plugin-contributed pages may use only safe generic renderers and cannot inject arbitrary plugin JavaScript or React into the console. Installed plugin pages are merged into the authenticated private manifest; the public bootstrap manifest stays static.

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

Multi-value string selectors should render through the shared `StringListInput` / `SchemaValueInput` string-list path. Direct Ant Design `<Select mode="multiple">` or `<Select mode="tags">` usage is reserved for documented exceptions where the control is not a plain editable string list, such as sentinel options, custom non-string selection semantics, grouped hierarchical selection, or very-large virtualized lists. Exception sites must include a nearby `StringListInput exception:` comment so reviews and static checks can distinguish deliberate custom selectors from incidental divergence.

## Config Ownership

`.env.docker.example` is bootstrap/recovery only. It covers DB/Redis reachability, Compose infrastructure mode, selected WhatsApp session and account, HTTP bridge/bind values, secret-provider bootstrap, log level, and operator-console bind/auth bootstrap.

Normal mutable config lives in the database:

- `RuntimeBindingConfig`: whatsmeow runtime/auth, WhatsApp Web feature-provider auth/Puppeteer settings, media/plugin runtime paths, and plugin loading policy.
- `RuntimeSetting`: live runtime policy such as scope-bound `chatArchive.policy`.
- `BotSetting`: durable bot-wide settings.
- `PluginInstance.configJson`: plugin scope config.
- Domain tables: groups, scopes, permissions, language, audit, outbox, archive, and plugin store state.

## APIs

The operator console exposes:

- `GET /api/v1/operator-console/catalog`
- `GET /api/v1/operator-console/manifest`
- `GET /api/v1/operator-console/private-manifest`
- `GET /api/v1/operator-console/controls`
- `GET /api/v1/operator-console/controls/:id`
- `PATCH /api/v1/operator-console/controls/:id`
- `POST /api/v1/operator-console/actions/:id`
- `GET /api/v1/operator-console/catalog/search?q=...`

Control value responses include descriptor metadata, effective value, default value, source, env fallback, DB override, pending/restart metadata, redaction state, validation warnings, and last changed metadata when available.

## Adding Knobs

When adding a new platform knob:

1. Decide the owning plane and storage owner.
2. Add a curated descriptor or explicit internal classification.
3. Add validation metadata, UI hint, restart behavior, sensitivity, audit metadata, and confirmation metadata when needed.
4. If the knob belongs to an official plugin, add it to that plugin's `controls.ts`.
5. Update coverage tests if a new RuntimeSetting key, plugin schema path, or command/action surface is introduced.

Coverage tests fail when app config keys, bootstrap keys, account keys, runtime settings, official plugin config paths, dangerous actions, mutable controls, secret-like keys, numeric unit controls, enum controls, or command parity entries lack required catalog metadata.

Bot container lifecycle controls belong to Container Runtime and must be scoped to a WhatsApp account/runtime binding. Bot-admin commands are for bot-admin/domain operations, not host bootstrap. Legacy host-process lifecycle and PID-file-centered process control are not supported.
