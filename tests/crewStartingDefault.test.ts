import { expect, it } from 'vitest';
import { parseStartingDefault } from '../src/platform/governance/crews/crewStartingDefault';

it('retains the original choices and opt-outs for migration review', () => {
  const snapshot = {
    capturedFrom: 'a', capturedBy: 'op', capturedAt: '2026-12-09',
    chats: [{ chatId: 'group', botProfileId: 'profile' }, { chatId: 'aside', botProfileId: null }],
    people: [{ identityId: 'person', botProfileIds: ['a','b'] }, { identityId: 'excluded', botProfileIds: null }]
  };
  expect(parseStartingDefault(snapshot)).toEqual(snapshot);
});

it('does not invent a default when a crew never had one', () => {
  expect(parseStartingDefault(undefined)).toBeUndefined();
});

it('ignores malformed choices in legacy snapshots', () => {
  expect(parseStartingDefault({ chats: [null, { chatId: 1 }], people: [{ identityId: 'x', botProfileIds: [null] }] }))
    .toMatchObject({ chats: [], people: [] });
});
