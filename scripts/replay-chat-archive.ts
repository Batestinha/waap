import { loadRuntimeEnv } from '../src/platform/config/env';

interface ReplayArgs {
  appBaseUrl?: string | undefined;
  token?: string | undefined;
  chatIds: string[];
  mode?: 'policy' | 'allKnownNonEmptyChats' | 'knownPrivateChats' | undefined;
  limit?: number | undefined;
  since?: string | undefined;
  until?: string | undefined;
  fromMe?: boolean | undefined;
  json: boolean;
  help: boolean;
}

interface ReplayResult {
  chatCount: number;
  results: Array<{
    chatId: string;
    fetched: number;
    considered: number;
    archived: number;
    skipped: number;
    skippedReasons: Record<string, number>;
  }>;
  totals: {
    fetched: number;
    considered: number;
    archived: number;
    skipped: number;
    skippedReasons: Record<string, number>;
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }

  const env = loadRuntimeEnv().env;
  const appBaseUrl = args.appBaseUrl ?? defaultRuntimeBaseUrl(env);
  const token = args.token ?? env.BOT_INTERNAL_ADMIN_TOKEN ?? '';
  const payload = replayPayload(args);
  const url = new URL('/internal/admin/actions/chatArchive.replayNow', appBaseUrl);
  const headers: Record<string, string> = {
    'content-type': 'application/json'
  };
  if (token.trim()) {
    headers['x-wa-bot-admin-token'] = token.trim();
  }

  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload)
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Chat archive replay failed (${response.status}): ${text}`);
  }

  const decoded = JSON.parse(text) as { result?: ReplayResult };
  const result = decoded.result;
  if (!result) {
    throw new Error(`Chat archive replay returned an unexpected response: ${text}`);
  }

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(`Chat archive replay complete: ${result.chatCount} chat(s)`);
  console.log(
    `Totals: fetched=${result.totals.fetched}, considered=${result.totals.considered}, ` +
    `archived=${result.totals.archived}, skipped=${result.totals.skipped}`
  );
  for (const chat of result.results) {
    console.log(
      `${chat.chatId}: fetched=${chat.fetched}, considered=${chat.considered}, ` +
      `archived=${chat.archived}, skipped=${chat.skipped}`
    );
  }
}

function parseArgs(argv: string[]): ReplayArgs {
  const args: ReplayArgs = {
    chatIds: [],
    json: false,
    help: false
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case '--help':
      case '-h':
        args.help = true;
        break;
      case '--json':
        args.json = true;
        break;
      case '--app-base-url':
        args.appBaseUrl = nextValue(argv, index, arg);
        index += 1;
        break;
      case '--token':
        args.token = nextValue(argv, index, arg);
        index += 1;
        break;
      case '--chat-id':
      case '--chat':
        args.chatIds.push(nextValue(argv, index, arg));
        index += 1;
        break;
      case '--mode':
        args.mode = parseReplayMode(nextValue(argv, index, arg));
        index += 1;
        break;
      case '--limit':
        args.limit = parsePositiveInteger(nextValue(argv, index, arg), arg);
        index += 1;
        break;
      case '--since':
        args.since = parseIsoString(nextValue(argv, index, arg), arg);
        index += 1;
        break;
      case '--until':
        args.until = parseIsoString(nextValue(argv, index, arg), arg);
        index += 1;
        break;
      case '--from-me':
        args.fromMe = parseBoolean(nextValue(argv, index, arg), arg);
        index += 1;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return args;
}

function replayPayload(args: ReplayArgs): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  const chatIds = uniqueStrings(args.chatIds);
  if (chatIds.length === 1) {
    payload.chatId = chatIds[0];
  } else if (chatIds.length > 1) {
    payload.chatIds = chatIds;
  }
  if (args.mode !== undefined) {
    payload.mode = args.mode;
  }
  if (args.limit !== undefined) {
    payload.limit = args.limit;
  }
  if (args.since !== undefined) {
    payload.since = args.since;
  }
  if (args.until !== undefined) {
    payload.until = args.until;
  }
  if (args.fromMe !== undefined) {
    payload.fromMe = args.fromMe;
  }
  return payload;
}

function defaultRuntimeBaseUrl(env: NodeJS.ProcessEnv): string {
  const port = env.APP_PORT?.trim() || '3000';
  return `http://127.0.0.1:${port}`;
}

function nextValue(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(`${flag} requires a value.`);
  }
  return value;
}

function parsePositiveInteger(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${flag} must be a positive integer.`);
  }
  return parsed;
}

function parseIsoString(value: string, flag: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`${flag} must be a valid ISO date/time.`);
  }
  return date.toISOString();
}

function parseBoolean(value: string, flag: string): boolean {
  if (['true', '1', 'yes', 'on'].includes(value.toLowerCase())) {
    return true;
  }
  if (['false', '0', 'no', 'off'].includes(value.toLowerCase())) {
    return false;
  }
  throw new Error(`${flag} must be true or false.`);
}

function parseReplayMode(value: string): NonNullable<ReplayArgs['mode']> {
  if (value === 'policy' || value === 'allKnownNonEmptyChats' || value === 'knownPrivateChats') {
    return value;
  }
  throw new Error('--mode must be policy, allKnownNonEmptyChats, or knownPrivateChats.');
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function printUsage(): void {
  console.log([
    'Usage: npm run chat-archive:replay -- [options]',
    '',
    'Options:',
    '  --chat-id <jid>       Replay one group; may be repeated. Defaults to every enrolled group.',
    '  --mode <mode>         Target policy, allKnownNonEmptyChats, or knownPrivateChats.',
    '  --limit <count>       Messages to fetch per chat. Runtime max is 5000.',
    '  --since <iso>         Ignore fetched messages before this time.',
    '  --until <iso>         Ignore fetched messages after this time.',
    '  --from-me <boolean>   Filter WhatsApp fetch by sender direction.',
    '  --app-base-url <url>  Runtime base URL. Defaults to http://127.0.0.1:$APP_PORT.',
    '  --token <token>       Runtime admin token. Defaults to BOT_INTERNAL_ADMIN_TOKEN.',
    '  --json                Print raw replay result JSON.'
  ].join('\n'));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
