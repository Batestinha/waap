import { describe, expect, it } from 'vitest';
import { coreFlowControlCommand } from '../src/platform/commands/reservedCommands';

describe('core flow control commands', () => {
  it.each([
    ['/back', 'back'],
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
    '/cancel now',
    '/stop please',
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
