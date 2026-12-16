# AGENTS.md

Read [the domain model](docs/domain-model.md) and [migration register](docs/domain-audit.md) before changing ownership, routing, plugin capabilities or AI learning.
## Project Overview

This is a TypeScript/Node.js WhatsApp bot hosting platform. whatsmeow owns the live runtime event loop and stable WhatsApp operations; `whatsapp-web.js` exists only inside transport feature-gap/private-probe boundaries under `src/platform/transport`. Platform services, including the operator console (`src/platform/operatorConsole`) and the plugin runtime (`src/platform/pluginRuntime`), live under `src/platform`; the admin/control bot command surface lives under `src/adminBot`; the account runtime process lives under `src/runtime/accountRuntime`. The only bundled plugin is AI Assistant (`src/plugins/official/nl-assistant`); every other plugin lives in its own repository and is published in waaps. Plugins reach the host only through `packages/plugin-sdk`. `docs/README.md` maps the documentation.

## Build And Test Commands

- `npm install`
- `npm run prisma:generate`
- `npm run prisma:migrate:dev`
- `npm run typecheck`
- `npm test`
- `npm run lint`
- `npm run boundary:check`
- `npm run dev`
- `npm run dev:console`
- `npm run dev:worker`
- `npm run worker`
- `npm run verify:image:console`
- `npm run verify:image:bot`

## Development Runtime

- For in-turn development and iterative validation, prefer the dev Compose path instead of repeatedly rebuilding/recreating image-backed containers. Reserve image rebuild/recreate verification for the turn's final handoff, unless dependency, Dockerfile, package-lock, OS package, generated-runtime-file, or image-only behavior changes make an earlier rebuild necessary.
- During implementation, run long-lived app services through the dev Compose path: `npm run dev` for bot plus operator console, `npm run dev:console` for operator-console-only work, and `npm run dev:worker` for standalone worker work.
- The dev Compose path is the only place source bind mounts and watch commands belong. Keep source bind mounts, watch commands, and dev-only frontend ports in `docker-compose.dev.yml`; do not add them to `docker-compose.yml`.
- Use the dev operator-console frontend at `http://localhost:5173`. It is served by Vite and proxies API calls to the operator-console backend on `3100`.
- Do not use host Node processes as the runtime path for the bot, operator-console backend, or worker. Host commands are acceptable for one-off validation such as typecheck, lint, and tests.
- Dependency, Dockerfile, package-lock, OS package, or generated-runtime-file changes require rebuilding the image before relying on the dev path, because dev services still use image-owned dependencies and tools.

## Repository Container Changes

- Release operator-console UI, account administration, and plugin page presentation with the signed console-only workflow in `docs/operator-console-release.md` when the running core is compatible. Rebuild and recreate the console container. Verify the running bot container IDs and start times across activation.

- Any code or configuration change that affects a container built from this repository must include a rebuild/recreate verification step before handoff for each affected repository-owned service. Use that service's normal Compose project and environment invocation, such as `docker compose up -d --build operator-console` for the primary operator console or the profile-specific Compose command for managed bot containers.
- A passing dev bind-mounted run is not sufficient final verification. Dev mode proves the edit loop; the rebuilt image proves deployability.
- If a change adds runtime-required files, directories, generated assets, config files, migrations, language packs, plugin catalog assets, or other files needed inside `/app`, update `Dockerfile` and `.dockerignore` as needed and verify the image path contains them.
- Repository container rebuilds must preserve user data. Do not use `docker compose down -v`, remove named volumes, change the Compose project name, or otherwise reset PostgreSQL, Redis, WhatsApp auth, media storage, plugin installation, log, tmp, backup, or Tailscale volumes unless the user explicitly requests a data reset.
- After rebuilding, verify each affected container through its relevant page, API, healthcheck, or logs before reporting completion.

## Operator Console Changes

- Treat changes under `src/platform/operatorConsole`, `public/operator-console`, operator-console action/control catalogs, and plugin controls surfaced in the console as operator-console-affecting changes.
- After rebuilding, verify the relevant operator-console page or API reflects the change before reporting completion.
- The host stays neutral: host code names no community plugin (no plugin IDs, plugin-specific builders or pages). Plugins describe their console UI with `settings.sections`, controls, panels and console operations, drawn by the generic builders (`generic.console-view.v1`, `generic.configured-messages.v1`, `generic.structured-list.v1` with its `structured-list.v2` timeline vocabulary, ...). When a plugin needs more than these can draw, extend the generic vocabulary rather than adding plugin-specific UI. `npm run boundary:check` enforces this against `scripts/neutral-host-boundary.baseline.json`, which must stay empty. See `docs/operator-console-control-catalog.md`.
- Core code that uses an upstream (WhatsApp Web internals, Chromium, WhatsApp libraries, AI or search provider APIs) belongs to a component declared in `ops/upstream-components.json`. `npm run boundary:check` enforces this too; see `docs/upstream-components.md`. Plugins are never registered there.
- Raw JSON editing must never be an operator-console UI path. Replace raw JSON editors with proper UI paths such as forms, selectors, lists, builders, toggles, and validated schema-driven controls.
- Operator-console navigation, routes, refresh intervals, page labels, overview metrics, action availability, and custom builder selection must be declared through backend/plugin/operator metadata. React client additions should implement reusable renderers or shared builder components; do not add ad-hoc product/domain conditionals in page components.
- Operator-console pages are selected through the client renderer registry. Prefer safe generic renderers (`controls`, `resource`, `workbench`) for new pages; reserve custom React renderers for first-party workflows that cannot be expressed with shared primitives. Plugin-contributed pages may use only safe generic renderers and must not inject arbitrary plugin JavaScript or React into the console.
- Operator-console top-level pages must contain the primary operator workflow. Use drawers only for transient inspect/detail, short create or attach forms, confirmations, secondary context, and small focused tasks. Long-lived, multi-tab, or frequently revisited workflows must use shared page-level workbench layouts instead of being hidden inside drawers.
- Avoid table-first array displays in the operator console. Prefer responsive list, card-list, description-list, tree, timeline, collapse, tabs, or workbench layouts for arrays. Use tables only for narrow, predictable datasets where columns fit without routine horizontal scrolling.
- UI pieces that identify users, groups, communities, scopes, profiles, sessions, accounts, plugins, or similar entities must show a human-readable name or label as the primary text when available. IDs may be shown as secondary copyable/reference text, but must not be the default-only label unless no readable name exists.
- Add search or filtering wherever an operator is likely to scan more than a small screen of items, select from many options, or locate users/groups/profiles by name or ID. Searches should cover both readable labels and stable IDs.
- Keep the controls needed to navigate or filter a long workspace reachable while its content scrolls. Use a short preview with an item count and a way to collapse long secondary lists. Page large collections, and search across the collection so unopened pages are discoverable.
- Use standardized semantic icons in operator-console actions: `Settings`/cog for settings/manage, `Eye` for view/inspect, `Pencil` for edit, `Trash2` for delete/remove, `Plus` for create/add, `RefreshCw` for refresh/sync, `Play` for run/start, `Square` for stop, `RotateCw` for restart, `Search` for search, `Copy` for copy, `ExternalLink` for open, `Download` for export/download, and `ShieldAlert` for dangerous or elevated actions. Icon-only buttons must include accessible labels.
- Do not add semantically duplicated controls, buttons, pages, or forms when the same operator workflow already exists elsewhere. Reuse the existing action, control metadata, shared renderer, or component; duplicate entry points are acceptable only when they invoke the same underlying shared UI/action and are justified by workflow context.
- Operator-console frontend additions must use the `@m3/ui` kit (`vendor/m3-ui`, Material 3 shapes on the existing palette, no motion) and existing shared console primitives whenever practical. The kit is copied from the platform's `packages/ui` by its sync script: change it there, never in `vendor/m3-ui`. Add custom React only when the kit/shared renderers cannot express the workflow, and keep custom code reusable rather than page-specific. Tests and scripts select kit parts by their `data-ui` attributes, never by generated classes.
- Operator-console multi-value string selectors must use the shared `StringListInput` / `SchemaValueInput` string-list path by default. Do not add a direct kit `<Select mode="multiple">` or `<Select mode="tags">` for `string[]` values unless the implementation has a documented UX reason that `StringListInput` cannot satisfy, such as grouped hierarchical selection, non-string option payloads, custom option rendering, virtualized very-large lists, or selection semantics that are not editable string lists. Any direct multi-select exception must include a nearby `StringListInput exception:` code comment naming the reason and should still use the kit, search/filtering, readable labels, and stable IDs.

## Chat Archive Changes

- Any change that affects chat archive data capture, replay, retention, media storage, export rendering, author identity display, archive Prisma models/migrations, or archive-facing operator-console behavior must replay chat archiving after the operator console rebuild and before handoff. Use the current replay command/API, not removed legacy console replay paths, and preserve all existing Docker volumes.

## Maintainers' production deployment

Rules for the maintainers' own production deployment (browser credentials,
release hosts) live in `ops/AGENTS.production.md` in the maintainers' private
repository. They do not apply to other installs.

## Style Rules

- Keep WhatsApp runtime adapter code inside `src/platform/transport`.
- Treat whatsmeow as the owner for runtime events, readiness, stable sends, group metadata/admin operations, media, deletes, quote-chain reads, and archive history reads.
- Use `whatsapp-web.js` only for explicit Web-only feature gaps and private probes; do not import it from plugins or core business modules.
- Validate runtime inputs with Zod where practical.
- Keep command handlers small and delegate domain behavior to services.
- Audit sensitive or administrative actions.
- Rate-limit outbound messages and dangerous actions.
- Use the transport interface for all chat sends, polls, media downloads, documents, and group operations.
- Keep tests free of live WhatsApp dependencies.
- Operator console controls should auto-save by default without moving scroll position, including non-dangerous secrets; use explicit save/apply buttons only for dangerous or confirmation-required entries. Dangerous controls should prompt and save on blur/change immediately, with the button kept only as a fallback.
- Operator-console auto-save must preserve the actively edited local draft. Do not trigger page/control reloads, remount the editor, replace focused field values, reset selection/cursor state, or otherwise refresh from server data after routine auto-saves. Refresh/reload only after explicit operator actions such as manual refresh, apply/run buttons, destructive confirmations, creation/deletion workflows, or navigation away and back.
- Plugin-facing user text must be localizable. Command replies, hook-generated messages, flow prompts, poll choices, assistant tool summaries, approval prompts, and other bot-visible plugin strings must live in the plugin message catalog and be emitted through `ctx.t`, `input.t`, or `context.i18n` translators. Do not add hard-coded English in `text`, `question`, `label`, `prompt`, `completionReply`, or direct `sendText` calls except for user-configured content and technical identifiers.
- Any plugin message catalog change must update checked-in language packs, including `language-packs/pt-PT`, and pass `npm run language-pack:completeness`. Official plugins must pass the waaps language-catalog validator before they are exported from `src/plugins/official/index.ts`.
- Any change to checked-in language packs, plugin default messages, or language-pack loading must account for persisted `LanguagePackInstallation.catalogsJson` rows. Source-backed installed packs must refresh from their source directory on runtime startup or reload, and handoff must verify the live DB/runtime catalog contains newly added keys when containers are rebuilt against existing volumes.

## Adding A Plugin

1. Optional plugins belong in their own repository and are registered in waaps. Only AI Assistant is bundled under `src/plugins/official`. Use `packages/plugin-sdk` for host capabilities and declare compatibility in `wa-plugin.json`.
2. Export a `BotPlugin` with a manifest containing `pluginId`, kind, version, commands, permissions, capabilities, dangerous actions, jobs, and config schema.
3. Put all plugin-facing default text in `messages.ts` / `manifest.defaultMessages`, keep keys under the plugin `messageNamespace`, and add corresponding language-pack entries.
4. Add command handlers through the command router instead of coupling to the adapter.
5. Add policy checks before state changes or transport operations.
6. Add tests for parser, authorization, flow, manifest behavior, and localization coverage where the plugin emits user-facing text.
7. Update the plugin repository's `README.md` when commands or setup change. Describe console UI with the generic builders (see `docs/operator-console-control-catalog.md#plugin-console-vocabulary`), never with plugin-specific host code.
8. Publish an immutable archive package with its SHA-256 checksum through waaps. Do not add optional implementations to `src/plugins/official/index.ts` or runtime entrypoints. Prepare pinned external integration sources with `npm run test:fixtures`; these live under ignored `.cache/official-plugin-tests` and must never enter the production image.

## Adding A Prisma Migration

1. Edit `prisma/schema.prisma`.
2. Run `npm run prisma:migrate:dev`.
3. Commit the generated migration directory with the schema change.
4. Run `npm run prisma:generate`, `npm run typecheck`, and `npm test`.

## Git Requirement

Commit changes with meaningful messages after each milestone. Check `git status` after every commit.

## Brand wording

Portuguese translations address an individual recipient as “tu”, with matching
second-person verbs, “te” and “teu/tua”; do not address them as “você”. Use
European Portuguese for `pt-PT`. Third-person references to other people or
things retain their grammatical meaning.

User-facing Portuguese uses “Topo & Maré” without an article: “de Topo & Maré”,
“em Topo & Maré”, and “para Topo & Maré”. Use “Hub” as the Hub header subtitle.
Presentation names do not change stable application identifiers.
