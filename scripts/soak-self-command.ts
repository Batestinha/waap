#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { loadConfig } from '../src/platform/config/runtimeConfig';
import {
  createOutboxDeliveryQueue,
  createOutboxWakeCallback
} from '../src/platform/outbox/outboxDeliveryQueue';
import { OutboxService } from '../src/platform/outbox/outboxService';

interface Args {
  body: string;
  waitMs: number;
}

const DEFAULT_WAIT_MS = 10_000;

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const prisma = new PrismaClient();
  const outboxQueue = createOutboxDeliveryQueue(config);
  try {
    const account = await prisma.whatsAppAccount.findUnique({ where: { id: config.WHATSAPP_ACCOUNT_ID } });
    if (!account?.wid) {
      throw new Error(`WhatsAppAccount ${config.WHATSAPP_ACCOUNT_ID} has no wid.`);
    }

    const body = args.body.replaceAll('{ownerWid}', account.wid);
    if (!body.trim().startsWith('/')) {
      throw new Error('Soak self-chat body must be a slash command.');
    }

    const outbox = new OutboxService(prisma, undefined, config.RUNTIME_BINDING_ID, {
      wake: createOutboxWakeCallback(outboxQueue)
    });
    const dedupeKey = `soak-self-command:${Date.now()}:${createHash('sha256').update(body).digest('hex').slice(0, 12)}`;
    const outboxId = await outbox.enqueue({
      dedupeKey,
      chatId: account.wid,
      payload: { kind: 'text', text: body }
    });
    const status = await waitForOutbox(prisma, outboxId, args.waitMs);
    console.log(JSON.stringify({
      outboxId,
      status,
      command: redactSensitive(body),
      target: redactWid(account.wid),
      redacted: true
    }, null, 2));
  } finally {
    await outboxQueue.close();
    await prisma.$disconnect();
  }
}

function parseArgs(argv: string[]): Args {
  let body: string | undefined;
  let waitMs = DEFAULT_WAIT_MS;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg) {
      continue;
    }
    const [key, inlineValue] = arg.split('=', 2);
    const consumedNext = inlineValue === undefined;
    const value = inlineValue ?? argv[index + 1];
    switch (key) {
      case '--body':
        body = requireValue(key, value);
        break;
      case '--wait-ms':
        waitMs = Number.parseInt(requireValue(key, value), 10);
        if (!Number.isFinite(waitMs) || waitMs < 0 || waitMs > 60_000) {
          throw new Error('--wait-ms must be an integer between 0 and 60000.');
        }
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
    if (consumedNext) {
      index += 1;
    }
  }

  if (!body) {
    throw new Error('Missing required --body command.');
  }
  return { body, waitMs };
}

async function waitForOutbox(prisma: PrismaClient, outboxId: string, waitMs: number): Promise<string> {
  const deadline = Date.now() + waitMs;
  let status = 'UNKNOWN';
  do {
    const row = await prisma.outboxMessage.findUnique({
      where: { id: outboxId },
      select: { status: true }
    });
    status = row?.status ?? 'MISSING';
    if (status === 'SENT' || status === 'FAILED') {
      return status;
    }
    await sleep(250);
  } while (Date.now() < deadline);
  return status;
}

function requireValue(key: string, value: string | undefined): string {
  if (!value) {
    throw new Error(`Missing value for ${key}.`);
  }
  return value;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function redactSensitive(value: string): string {
  return value.replace(/[0-9]{6,}@(?:c|g)\.us/g, (wid) => redactWid(wid));
}

function redactWid(wid: string): string {
  return `<wid:${createHash('sha256').update(wid).digest('hex').slice(0, 12)}>`;
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
