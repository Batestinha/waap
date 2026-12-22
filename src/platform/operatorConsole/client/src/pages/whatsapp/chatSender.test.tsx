import { expect, it } from 'vitest';
import type { InboxBot } from '../../../../crewInboxContract';
import { subgroupJoiners } from './chatSender';

const a: InboxBot = { bindingId: 'a', name: 'Alice', standing: 'employer' };
const b: InboxBot = { bindingId: 'b', name: 'Bob', standing: 'worker' };
const child = { former: false, dismantled: false, bots: [{ bindingId: 'b', present: true, acts: false }] };

it('can offer a different bot from the reader without offering current members', () => {
  expect(subgroupJoiners([a, b], child, '', 'b')).toEqual([a]);
  expect(subgroupJoiners([a, b], child, '', 'a')).toEqual([]);
  expect(subgroupJoiners([a, b], child, 'b')).toEqual([]);
  expect(subgroupJoiners([a, b], child, 'a')).toEqual([a]);
});

it('offers a choice for a new link and respects the selected bot and availability', () => {
  expect(subgroupJoiners([a, b], undefined, '')).toEqual([a, b]);
  expect(subgroupJoiners([a, b], undefined, 'b')).toEqual([b]);
  expect(subgroupJoiners([a], undefined, 'b')).toEqual([]);
});

it('excludes announcements and former groups', () => {
  expect(subgroupJoiners([a], { ...child, role: 'announcement' }, '')).toEqual([]);
  expect(subgroupJoiners([a], { ...child, former: true }, '')).toEqual([]);
  expect(subgroupJoiners([a], { ...child, dismantled: true }, '')).toEqual([]);
});
