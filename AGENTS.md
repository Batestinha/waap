# AGENTS.md

## Project Overview

This is a TypeScript/Node.js WhatsApp group-management bot platform. It uses `whatsapp-web.js` only through a transport adapter. Bot infrastructure belongs under `src/core`; optional managed-group behavior belongs under `src/plugins`.

## Build And Test Commands

- `npm install`
- `npm run prisma:generate`
- `npm run prisma:migrate:dev`
- `npm run typecheck`
- `npm test`
- `npm run lint`
- `npm run dev`
- `npm run worker`

## Style Rules

- Keep WhatsApp runtime code inside `src/wa`.
- Do not import `whatsapp-web.js` from plugins or core business modules.
- Validate runtime inputs with Zod where practical.
- Keep command handlers small and delegate domain behavior to services.
- Audit sensitive or administrative actions.
- Rate-limit outbound messages and dangerous actions.
- Use the transport interface for all chat sends, polls, media downloads, documents, and group operations.
- Keep tests free of live WhatsApp dependencies.

## Adding A Plugin

1. Add a folder under `src/plugins/<pluginName>`.
2. Export a `BotPlugin` with a manifest containing `pluginId`, kind, version, commands, permissions, capabilities, dangerous actions, jobs, and config schema.
3. Add command handlers through the command router instead of coupling to the adapter.
4. Add policy checks before state changes or transport operations.
5. Add tests for parser, authorization, flow, and manifest behavior.
6. Update `README.md` when commands or setup change.
7. Register the plugin in `src/plugins/pluginRegistry.ts`; do not wire optional behavior directly in `src/app.ts`.

## Adding A Prisma Migration

1. Edit `prisma/schema.prisma`.
2. Run `npm run prisma:migrate:dev`.
3. Commit the generated migration directory with the schema change.
4. Run `npm run prisma:generate`, `npm run typecheck`, and `npm test`.

## Git Requirement

Commit changes with meaningful messages after each milestone. Check `git status` after every commit.
