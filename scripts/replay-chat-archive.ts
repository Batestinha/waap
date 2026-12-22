import { parseReplayDate } from '../src/platform/chatArchive/replayDate';
import { loadConfig } from '../src/platform/config/runtimeConfig';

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
    failed: number;
    empty?: number;
    noAnchor?: number;
    syncFailed?: number;
    fetched: number;
    considered: number;
    archived: number;
    skipped: number;
    skippedReasons: Record<string, number>;
  };
}

interface ReplayStreamEvent {
  type: 'accepted' | 'heartbeat' | 'progress' | 'complete' | 'error';
  phase?: string | undefined;
  actionId?: string | undefined;
  elapsedMs?: number | undefined;
  chatCount?: number | undefined;
  chatId?: string | undefined;
  displayName?: string | undefined;
  index?: number | undefined;
  total?: number | undefined;
  fetched?: number | undefined;
  considered?: number | undefined;
  archived?: number | undefined;
  skipped?: number | undefined;
  error?: string | undefined;
  result?: ReplayResult | undefined;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }

  const config = loadConfig();
  const appBaseUrl = args.appBaseUrl ?? defaultRuntimeBaseUrl(config.APP_PORT);
  const token = args.token ?? config.BOT_INTERNAL_ADMIN_TOKEN;
  const payload = replayPayload(args);
  const url = new URL('/internal/admin/actions/chatArchive.replayNow', appBaseUrl);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/x-ndjson, application/json'
  };
  if (token.trim()) {
    headers['x-wa-bot-admin-token'] = token.trim();
  }

  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload)
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Chat archive replay failed (${response.status}): ${text}`);
  }
  const result = response.headers.get('content-type')?.includes('application/x-ndjson')
    ? await readReplayStream(response, args.json)
    : replayResultFromJson(await response.text());

  if (result.totals.failed > 0) process.exitCode = 1;
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(`Chat archive replay complete: ${result.chatCount} chat(s)`);
  console.log(
    `Totals: fetched=${result.totals.fetched}, considered=${result.totals.considered}, ` +
    `archived=${result.totals.archived}, skipped=${result.totals.skipped}, failed=${result.totals.failed}` +
    ` (sync failures=${result.totals.syncFailed ?? 0}), empty readbacks=${result.totals.empty ?? 0}` +
    ` (no anchor=${result.totals.noAnchor ?? 0})`
  );
  for (const chat of result.results) {
    console.log(
      `${chat.chatId}: fetched=${chat.fetched}, considered=${chat.considered}, ` +
      `archived=${chat.archived}, skipped=${chat.skipped}`
    );
  }
}

async function readReplayStream(response: Response, quiet: boolean): Promise<ReplayResult> {
  if (!response.body) {
    throw new Error('Chat archive replay returned an empty response stream.');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffered = '';
  let result: ReplayResult | undefined;
  for (;;) {
    const { done, value } = await reader.read();
    buffered += decoder.decode(value, { stream: !done });
    let newline = buffered.indexOf('\n');
    while (newline >= 0) {
      const line = buffered.slice(0, newline).trim();
      buffered = buffered.slice(newline + 1);
      if (line) {
        const event = JSON.parse(line) as ReplayStreamEvent;
        if (event.type === 'error') {
          throw new Error(event.error ?? 'Chat archive replay failed.');
        }
        if (event.type === 'complete') {
          result = event.result;
        } else if (!quiet) {
          printReplayProgress(event);
        }
      }
      newline = buffered.indexOf('\n');
    }
    if (done) break;
  }
  if (!result) {
    throw new Error('Chat archive replay stream ended without a completion result.');
  }
  return result;
}

function replayResultFromJson(text: string): ReplayResult {
  const result = (JSON.parse(text) as { result?: ReplayResult }).result;
  if (!result) {
    throw new Error(`Chat archive replay returned an unexpected response: ${text}`);
  }
  return result;
}

function printReplayProgress(event: ReplayStreamEvent): void {
  if (event.type === 'accepted') {
    console.log('Chat archive replay accepted; discovering chats...');
    return;
  }
  if (event.type === 'heartbeat') {
    console.log(`Still running (${Math.max(0, Math.floor((event.elapsedMs ?? 0) / 1000))}s elapsed)...`);
    return;
  }
  if (event.type !== 'progress') return;
  if (event.phase === 'targets') {
    console.log(`Found ${event.chatCount ?? 0} chat(s) to replay.`);
    return;
  }
  if (event.phase === 'chat-start') {
    const label = event.displayName ? `${event.displayName} (${event.chatId})` : event.chatId;
    console.log(`[${event.index}/${event.total}] Replaying ${label}...`);
    return;
  }
  if (event.phase === 'chat-complete') {
    console.log(
      `[${event.index}/${event.total}] ${event.chatId}: fetched=${event.fetched ?? 0}, ` +
      `considered=${event.considered ?? 0}, archived=${event.archived ?? 0}, skipped=${event.skipped ?? 0}` +
      (event.error ? `, error=${event.error}` : '')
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
        args.since = parseReplayDate(nextValue(argv, index, arg), arg);
        index += 1;
        break;
      case '--until':
        args.until = parseReplayDate(nextValue(argv, index, arg), arg);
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

function defaultRuntimeBaseUrl(appPort: number): string {
  return `http://127.0.0.1:${appPort}`;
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
    '  --until <iso>         Exclusive timestamp or inclusive UTC day.',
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
