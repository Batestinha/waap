#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from '../src/platform/config/runtimeConfig';
import { WhatsappWebJsAdapter } from '../src/platform/transport/whatsappAdapter';
import type { KnownGroup } from '../src/platform/transport/transportTypes';

interface Args {
  name: string;
  readyTimeoutMs: number;
}

const DEFAULT_READY_TIMEOUT_MS = 120_000;

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  if (process.env.SOAK_USE_LIVE_WHATSAPP !== 'true') {
    throw new Error('Refusing live WhatsApp group discovery unless SOAK_USE_LIVE_WHATSAPP=true.');
  }
  if (!config.ENABLE_WHATSAPP_RUNTIME) {
    throw new Error('Refusing live WhatsApp group discovery unless ENABLE_WHATSAPP_RUNTIME=true.');
  }
  if (config.ALLOW_WA_REBIND_IN_DEV) {
    throw new Error('Refusing live WhatsApp group discovery with ALLOW_WA_REBIND_IN_DEV=true.');
  }

  const adapter = new WhatsappWebJsAdapter(config);
  const ready = createDeferred<string>();

  try {
    await adapter.start({
      onReady: (botWid) => ready.resolve(botWid),
      onDisconnected: (reason) => ready.reject(new Error(`WhatsApp disconnected before ready: ${reason}`))
    });
    const botWid = await withTimeout(ready.promise, args.readyTimeoutMs, 'Timed out waiting for WhatsApp ready.');
    const groups = await adapter.getKnownGroups();
    const matches = groups.filter((group) => group.displayName.toLowerCase() === args.name.toLowerCase());
    const artifacts = await writeArtifacts(botWid, args.name, matches);
    console.log(JSON.stringify(artifacts.redacted, null, 2));
  } finally {
    await adapter.stop();
  }
}

function parseArgs(argv: string[]): Args {
  let name = '';
  let readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg) {
      continue;
    }
    const [key, inlineValue] = arg.split('=', 2);
    const consumesNext = inlineValue === undefined;
    const value = inlineValue ?? argv[index + 1];
    switch (key) {
      case '--name':
        name = requireValue(key, value).trim();
        if (name.length < 1 || name.length > 100) {
          throw new Error('--name must be between 1 and 100 characters.');
        }
        break;
      case '--ready-timeout-ms':
        readyTimeoutMs = parseBoundedInteger(key, requireValue(key, value), 1_000, 300_000);
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
    if (consumesNext) {
      index += 1;
    }
  }

  if (!name) {
    throw new Error('Missing required --name.');
  }
  return { name, readyTimeoutMs };
}

async function writeArtifacts(botWid: string, requestedName: string, matches: KnownGroup[]) {
  const outDir = path.join(process.cwd(), 'tmp', 'soak', 'live-whatsapp');
  await mkdir(outDir, { recursive: true });
  const sensitivePath = path.join(outDir, 'group-discovery.sensitive.json');
  const redactedPath = path.join(outDir, 'group-discovery.json');
  const foundAt = new Date().toISOString();
  const sensitive = {
    foundAt,
    requestedName,
    botWid,
    matches
  };
  const redacted = {
    foundAt,
    requestedName,
    redacted: true,
    botWid: redactWid(botWid),
    matchCount: matches.length,
    matches: matches.map((group) => ({
      displayName: group.displayName,
      chatId: redactWid(group.chatId)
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
