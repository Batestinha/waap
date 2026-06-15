#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from '../src/platform/config/runtimeConfig';
import { WhatsappWebJsAdapter } from '../src/platform/transport/whatsappAdapter';
import type { CreatedGroup } from '../src/platform/transport/transportTypes';

interface Args {
  count: number;
  prefix: string;
  readyTimeoutMs: number;
  betweenMs: number;
}

const DEFAULT_COUNT = 3;
const DEFAULT_READY_TIMEOUT_MS = 120_000;
const DEFAULT_BETWEEN_MS = 5_000;

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  if (process.env.SOAK_USE_LIVE_WHATSAPP !== 'true') {
    throw new Error('Refusing to create live WhatsApp groups unless SOAK_USE_LIVE_WHATSAPP=true.');
  }
  if (!config.ENABLE_WHATSAPP_RUNTIME) {
    throw new Error('Refusing to create live WhatsApp groups unless ENABLE_WHATSAPP_RUNTIME=true.');
  }
  if (config.ALLOW_WA_REBIND_IN_DEV) {
    throw new Error('Refusing to create live WhatsApp groups with ALLOW_WA_REBIND_IN_DEV=true.');
  }

  const participantWids = parseParticipants(process.env.SOAK_LIVE_GROUP_PARTICIPANTS ?? '');
  const adapter = new WhatsappWebJsAdapter(config);
  const ready = createDeferred<string>();
  const createdGroups: CreatedGroup[] = [];

  try {
    await adapter.start({
      onReady: (botWid) => ready.resolve(botWid),
      onDisconnected: (reason) => ready.reject(new Error(`WhatsApp disconnected before ready: ${reason}`))
    });
    const botWid = await withTimeout(ready.promise, args.readyTimeoutMs, 'Timed out waiting for WhatsApp ready.');

    for (let index = 0; index < args.count; index += 1) {
      const title = `${args.prefix}-${String.fromCharCode(65 + index)}`;
      const created = await adapter.createGroup(title, participantWids);
      createdGroups.push(created);
      if (index < args.count - 1) {
        await sleep(args.betweenMs);
      }
    }

    const artifacts = await writeArtifacts(botWid, participantWids, createdGroups);
    console.log(JSON.stringify(artifacts.redacted, null, 2));
  } finally {
    await adapter.stop();
  }
}

function parseArgs(argv: string[]): Args {
  let count = DEFAULT_COUNT;
  let prefix = defaultPrefix();
  let readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS;
  let betweenMs = DEFAULT_BETWEEN_MS;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg) {
      continue;
    }
    const [key, inlineValue] = arg.split('=', 2);
    const consumesNext = inlineValue === undefined;
    const value = inlineValue ?? argv[index + 1];
    switch (key) {
      case '--count':
        count = parseBoundedInteger(key, requireValue(key, value), 1, 5);
        break;
      case '--prefix':
        prefix = requireValue(key, value);
        if (!/^BOT-SOAK-[A-Za-z0-9-]{8,64}$/.test(prefix)) {
          throw new Error('--prefix must start with BOT-SOAK- and contain only letters, numbers, and hyphens.');
        }
        break;
      case '--ready-timeout-ms':
        readyTimeoutMs = parseBoundedInteger(key, requireValue(key, value), 1_000, 300_000);
        break;
      case '--between-ms':
        betweenMs = parseBoundedInteger(key, requireValue(key, value), 0, 60_000);
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
    if (consumesNext) {
      index += 1;
    }
  }

  return { count, prefix, readyTimeoutMs, betweenMs };
}

function parseParticipants(raw: string): string[] {
  const participants = raw.split(',').map((entry) => entry.trim()).filter(Boolean);
  if (participants.length === 0) {
    throw new Error('SOAK_LIVE_GROUP_PARTICIPANTS is required and must contain at least one explicit test contact WID.');
  }
  if (!participants.every((participant) => /^[A-Za-z0-9_.-]+@(c|lid)\.us$/.test(participant))) {
    throw new Error('SOAK_LIVE_GROUP_PARTICIPANTS must contain comma-separated WhatsApp contact WIDs.');
  }
  return [...new Set(participants)];
}

async function writeArtifacts(botWid: string, participantWids: string[], groups: CreatedGroup[]) {
  const outDir = path.join(process.cwd(), 'tmp', 'soak', 'live-whatsapp');
  await mkdir(outDir, { recursive: true });
  const sensitivePath = path.join(outDir, 'created-groups.sensitive.json');
  const redactedPath = path.join(outDir, 'created-groups.json');
  const createdAt = new Date().toISOString();
  const sensitive = {
    createdAt,
    botWid,
    participantWids,
    groups
  };
  const redacted = {
    createdAt,
    redacted: true,
    botWid: redactWid(botWid),
    participantCount: participantWids.length,
    groupCount: groups.length,
    groups: groups.map((group) => ({
      title: group.title,
      chatId: redactWid(group.chatId),
      participantCount: Object.keys(group.participants).length,
      participantStatusCodes: Object.values(group.participants).map((participant) => participant.statusCode ?? null)
    })),
    artifacts: {
      redactedPath,
      sensitivePath
    }
  };
  await writeFile(sensitivePath, `${JSON.stringify(sensitive, null, 2)}\n`);
  await chmod(sensitivePath, 0o600);
  await writeFile(redactedPath, `${JSON.stringify(redacted, null, 2)}\n`);
  return { redacted, sensitivePath, redactedPath };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
      })
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

function parseBoundedInteger(key: string, value: string, min: number, max: number): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${key} must be an integer between ${min} and ${max}.`);
  }
  return parsed;
}

function requireValue(key: string, value: string | undefined): string {
  if (!value) {
    throw new Error(`Missing value for ${key}.`);
  }
  return value;
}

function defaultPrefix(date = new Date()): string {
  const yyyy = String(date.getFullYear());
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  return `BOT-SOAK-${yyyy}${mm}${dd}-${hh}${min}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function redactWid(wid: string): string {
  return `<wid:${createHash('sha256').update(wid).digest('hex').slice(0, 12)}>`;
}

function redactSensitive(value: string): string {
  return value
    .replace(/[A-Za-z0-9_.-]+@(c|g|lid)\.us/g, (wid) => redactWid(wid))
    .replace(/\+?[0-9][0-9\s().-]{7,}[0-9]/g, '<redacted-phone>');
}

void main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(redactSensitive(message));
  process.exitCode = 1;
});
