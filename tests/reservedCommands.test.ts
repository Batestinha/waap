import { describe, expect, it } from 'vitest';
import {
  coreFlowControlCommand,
  isReservedCoreCommandNamespace,
  reservedCoreCommandNamespace
} from '../src/platform/commands/reservedCommands';

describe('reserved core command namespaces', () => {
  it.each(['back', 'skip', 'keep', 'cancel', 'stop', 'chatarchive'] as const)('reserves /%s for core', (namespace) => {
    expect(isReservedCoreCommandNamespace(namespace)).toBe(true);
    expect(reservedCoreCommandNamespace(`/${namespace} anything`)).toBe(namespace);
  });

  it('does not reserve legacy archive namespaces', () => {
    expect(isReservedCoreCommandNamespace('archive')).toBe(false);
    expect(isReservedCoreCommandNamespace('history')).toBe(false);
    expect(reservedCoreCommandNamespace('/archive export')).toBeUndefined();
    expect(reservedCoreCommandNamespace('/history fetch')).toBeUndefined();
  });
});

describe('core flow control commands', () => {
  it.each([
    ['/back', 'back'],
    ['/skip', 'skip'],
    ['  /KEEP  ', 'keep'],
    ['/cancel', 'cancel'],
    ['/stop', 'stop'],
    ['  /BACK  ', 'back'],
    ['  /CANCEL  ', 'cancel'],
    ['\t/Stop\n', 'stop']
  ] as const)('classifies exact command %j as %s', (input, expected) => {
    expect(coreFlowControlCommand(input)).toBe(expected);
  });

  it.each([
    '/back now',
    '/skip now',
    '/keep now',
    'skip',
    'keep',
    '/cancel now',
    '/stop please',
    '/chatarchive',
    '/chatarchive search photos',
    '/backwards',
    '/cancelled',
    '/stop-all',
    '/back@bot',
    '/cancel@bot',
    'back',
    'cancel',
    'please /back',
    'please /cancel',
    '//back',
    '//cancel',
    ''
  ])('rejects non-exact input %j', (input) => {
    expect(coreFlowControlCommand(input)).toBeUndefined();
  });
});
