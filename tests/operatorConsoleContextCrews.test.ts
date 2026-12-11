import { describe, expect, it } from 'vitest';
import { contextCrews, crewAnchor, type ContextBot } from '../src/platform/operatorConsole/client/src/app/accountSelection';
import type { WhatsAppAccountGroup } from '../src/platform/operatorConsole/client/src/pages/sessions/accountModel';

const account = (id: string, bindingId?: string) => ({ id, displayLabel: id, runtimes: bindingId ? [{ runtimeBindingId: bindingId }] : [] }) as unknown as WhatsAppAccountGroup;
const bots: ContextBot[] = [
  { runtimeBindingId: 'giz', label: 'giz', whatsAppAccountDisplayName: 'Gizela', running: true, crew: { role: 'worker', crewId: 'crew-1', employerBindingId: 'mag' } },
  { runtimeBindingId: 'mag', label: 'mag', whatsAppAccountDisplayName: 'Magnélson', running: true, crew: { role: 'employer', crewId: 'crew-1', employerBindingId: 'mag' } },
  { runtimeBindingId: 'desk', label: 'desk', whatsAppAccountDisplayName: 'Desk', running: false }
];

describe('context selector crews', () => {
  it('nests members under their crew, employer first, and keeps solo bots as one-member crews', () => {
    const { crews, notRunning } = contextCrews([account('a-giz', 'giz'), account('a-mag', 'mag'), account('a-desk', 'desk'), account('a-new')], bots);
    expect(crews.map(crew => crew.key)).toEqual(['desk', 'crew-1']);
    expect(crews[1]).toMatchObject({ name: 'Magnélson + Gizela', solo: false, employerBindingId: 'mag' });
    expect(crews[1]!.members.map(member => member.standing)).toEqual(['employer', 'worker']);
    expect(crews[0]).toMatchObject({ solo: true, employerBindingId: 'desk', members: [{ standing: 'solo', running: false }] });
    expect(notRunning.map(row => row.id)).toEqual(['a-new']);
  });
  it('anchors a crew on its employer and a solo bot on itself', () => {
    expect(crewAnchor(bots, 'giz')).toBe('mag');
    expect(crewAnchor(bots, 'mag')).toBe('mag');
    expect(crewAnchor(bots, 'desk')).toBe('desk');
    expect(crewAnchor(bots, 'unknown')).toBe('unknown');
  });
});
