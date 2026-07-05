import { describe, expect, it } from 'vitest';
import { memberDisplayName, memberOptionsForNativeControl } from '../src/platform/operatorConsole/client/src/pages/groups/memberOptions';

describe('operator-console member options', () => {
  it('uses contact names for participant-only admin controls without adding contact-only rows', () => {
    const options = memberOptionsForNativeControl(
      { id: 'group.admins.promote', mutationKind: 'members' },
      {
        participants: [
          { wid: '111@c.us', isAdmin: false, isSuperAdmin: false },
          { wid: '222@c.us', displayName: '222@c.us', isAdmin: false, isSuperAdmin: false }
        ],
        contacts: [
          { wid: '111@c.us', displayName: 'Alex Ramos' },
          { wid: '222@c.us', displayName: 'Bea Costa' },
          { wid: '333@c.us', displayName: 'Contact Only' }
        ]
      }
    );

    expect(options).toEqual([
      { value: '111@c.us', label: 'Alex Ramos / 111@c.us / member' },
      { value: '222@c.us', label: 'Bea Costa / 222@c.us / member' }
    ]);
  });

  it('keeps contact-only rows available for member add controls', () => {
    const options = memberOptionsForNativeControl(
      { id: 'group.members.add', mutationKind: 'members' },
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
      { value: '111@c.us', label: 'Alex Ramos / 111@c.us / member' },
      { value: '333@c.us', label: 'Contact Only / 333@c.us / known contact' }
    ]);
  });

  it('does not duplicate the WID when no readable name is available', () => {
    const options = memberOptionsForNativeControl(
      { id: 'group.admins.promote', mutationKind: 'members' },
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
