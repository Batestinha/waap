import { describe, expect, it } from 'vitest';
import { coreFlowControlCommand } from '../src/platform/commands/reservedCommands';

describe('core flow control commands', () => {
  it.each([
    ['/cancel', 'cancel'],
    ['/stop', 'stop'],
    ['  /CANCEL  ', 'cancel'],
    ['\t/Stop\n', 'stop']
  ] as const)('classifies exact command %j as %s', (input, expected) => {
    expect(coreFlowControlCommand(input)).toBe(expected);
  });

  it.each([
    '/cancel now',
    '/stop please',
    '/cancelled',
    '/stop-all',
    '/cancel@bot',
    'cancel',
    'please /cancel',
    '//cancel',
    ''
  ])('rejects non-exact input %j', (input) => {
    expect(coreFlowControlCommand(input)).toBeUndefined();
  });
});
