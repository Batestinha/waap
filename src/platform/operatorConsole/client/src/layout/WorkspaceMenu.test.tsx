import { describe, expect, it } from 'vitest';
import { orderedWorkspaces } from './WorkspaceMenu';

const chats = { id: 'whatsapp', label: 'Chats', order: 10 };
const platform = { id: 'installation', label: 'Platform', order: 60 };
const bots = { id: 'bots', label: 'Bots', order: 20 };
const pages = [platform, bots, chats, platform];

describe('workspace order', () => {
  it('uses the earliest saved position of the merged fleet workspaces', () => {
    const fleet = { id: 'fleet', label: 'Fleet', order: 30 };
    expect(orderedWorkspaces([chats, fleet], ['accounts', 'whatsapp', 'bots'])).toEqual([fleet, chats]);
    expect(orderedWorkspaces([chats, fleet], ['whatsapp', 'bots', 'accounts'])).toEqual([chats, fleet]);
  });
  it('uses the manifest order once per workspace on first use and reset', () => {
    for (const empty of [null, [], 'invalid', {}, [false, 0]]) {
      expect(orderedWorkspaces(pages, empty)).toEqual([chats, bots, platform]);
    }
  });

  it('restores a preference by stable ID and ignores duplicate and unavailable workspaces', () => {
    expect(orderedWorkspaces(pages, ['installation', 'missing', 'bots', 'bots', 'whatsapp']))
      .toEqual([platform, bots, chats]);
  });

  it('includes new workspaces in default order after those the operator already arranged', () => {
    expect(orderedWorkspaces(pages, ['installation'])).toEqual([platform, chats, bots]);
  });
});
