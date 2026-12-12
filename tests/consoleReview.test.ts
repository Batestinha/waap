import { describe, expect, it } from 'vitest';
import { resolveChatSender } from '../src/platform/operatorConsole/client/src/pages/whatsapp/chatSender';
import { attentionEmpty, departureImpact, rosterIds } from '../src/platform/operatorConsole/client/src/components/reviewState';

const bots = ['Alba', 'Birch', 'Cedar'].map(name => ({ bindingId: name, name, standing: 'worker' as const }));
const group = {
  kind: 'group' as const, former: false, defaultSender: 'Cedar',
  bots: bots.map(({ bindingId }) => ({ bindingId, acts: true, present: bindingId !== 'Alba' }))
};
describe('chat sender', () => {
  it('orders eligible URL, chat, server, employer and membership preferences', () => {
    const resolve = (url: string, chat: string) => resolveChatSender(bots, group, 'Alba', url, chat);
    expect(resolve('Cedar', 'Birch').sendAs).toBe('Cedar');
    expect(resolve('Alba', 'Birch')).toMatchObject({ sendAs: 'Birch', reader: 'Birch', reason: 'Alba is not in this group.' });
    expect(resolve('', '').sendAs).toBe('Cedar');
    expect(resolveChatSender(bots, { ...group, defaultSender: 'unknown' }, 'Cedar', '', '').sendAs).toBe('Cedar');
    expect(resolveChatSender(bots, { ...group, defaultSender: 'unknown' }, 'Alba', '', '').sendAs).toBe('Birch');
    expect(resolveChatSender(bots, { ...group, kind: 'personal' }, 'Alba', 'Alba', '').sendAs).toBe('Alba');
  });
  it('protects retained history and departed members', () => {
    expect(resolveChatSender(bots, { ...group, former: true }, 'Alba', 'Birch', '').sendAs).toBe('');
    expect(resolveChatSender(bots, { ...group, bots: [{ bindingId: 'Birch', present: true, acts: false, departure: 'left' }] },
      'Alba', 'Birch', '')).toMatchObject({ sendAs: '', reader: 'Birch' });
  });
});
describe('review state', () => {
  it('previews succession in registry order, dissolution and missing members', () => {
    const crew = { employerBindingId: 'A', workers: [{ bindingId: 'C' }, { bindingId: 'B' }] };
    const name = (id: string) => id;
    expect(rosterIds(crew)).toEqual(['A', 'C', 'B']);
    expect(departureImpact(crew, 'A', name)?.detail).toContain('C will become');
    expect(departureImpact(crew, 'C', name)?.detail).toContain('A remains');
    expect(departureImpact({ ...crew, workers: [] }, 'A', name)?.action).toBe('Dissolve crew');
    expect(departureImpact(crew, 'gone', name)).toBeNull();
  });
  it('reserves All clear for a fresh unfiltered active zero', () => {
    expect(attentionEmpty('active', false, 0, true)).toBe('All clear');
    expect(attentionEmpty('active', true, 0, true)).toBe('No matching alerts');
    expect(attentionEmpty('active', false, 0, false)).not.toBe('All clear');
    expect(attentionEmpty('active', false, 3, true)).not.toBe('All clear');
    expect(attentionEmpty('unread', false, 0, true)).not.toBe('All clear');
  });
});
