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
        botWid: 'bot@c.us',
        participants: [
          { wid: '111@c.us', isAdmin: false, isSuperAdmin: false },
          { wid: '222@c.us', displayName: '222@c.us', isAdmin: true, isSuperAdmin: false },
          { wid: '333@c.us', isAdmin: true, isSuperAdmin: true },
          { wid: 'bot@c.us', isAdmin: true, isSuperAdmin: false }
        ],
        contacts: [
          { wid: '111@c.us', displayName: 'Alex Ramos' },
          { wid: '222@c.us', displayName: 'Bea Costa' },
          { wid: '333@c.us', displayName: 'Chris Owner' },
          { wid: '444@c.us', displayName: 'Contact Only' }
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
          { wid: '111@c.us', isAdmin: false, isSuperAdmin: false }
        ],
        contacts: [
          { wid: '111@c.us', displayName: 'Alex Ramos' },
          { wid: '333@c.us', displayName: 'Contact Only' }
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
        botWid: 'bot@c.us',
        participants: [
          { wid: '111@c.us', isAdmin: false, isSuperAdmin: false },
          { wid: '222@c.us', isAdmin: true, isSuperAdmin: false },
          { wid: 'bot@c.us', isAdmin: true, isSuperAdmin: false }
        ],
        contacts: [
          { wid: '111@c.us', displayName: 'Alex Ramos' },
          { wid: '333@c.us', displayName: 'Contact Only' }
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
        botWid: 'bot@c.us',
        participants: [
          { wid: '111@c.us', isAdmin: false, isSuperAdmin: false },
          { wid: '222@c.us', isAdmin: true, isSuperAdmin: false },
          { wid: '333@c.us', isAdmin: true, isSuperAdmin: true },
          { wid: 'bot@c.us', isAdmin: true, isSuperAdmin: false }
        ],
        contacts: [
          { wid: '222@c.us', displayName: 'Bea Costa' },
          { wid: '333@c.us', displayName: 'Chris Owner' }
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
        { wid: '111@c.us', isAdmin: false, isSuperAdmin: false },
        { wid: '222@c.us', isAdmin: true, isSuperAdmin: false }
      ],
      contacts: [
        { wid: '111@c.us', displayName: 'Alex Ramos' },
        { wid: '222@c.us', displayName: 'Bea Costa' }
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
            { wid: '111@c.us', isAdmin: false, isSuperAdmin: false },
            { wid: '222@c.us', isAdmin: false, isSuperAdmin: false },
            { wid: '333@c.us', isAdmin: false, isSuperAdmin: false }
          ]
        },
        {
          status: { chatId: 'two@g.us', displayName: 'Two' },
          participants: [
            { wid: '111@c.us', isAdmin: false, isSuperAdmin: false },
            { wid: '222@c.us', isAdmin: true, isSuperAdmin: false }
          ]
        }
      ]
    );

    expect(options).toEqual([
      { value: '111@c.us', label: '111@c.us / One: member, Two: member' }
    ]);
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
          { wid: '111@c.us', isAdmin: false, isSuperAdmin: false }
        ],
        contacts: [
          { wid: '111@c.us', displayName: '111@c.us' }
        ]
      }
    );

    expect(options).toEqual([
      { value: '111@c.us', label: '111@c.us / member' }
    ]);
  });

  it('uses contact names in the visible members list fallback', () => {
    expect(memberDisplayName(
      { wid: '111@c.us' },
      [{ wid: '111@c.us', displayName: 'Alex Ramos' }]
    )).toBe('Alex Ramos');
  });
});
