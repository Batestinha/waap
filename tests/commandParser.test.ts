import { describe, expect, it } from 'vitest';
import { parseCommand, parseIncomingMessage } from '../src/adminBot/router/commandParser';
import type { NormalizedMessage } from '../src/platform/transport/transportTypes';

function message(body: string): NormalizedMessage {
  return {
    id: 'msg-1',
    chatId: 'chat@g.us',
    authorWid: 'user@c.us',
    senderWid: 'user@c.us',
    fromMe: false,
    timestamp: new Date(),
    type: 'chat',
    body,
    hasMedia: false,
    links: [],
    mentions: [{ wid: 'target@c.us', token: '@target' }],
    context: 'group'
  };
}

describe('command parser', () => {
  it('parses namespace, subcommand, args, mentions, and raw body', () => {
    const parsed = parseCommand('/pm grant @target scope_admin', ['target@c.us']);
    expect(parsed).toEqual({
      namespace: 'pm',
      subcommand: 'grant',
      args: ['@target', 'scope_admin'],
      rawArgs: 'grant @target scope_admin',
      mentions: ['target@c.us'],
      rawBody: '/pm grant @target scope_admin'
    });
  });

  it('supports quoted arguments', () => {
    const parsed = parseCommand('/plugin config "example.plugin" label="Family Dinner"');
    expect(parsed?.args).toEqual(['example.plugin', 'label=Family Dinner']);
  });

  it('routes active flow replies before commands', () => {
    const parsed = parseIncomingMessage(message('/help'), { hasActiveFlow: true });
    expect(parsed.type).toBe('flow_input');
    if (parsed.type === 'flow_input') {
      expect(parsed.input).toBe('/help');
    }
  });

  it('preserves line breaks in the raw text passed to a plugin command', () => {
    const body = '/event translate en pt-PT Bring a ticket.\nMeet at noon.';
    const result = parseIncomingMessage(message(body));
    expect(result).toMatchObject({ type: 'command', command: {
      namespace: 'event', subcommand: 'translate', rawBody: body,
      rawArgs: 'translate en pt-PT Bring a ticket.\nMeet at noon.'
    } });
  });

  it('returns text for non-command messages', () => {
    expect(parseIncomingMessage(message('hello')).type).toBe('text');
  });
});
