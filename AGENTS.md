# AGENTS.md

## Project Overview

This is a TypeScript/Node.js WhatsApp bot hosting platform. It uses `whatsapp-web.js` only through the transport adapter under `src/platform/transport`. Platform services live under `src/platform`; the admin/control bot command surface lives under `src/adminBot`; runtime-specific bot-instance process code lives under `src/runtime/botInstance`; optional managed-group behavior lives under `src/plugins`.

## Build And Test Commands

- `npm install`
- `npm run prisma:generate`
- `npm run prisma:migrate:dev`
- `npm run typecheck`
- `npm test`
- `npm run lint`
- `npm run dev`
- `npm run worker`

## Operator Console Changes

- Any code change that affects the operator console must include a rebuild/recreate verification step before handoff: `docker compose up -d --build operator-console`.
- Operator console rebuilds must preserve user data. Do not use `docker compose down -v`, remove named volumes, change the Compose project name, or otherwise reset PostgreSQL, Redis, WhatsApp auth, media storage, plugin installation, log, tmp, backup, or Tailscale volumes unless the user explicitly requests a data reset.
- Treat changes under `src/platform/operatorConsole`, `public/operator-console`, operator-console action/control catalogs, and plugin controls surfaced in the console as operator-console-affecting changes.
- After rebuilding, verify the relevant operator-console page or API reflects the change before reporting completion.
- Raw JSON editing must never be an operator-console UI path. Replace raw JSON editors with proper UI paths such as forms, selectors, lists, builders, toggles, and validated schema-driven controls.
- Operator-console navigation, routes, refresh intervals, page labels, overview metrics, action availability, and custom builder selection must be declared through backend/plugin/operator metadata. React client additions should implement reusable renderers or shared builder components; do not add ad-hoc product/domain conditionals in page components.
- Operator-console pages are selected through the client renderer registry. Prefer safe generic renderers (`controls`, `resource`, `workbench`) for new pages; reserve custom React renderers for first-party workflows that cannot be expressed with shared primitives. Plugin-contributed pages may use only safe generic renderers and must not inject arbitrary plugin JavaScript or React into the console.
- Operator-console top-level pages must contain the primary operator workflow. Use drawers only for transient inspect/detail, short create or attach forms, confirmations, secondary context, and small focused tasks. Long-lived, multi-tab, or frequently revisited workflows must use shared page-level workbench layouts instead of being hidden inside drawers.

## Chat Archive Changes

- Any change that affects chat archive data capture, replay, retention, media storage, export rendering, author identity display, archive Prisma models/migrations, or archive-facing operator-console behavior must replay chat archiving after the operator console rebuild and before handoff. Use the current replay command/API, not removed legacy console replay paths, and preserve all existing Docker volumes.

## Style Rules

- Keep WhatsApp runtime adapter code inside `src/platform/transport`.
- Do not import `whatsapp-web.js` from plugins or core business modules.
- Validate runtime inputs with Zod where practical.
- Keep command handlers small and delegate domain behavior to services.
- Audit sensitive or administrative actions.
- Rate-limit outbound messages and dangerous actions.
- Use the transport interface for all chat sends, polls, media downloads, documents, and group operations.
- Keep tests free of live WhatsApp dependencies.
- Operator console controls should auto-save by default without moving scroll position, including non-dangerous secrets; use explicit save/apply buttons only for dangerous or confirmation-required entries. Dangerous controls should prompt and save on blur/change immediately, with the button kept only as a fallback.

## Adding A Plugin

1. Add a folder under `src/plugins/<pluginName>`.
2. Export a `BotPlugin` with a manifest containing `pluginId`, kind, version, commands, permissions, capabilities, dangerous actions, jobs, and config schema.
3. Add command handlers through the command router instead of coupling to the adapter.
4. Add policy checks before state changes or transport operations.
5. Add tests for parser, authorization, flow, and manifest behavior.
6. Update `README.md` when commands or setup change.
7. Register first-party plugins through `src/plugins/official/index.ts` and `src/platform/pluginRuntime/registry.ts`; do not wire optional behavior directly in `src/runtime/botInstance/main.ts`.

## Adding A Prisma Migration

1. Edit `prisma/schema.prisma`.
2. Run `npm run prisma:migrate:dev`.
3. Commit the generated migration directory with the schema change.
4. Run `npm run prisma:generate`, `npm run typecheck`, and `npm test`.

## Git Requirement

Commit changes with meaningful messages after each milestone. Check `git status` after every commit.
