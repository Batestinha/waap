import { mentionWids, type NormalizedMessage } from '../../platform/transport/transportTypes';

export interface ParsedCommand {
  namespace: string;
  subcommand?: string | undefined;
  args: string[];
  rawArgs: string;
  mentions: string[];
  rawBody: string;
}

export type ParsedIncoming =
  | { type: 'empty'; message: NormalizedMessage }
  | { type: 'flow_input'; message: NormalizedMessage; input: string }
  | { type: 'command'; message: NormalizedMessage; command: ParsedCommand }
  | { type: 'text'; message: NormalizedMessage; text: string };

export interface ParseIncomingOptions {
  hasActiveFlow?: boolean;
}

export function parseIncomingMessage(message: NormalizedMessage, options: ParseIncomingOptions = {}): ParsedIncoming {
  const body = message.body.trim();
  if (!body) {
    return { type: 'empty', message };
  }

  if (options.hasActiveFlow) {
    return { type: 'flow_input', message, input: body };
  }

  const command = parseCommand(body, mentionWids(message));
  if (command) {
    return { type: 'command', message, command };
  }

  return { type: 'text', message, text: body };
}

export function parseCommand(rawBody: string, mentions: string[] = []): ParsedCommand | null {
  const trimmed = rawBody.trim();
  if (!trimmed.startsWith('/')) {
    return null;
  }

  const withoutSlash = trimmed.slice(1);
  const namespaceMatch = withoutSlash.match(/^([A-Za-z][A-Za-z0-9_-]*)(?:\s+(.*))?$/);
  if (!namespaceMatch) {
    return null;
  }

  const namespaceValue = namespaceMatch[1];
  if (!namespaceValue) {
    return null;
  }

  const namespace = namespaceValue.toLowerCase();
  const rawArgs = namespaceMatch[2]?.trim() ?? '';
  const tokens = tokenizeArgs(rawArgs);
  const subcommand = tokens[0]?.toLowerCase();
  const args = subcommand ? tokens.slice(1) : [];

  return {
    namespace,
    subcommand,
    args,
    rawArgs,
    mentions: [...new Set(mentions)],
    rawBody
  };
}

export function tokenizeArgs(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaping = false;

  for (const char of input) {
    if (escaping) {
      current += char;
      escaping = false;
      continue;
    }

    if (char === '\\') {
      escaping = true;
      continue;
    }

    if (quote) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }

    if (/\s/.test(char)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }

    current += char;
  }

  if (current.length > 0) {
    tokens.push(current);
  }

  return tokens;
}
