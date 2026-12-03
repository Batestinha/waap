import { describe, expect, it } from 'vitest';
import {
  actionSchema, commandMessageSchema, commandSchemas, encodeMessage, eventSchemas, MessageReader, negotiate,
  parseCommand, resultSchemas, WEB_VIEWER_PROTOCOL
} from '../packages/web-viewer-protocol/src';

describe('WhatsApp Web viewer protocol', () => {
  it('speaks the newest protocol both sides support, including runtimes that only know protocol 1', () => {
    expect(negotiate({ protocol: 1, revision: 'r', chromium: '151.0.7922.137' })).toBe(1);
    expect(negotiate({ protocol: 2, protocols: [1, 2], revision: 'r', chromium: '156.0.8078.114' })).toBe(WEB_VIEWER_PROTOCOL);
    expect(negotiate({ protocol: 2, protocols: [1, 2], revision: 'r', chromium: '156.0.8078.114' }, [1])).toBe(1);
    expect(negotiate({ protocol: 3, protocols: [3], revision: 'r', chromium: '160.0.1.1' })).toBeNull();
  });

  it('answers every command with a result of its own shape', () => {
    expect(Object.keys(resultSchemas).sort()).toEqual(Object.keys(commandSchemas).sort());
    expect(commandMessageSchema.safeParse({ id: 1, command: 'open', params: {} }).success).toBe(true);
    expect(commandMessageSchema.safeParse({ id: 1, command: 'evaluate', params: {} }).success).toBe(false);
  });

  it('carries the control epoch on every viewer effect and nothing that names a viewer or person', () => {
    for (const name of ['input', 'action', 'files'] as const) {
      expect(commandSchemas[name].shape).toHaveProperty('epoch');
    }
    expect(() => parseCommand('input', { epoch: 1, input: { kind: 'key', key: 'a', viewerId: 'v' } })).toThrow();
    expect(parseCommand('input', { epoch: 3, input: { kind: 'insertText', text: 'hi' } }).epoch).toBe(3);
    expect(actionSchema.safeParse({ action: 'paste', text: 'a' }).success).toBe(false);
    expect(actionSchema.safeParse({ action: 'location', id: '6d0f4b1e-3c55-4f6f-9e4e-1a2b3c4d5e6f', point: null }).success).toBe(true);
    expect(eventSchemas.link.safeParse({ url: 'not a url' }).success).toBe(false);
  });

  it('frames messages with a NUL byte and refuses one larger than the limit', () => {
    const received: unknown[] = [];
    const reader = new MessageReader(message => received.push(message), 64);
    const wire = encodeMessage({ id: 1, result: {} }) + encodeMessage({ event: 'displayReset', data: {} });
    reader.push(wire.slice(0, 5));
    reader.push(wire.slice(5));
    expect(received).toEqual([{ id: 1, result: {} }, { event: 'displayReset', data: {} }]);
    expect(() => reader.push('x'.repeat(65))).toThrow('too large');
  });
});
