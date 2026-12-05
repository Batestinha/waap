import { describe, expect, it, vi } from 'vitest';
import type { GroupManager } from '../src/platform/governance/groups/groupManager';
import type { TransportAdapter } from '../src/platform/transport/transportTypes';
import { pluginWhatsAppAdministration } from '../src/platform/whatsappControls/groupAdministration';

const parent = '1@g.us';
const group = '2@g.us';
const child = '3@g.us';
const creator = '4@lid';
const suggestion = { communityJid: parent, childGroupJid: child, creatorJid: creator };
const request = { scopeId: 'settings', groupWid: group, actorIdentityId: 'moderator' };

function fixture() {
  const native = vi.fn(async (_chatId: string, operation: { kind: string }): Promise<unknown> => {
    if (operation.kind === 'reports') return { messageIds: ['report-1'] };
    if (operation.kind === 'past-members') return {
      windowDays: 60, items: [{ wid: creator, at: '2026-12-04T11:00:00Z', reason: 'LEFT' }]
    };
    return { status: 'ok' };
  });
  const role = vi.fn(async (_wid: string) => ({ botIsMember: true, botIsAdmin: true }));
  const metadata = vi.fn(async (wid: string) => ({
    chatId: wid, isCommunity: wid === parent, linkedParent: wid === group ? parent : undefined,
    source: 'whatsmeow.GetGroupInfo'
  }));
  const link = vi.fn(async () => {});
  const sync = vi.fn(async (_wid: string): Promise<{ linkedParentChatId?: string; isHidden?: boolean; metadataSource?: string } | null> => ({
    linkedParentChatId: parent, isHidden: true
  }));
  const listSuggestions = vi.fn(async () => [suggestion]);
  const approve = vi.fn(async () => ({ status: 'approved' }));
  const reject = vi.fn(async () => ({ status: 'rejected' }));
  const archive = vi.fn(async (wid: string, messageId: string) => wid === group && messageId === 'archived');
  const authorize = vi.fn(async (_request: unknown, _wid: string) => true);
  const canAttachChild = vi.fn(async () => true);
  const run = pluginWhatsAppAdministration({
    transport: {
      operateNativeGroupSettings: native, getGroupCapabilities: role, getGroupMetadataSnapshot: metadata,
      linkCommunityGroup: link, listCommunityGroupSuggestions: listSuggestions,
      operateCommunitySuggestions: approve, rejectCommunityGroupSuggestion: reject
    } as unknown as TransportAdapter,
    groups: { syncGroupCommunityMetadata: sync } as unknown as GroupManager,
    hasArchivedMessage: archive,
    authorize,
    canAttachChild
  });
  return { run, native, role, metadata, link, sync, listSuggestions, approve, reject, archive, authorize, canAttachChild };
}

describe('plugin WhatsApp administration', () => {
  it('uses the native reports and observed departure history and checks the quoted message in its own group', async () => {
    const f = fixture();
    expect(await f.run({ ...request, operation: { kind: 'reports' } })).toEqual({ kind: 'reports', messageIds: ['report-1'] });
    expect(await f.run({ ...request, operation: { kind: 'past-members' } })).toMatchObject({
      kind: 'past-members', windowDays: 60, items: [{ wid: creator, reason: 'LEFT' }]
    });
    await expect(f.run({ ...request, operation: { kind: 'report', messageId: 'different-chat' } })).rejects.toMatchObject({ statusCode: 400 });
    expect(f.native).toHaveBeenCalledTimes(2);
    expect(await f.run({ ...request, operation: { kind: 'report', messageId: 'archived' } })).toEqual({ kind: 'completed' });
    expect(f.archive).toHaveBeenCalledWith(group, 'archived');
    expect(f.native).toHaveBeenLastCalledWith(group, { kind: 'report', messageId: 'archived' });
  });

  it('requires live admin for the reports queue and verified privacy writes', async () => {
    const f = fixture();
    f.role.mockResolvedValueOnce({ botIsMember: true, botIsAdmin: false });
    await expect(f.run({ ...request, operation: { kind: 'reports' } })).rejects.toMatchObject({ statusCode: 403 });
    f.role.mockResolvedValueOnce({ botIsMember: true, botIsAdmin: false });
    const operation = { kind: 'advanced-chat-privacy', enabled: false } as const;
    await expect(f.run({ ...request, operation })).rejects.toMatchObject({ statusCode: 403 });
    expect(f.native).not.toHaveBeenCalled();
    expect(await f.run({ ...request, operation })).toEqual({ kind: 'completed' });
    expect(f.native).toHaveBeenCalledWith(group, operation);
  });

  it('requires coverage of the live parent and authorization for the existing group', async () => {
    const f = fixture();
    const operation = { kind: 'attach-group', childGroupWid: child, visibility: 'hidden' } as const;
    f.authorize.mockImplementation(async (_request, wid) => wid !== parent);
    await expect(f.run({ ...request, operation })).rejects.toMatchObject({ statusCode: 403 });
    f.authorize.mockResolvedValue(true);
    f.canAttachChild.mockResolvedValueOnce(false);
    await expect(f.run({ ...request, operation })).rejects.toMatchObject({ statusCode: 403 });
    expect(f.link).not.toHaveBeenCalled();
    expect(await f.run({ ...request, operation })).toEqual({ kind: 'completed' });
    expect(f.link).toHaveBeenCalledExactlyOnceWith(child, parent, [], [], { hidden: true });
  });

  it('preserves visible and hidden choices and retries readback without linking the same group again', async () => {
    const f = fixture();
    const operation = { kind: 'attach-group', childGroupWid: child, visibility: 'visible' } as const;
    f.sync.mockRejectedValueOnce(new Error('metadata unavailable'));
    expect(await f.run({ ...request, operation })).toEqual({ kind: 'unconfirmed' });
    f.metadata.mockImplementation(async (wid) => ({
      chatId: wid, linkedParent: wid === parent ? undefined : parent, isCommunity: wid === parent, source: 'whatsmeow.GetGroupInfo'
    }));
    f.sync.mockResolvedValueOnce({ linkedParentChatId: parent, metadataSource: 'whatsmeow.GetGroupInfo' });
    expect(await f.run({ ...request, operation })).toEqual({ kind: 'completed' });
    expect(f.link).toHaveBeenCalledExactlyOnceWith(child, parent, [], [], { hidden: false });
  });

  it('reviews only current suggestions in the selected community and reports an approval awaiting topology', async () => {
    const f = fixture();
    expect(await f.run({ ...request, operation: { kind: 'subgroup-suggestions' } })).toEqual({ kind: 'subgroup-suggestions', items: [suggestion] });
    const operation = { kind: 'decide-subgroup-suggestion', decision: 'approve', childGroupWid: child, creatorWid: creator } as const;
    expect(await f.run({ ...request, operation: { ...operation, creatorWid: '5@lid' } })).toEqual({ kind: 'already-absent' });
    expect(f.approve).not.toHaveBeenCalled();
    f.sync.mockResolvedValueOnce(null);
    expect(await f.run({ ...request, operation })).toEqual({ kind: 'unconfirmed' });
    expect(f.approve).toHaveBeenCalledWith(parent, group, { kind: 'approve', childGroupJid: child, creatorJid: creator });
    expect(await f.run({ ...request, operation: { ...operation, decision: 'reject' } })).toEqual({ kind: 'completed' });
    expect(f.reject).toHaveBeenCalledWith(suggestion, group);
  });
});
