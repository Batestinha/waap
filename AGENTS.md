# AGENTS.md

## Project Overview

This is a TypeScript/Node.js WhatsApp group-management bot MVP. It uses `whatsapp-web.js` only through a transport adapter. Business logic belongs in router, authorization, flow, feature, job, integration, audit, and outbox modules.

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
- Do not import `whatsapp-web.js` from feature modules.
- Validate runtime inputs with Zod where practical.
- Keep command handlers small and delegate domain behavior to services.
- Audit sensitive or administrative actions.
- Rate-limit outbound messages and dangerous actions.
- Use the transport interface for all chat sends, polls, media downloads, documents, and group operations.
- Keep tests free of live WhatsApp and real Piwigo dependencies.

## Adding A Feature Module

1. Add a folder under `src/features/<featureName>`.
2. Export a manifest with `featureId`, version, commands, permissions, capabilities, dangerous actions, jobs, and config schema.
3. Add command handlers through the command router instead of coupling to the adapter.
4. Add policy checks before state changes or transport operations.
5. Add tests for parser, authorization, flow, and manifest behavior.
6. Update `README.md` when commands or setup change.
7. Register commands in `src/app.ts` only after the service is typechecked.

## Adding A Prisma Migration

1. Edit `prisma/schema.prisma`.
2. Run `npm run prisma:migrate:dev`.
3. Commit the generated migration directory with the schema change.
4. Run `npm run prisma:generate`, `npm run typecheck`, and `npm test`.

## Git Requirement

Commit changes with meaningful messages after each milestone. Check `git status` after every commit.
