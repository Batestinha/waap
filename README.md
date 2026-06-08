# WhatsApp Group Management Bot

This repository is a reproducible TypeScript/Node.js MVP for a WhatsApp group-management bot built around `whatsapp-web.js`, Prisma, PostgreSQL, Redis/BullMQ, Fastify, and Vitest.

## Important Disclaimer

`whatsapp-web.js` is unofficial WhatsApp Web automation. Using it may violate WhatsApp platform rules and can result in account limitations or loss of access. This project does not implement ban evasion, anti-detection behavior, contact scraping, spam, or mass unsolicited messaging. Use a dedicated account and understand the risk before enabling the real WhatsApp runtime.

## Architecture

```text
WhatsApp Adapter
  -> Message Normalizer
  -> Command Router
  -> Flow/Menu Engine
  -> Authorization/Policy Engine
  -> Feature Modules
  -> Job Queue
  -> External Integration Adapters
  -> Database/Audit Log
  -> Outbox
```

The WhatsApp adapter is intentionally thin. Domain logic lives behind transport interfaces so another chat adapter can replace `whatsapp-web.js` later.

## Quick Start

```bash
cp .env.example .env
docker compose up -d postgres redis
npm install
npm run prisma:generate
npm run prisma:migrate:dev
npm test
npm run typecheck
npm run dev
```

Mock mode is enabled by default with `ENABLE_WHATSAPP_RUNTIME=false`, so local development and tests do not require a live WhatsApp session.

Further setup and command documentation will be expanded as the MVP modules are added.
