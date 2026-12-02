import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { memberDisplayName, memberOptionsForNativeControl } from '../src/platform/operatorConsole/client/src/pages/groups/memberOptions';

describe('operator-console member options', () => {
  it('shows only non-admin participants for admin promotion controls', () => {
    const options = memberOptionsForNativeControl(
      {
        id: 'group.admins.promote',
        mutationKind: 'members',
        memberOptionRules: [{ path: '', eligibility: 'non-admin-participants' }]
      },
      {
        participants: [
          participant('111@c.us', false, false),
          participant('222@c.us', true, false, false, '222@c.us'),
          participant('333@c.us', true, true),
          participant('100000000000001@lid', true, false, true)
        ],
        contacts: [
          contact('111@c.us', 'Alex Ramos'),
          contact('222@c.us', 'Bea Costa'),
          contact('333@c.us', 'Chris Owner'),
          contact('444@c.us', 'Contact Only')
        ]
      }
    );

    expect(options).toEqual([
      { value: '111@c.us', label: 'Alex Ramos / 111@c.us / member' }
    ]);
  });

  it('shows only contact-only rows for member add controls', () => {
    const options = memberOptionsForNativeControl(
      {
        id: 'group.members.add',
        mutationKind: 'members',
        memberOptionRules: [{ path: '', eligibility: 'known-non-participants' }]
      },
      {
        participants: [
          participant('111@c.us', false, false)
        ],
        contacts: [
          contact('111@c.us', 'Alex Ramos'),
          contact('333@c.us', 'Contact Only')
        ]
      }
    );

    expect(options).toEqual([
      { value: '333@c.us', label: 'Contact Only / 333@c.us / known contact' }
    ]);
  });

  it('shows only existing non-bot participants for member removal controls', () => {
    const options = memberOptionsForNativeControl(
      {
        id: 'group.members.remove',
        mutationKind: 'members',
        memberOptionRules: [{ path: '', eligibility: 'participants' }]
      },
      {
        participants: [
          participant('111@c.us', false, false),
          participant('222@c.us', true, false),
          participant('100000000000001@lid', true, false, true)
        ],
        contacts: [
          contact('111@c.us', 'Alex Ramos'),
          contact('333@c.us', 'Contact Only')
        ]
      }
    );

    expect(options).toEqual([
      { value: '222@c.us', label: '222@c.us / admin' },
      { value: '111@c.us', label: 'Alex Ramos / 111@c.us / member' }
    ]);
  });

  it('shows only regular admins for admin dismiss controls', () => {
    const options = memberOptionsForNativeControl(
      {
        id: 'group.admins.dismiss',
        mutationKind: 'members',
        memberOptionRules: [{ path: '', eligibility: 'admin-participants' }]
      },
      {
        participants: [
          participant('111@c.us', false, false),
          participant('222@c.us', true, false),
          participant('333@c.us', true, true),
          participant('100000000000001@lid', true, false, true)
        ],
        contacts: [
          contact('222@c.us', 'Bea Costa'),
          contact('333@c.us', 'Chris Owner')
        ]
      }
    );

    expect(options).toEqual([
      { value: '222@c.us', label: 'Bea Costa / 222@c.us / admin' }
    ]);
  });

  it('switches builder participant options from the selected operation', () => {
    const control = {
      id: 'community.generalChat.admins',
      mutationKind: 'members',
      memberOptionRules: [
        { path: 'participantWids', eligibility: 'non-admin-participants' as const },
        { path: 'participantWids', eligibility: 'non-admin-participants' as const, when: { path: 'operation', equals: 'promote' } },
        { path: 'participantWids', eligibility: 'admin-participants' as const, when: { path: 'operation', equals: 'dismiss' } }
      ]
    };
    const live = {
      participants: [
        participant('111@c.us', false, false),
        participant('222@c.us', true, false)
      ],
      contacts: [
        contact('111@c.us', 'Alex Ramos'),
        contact('222@c.us', 'Bea Costa')
      ]
    };

    expect(memberOptionsForNativeControl(control, live, { operation: 'promote' }, 'participantWids')).toEqual([
      { value: '111@c.us', label: 'Alex Ramos / 111@c.us / member' }
    ]);
    expect(memberOptionsForNativeControl(control, live, { operation: 'dismiss' }, 'participantWids')).toEqual([
      { value: '222@c.us', label: 'Bea Costa / 222@c.us / admin' }
    ]);
  });

  it('keeps only members eligible across every bulk target', () => {
    const options = memberOptionsForNativeControl(
      {
        id: 'group.admins.promote',
        mutationKind: 'members',
        memberOptionRules: [{ path: '', eligibility: 'non-admin-participants' }]
      },
      [
        {
          status: { chatId: 'one@g.us', displayName: 'One' },
          participants: [
            participant('111@c.us', false, false),
            participant('222@c.us', false, false),
            participant('333@c.us', false, false)
          ]
        },
        {
          status: { chatId: 'two@g.us', displayName: 'Two' },
          participants: [
            participant('111@c.us', false, false),
            participant('222@c.us', true, false)
          ]
        }
      ]
    );

    expect(options).toEqual([
      { value: '111@c.us', label: '111@c.us / One: member, Two: member' }
    ]);
  });

  it('intersects bulk participants by stable identity across PN and LID aliases', () => {
    const options = memberOptionsForNativeControl(
      {
        id: 'group.admins.promote',
        mutationKind: 'members',
        memberOptionRules: [{ path: '', eligibility: 'non-admin-participants' }]
      },
      [
        {
          status: { chatId: 'one@g.us', displayName: 'One' },
          participants: [
            participant('351911111111@c.us', false, false, false, undefined, 'identity:alex')
          ],
          contacts: [contact('351911111111@c.us', 'Alex Ramos', 'identity:alex')]
        },
        {
          status: { chatId: 'two@g.us', displayName: 'Two' },
          participants: [
            participant('100000000000001@lid', false, false, false, undefined, 'identity:alex')
          ],
          contacts: [contact('100000000000001@lid', 'Alex Ramos', 'identity:alex')]
        }
      ]
    );

    expect(options).toEqual([{
      value: '351911111111@c.us',
      label: 'Alex Ramos / 351911111111@c.us / One: member, Two: member'
    }]);
  });

  it('does not offer a contact alias for a stable identity already in the group', () => {
    const options = memberOptionsForNativeControl(
      {
        id: 'group.members.add',
        mutationKind: 'members',
        memberOptionRules: [{ path: '', eligibility: 'known-non-participants' }]
      },
      {
        participants: [
          participant('100000000000001@lid', false, false, false, undefined, 'identity:alex')
        ],
        contacts: [
          contact('351911111111@c.us', 'Alex Ramos', 'identity:alex'),
          contact('351922222222@c.us', 'Bea Costa', 'identity:bea')
        ]
      }
    );

    expect(options).toEqual([{
      value: '351922222222@c.us',
      label: 'Bea Costa / 351922222222@c.us / known contact'
    }]);
  });

  it('does not duplicate the WID when no readable name is available', () => {
    const options = memberOptionsForNativeControl(
      {
        id: 'group.admins.promote',
        mutationKind: 'members',
        memberOptionRules: [{ path: '', eligibility: 'non-admin-participants' }]
      },
      {
        participants: [
          participant('111@c.us', false, false)
        ],
        contacts: [
          contact('111@c.us', '111@c.us')
        ]
      }
    );

    expect(options).toEqual([
      { value: '111@c.us', label: '111@c.us / member' }
    ]);
  });

  it('excludes an explicit bot participant without comparing its LID to the bot phone WID', () => {
    const options = memberOptionsForNativeControl(
      {
        id: 'group.members.remove',
        mutationKind: 'members',
        memberOptionRules: [{ path: '', eligibility: 'participants' }]
      },
      {
        participants: [
          participant('100000000000001@lid', true, false, true),
          participant('351911111111@c.us', false, false)
        ]
      }
    );

    expect(options).toEqual([
      { value: '351911111111@c.us', label: '351911111111@c.us / member' }
    ]);
  });

  it('has no raw-WID bot inference path in the member selector', () => {
    const source = readFileSync(
      'src/platform/operatorConsole/client/src/pages/groups/memberOptions.ts',
      'utf8'
    );

    expect(source).toContain('participant.isBot');
    expect(source).not.toContain('botWid');
  });

  it('uses contact names in the visible members list fallback', () => {
    expect(memberDisplayName(
      { wid: '100000000000001@lid', identityId: 'identity:alex' },
      [contact('111@c.us', 'Alex Ramos', 'identity:alex')]
    )).toBe('Alex Ramos');
  });
});

function participant(
  wid: string,
  isAdmin: boolean,
  isSuperAdmin: boolean,
  isBot = false,
  displayName?: string,
  identityId?: string
) {
  return {
    wid,
    identityId: identityId ?? (isBot ? 'identity:bot' : `identity:${wid}`),
    isBot,
    isAdmin,
    isSuperAdmin,
    ...(displayName ? { displayName } : {})
  };
}

function contact(wid: string, displayName?: string, identityId = `identity:${wid}`) {
  return {
    wid,
    identityId,
    ...(displayName ? { displayName } : {})
  };
}
