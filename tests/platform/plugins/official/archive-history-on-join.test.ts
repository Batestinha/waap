import { describe, expect, it, vi } from 'vitest';
import type { PluginAction } from '../../../../src/platform/pluginRuntime/runtime/pluginActionTypes';
import type { PluginParticipantChangeEvent } from '../../../../src/platform/pluginRuntime/types';
import { MemoryPluginEphemeralStore } from '../../../../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import { createArchiveHistoryOnJoinHooks } from '../../../../src/plugins/official/archive-history-on-join/hooks';
import { archiveHistoryOnJoinManifest } from '../../../../src/plugins/official/archive-history-on-join/manifest';
import { parseArchiveHistoryOnJoinConfig } from '../../../../src/plugins/official/archive-history-on-join/config';
import { runtimeContext } from './testUtils';

describe('official.archive-history-on-join', () => {
  it('defaults policy preparation on without enabling delivery', () => {
    expect(parseArchiveHistoryOnJoinConfig({})).toMatchObject({
      enabled: false,
      ensureArchivePolicy: true,
      sendOnJoin: true,
      sendOnAdd: true,
      sendOnApproval: true
    });
  });

  it('does nothing when disabled', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument());
    const hooks = createArchiveHistoryOnJoinHooks(runtimeContext({
      pluginId: archiveHistoryOnJoinManifest.pluginId,
      manifest: archiveHistoryOnJoinManifest,
      config: { enabled: false },
      exportChatArchive
    }));

    await expect(hooks.onParticipantChange?.(participantEvent())).resolves.toBeUndefined();
    expect(exportChatArchive).not.toHaveBeenCalled();
  });

  it('ignores membership requests before admission', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument());
    const hooks = createArchiveHistoryOnJoinHooks(runtimeContext({
      pluginId: archiveHistoryOnJoinManifest.pluginId,
      manifest: archiveHistoryOnJoinManifest,
      config: { enabled: true },
      exportChatArchive
    }));

    await expect(hooks.onParticipantChange?.(participantEvent({ action: 'membership_request' }))).resolves.toBeUndefined();
    expect(exportChatArchive).not.toHaveBeenCalled();
  });

  it('sends existing archive documents privately on direct join', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument({
      filename: 'launch-group-archive.html',
      messageCount: 12
    }));
    const hooks = createArchiveHistoryOnJoinHooks(runtimeContext({
      pluginId: archiveHistoryOnJoinManifest.pluginId,
      manifest: archiveHistoryOnJoinManifest,
      config: { enabled: true, introText: 'Catch up here.' },
      exportChatArchive
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent({ action: 'join' })));

    expect(exportChatArchive).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      actorWid: 'new@c.us',
      chatId: 'group@g.us',
      format: 'html',
      skipAuthorization: true
    });
    expect(actions).toEqual([
      { type: 'message.sendText', chatId: 'new@c.us', text: 'Catch up here.' },
      {
        type: 'message.sendDocument',
        chatId: 'new@c.us',
        file: {
          filename: 'launch-group-archive.html',
          mimeType: 'text/html; charset=utf-8',
          buffer: Buffer.from('<html>archive</html>')
        }
      },
      expect.objectContaining({
        type: 'audit.record',
        action: 'archive-history-on-join.sent',
        metadataJson: expect.objectContaining({ messageCount: 12 })
      })
    ]);
  });

  it('sends on approved membership requests without sending on request events', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument());
    const hooks = createArchiveHistoryOnJoinHooks(runtimeContext({
      pluginId: archiveHistoryOnJoinManifest.pluginId,
      manifest: archiveHistoryOnJoinManifest,
      config: { enabled: true, introText: '' },
      exportChatArchive
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent({ action: 'membership_approved' })));

    expect(actions.map((action) => action.type)).toEqual(['message.sendDocument', 'audit.record']);
    expect(exportChatArchive).toHaveBeenCalledTimes(1);
  });

  it('honors per-action toggles', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument());
    const hooks = createArchiveHistoryOnJoinHooks(runtimeContext({
      pluginId: archiveHistoryOnJoinManifest.pluginId,
      manifest: archiveHistoryOnJoinManifest,
      config: { enabled: true, sendOnAdd: false },
      exportChatArchive
    }));

    await expect(hooks.onParticipantChange?.(participantEvent({ action: 'add' }))).resolves.toBeUndefined();
    expect(exportChatArchive).not.toHaveBeenCalled();
  });

  it('skips empty archives', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument({ messageCount: 0 }));
    const hooks = createArchiveHistoryOnJoinHooks(runtimeContext({
      pluginId: archiveHistoryOnJoinManifest.pluginId,
      manifest: archiveHistoryOnJoinManifest,
      config: { enabled: true },
      exportChatArchive
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent()));

    expect(actions).toEqual([expect.objectContaining({
      type: 'audit.record',
      action: 'archive-history-on-join.skipped',
      metadataJson: expect.objectContaining({
        reason: 'empty-archive',
        messageCount: 0,
        recommendation: 'prepare-history'
      })
    })]);
  });

  it('sends archive documents without applying a plugin size ceiling', async () => {
    const buffer = Buffer.from('<html>large</html>');
    const exportChatArchive = vi.fn(async () => archiveDocument({ buffer }));
    const hooks = createArchiveHistoryOnJoinHooks(runtimeContext({
      pluginId: archiveHistoryOnJoinManifest.pluginId,
      manifest: archiveHistoryOnJoinManifest,
      config: { enabled: true, introText: '' },
      exportChatArchive
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent()));

    expect(actions).toEqual([
      expect.objectContaining({
        type: 'message.sendDocument',
        file: expect.objectContaining({ buffer })
      }),
      expect.objectContaining({
        type: 'audit.record',
        action: 'archive-history-on-join.sent',
        metadataJson: expect.objectContaining({ sizeBytes: buffer.length })
      })
    ]);
  });

  it('dedupes duplicate participant events for the same user and group', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument());
    const ephemeralStore = new MemoryPluginEphemeralStore(archiveHistoryOnJoinManifest.pluginId);
    const hooks = createArchiveHistoryOnJoinHooks(runtimeContext({
      pluginId: archiveHistoryOnJoinManifest.pluginId,
      manifest: archiveHistoryOnJoinManifest,
      config: { enabled: true, introText: '' },
      ephemeralStore,
      exportChatArchive
    }));
    const event = participantEvent();

    const first = await hookActions(hooks.onParticipantChange?.(event));
    const second = await hookActions(hooks.onParticipantChange?.(event));

    expect(first.some((action) => action.type === 'message.sendDocument')).toBe(true);
    expect(second).toEqual([expect.objectContaining({
      action: 'archive-history-on-join.skipped',
      metadataJson: expect.objectContaining({ reason: 'duplicate-event' })
    })]);
    expect(exportChatArchive).toHaveBeenCalledTimes(1);
  });

  it('allows retry after export failure', async () => {
    const exportChatArchive = vi.fn()
      .mockRejectedValueOnce(new Error('export failed'))
      .mockResolvedValueOnce(archiveDocument());
    const ephemeralStore = new MemoryPluginEphemeralStore(archiveHistoryOnJoinManifest.pluginId);
    const hooks = createArchiveHistoryOnJoinHooks(runtimeContext({
      pluginId: archiveHistoryOnJoinManifest.pluginId,
      manifest: archiveHistoryOnJoinManifest,
      config: { enabled: true, introText: '' },
      ephemeralStore,
      exportChatArchive
    }));
    const event = participantEvent();

    const first = await hookActions(hooks.onParticipantChange?.(event));
    const second = await hookActions(hooks.onParticipantChange?.(event));

    expect(first).toEqual([expect.objectContaining({
      action: 'archive-history-on-join.failed',
      metadataJson: { reason: 'export failed' }
    })]);
    expect(second.some((action) => action.type === 'message.sendDocument')).toBe(true);
    expect(exportChatArchive).toHaveBeenCalledTimes(2);
  });
});

async function hookActions(value: Promise<PluginAction[] | void> | PluginAction[] | void): Promise<PluginAction[]> {
  return (await value) ?? [];
}

function participantEvent(overrides: Partial<PluginParticipantChangeEvent> = {}): PluginParticipantChangeEvent {
  return {
    pluginId: archiveHistoryOnJoinManifest.pluginId,
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'group@g.us',
    managementMode: 'MANAGE',
    receivedAt: new Date('2026-07-07T10:00:00.000Z'),
    eventId: 'join-1',
    chatId: 'group@g.us',
    affectedWids: ['new@c.us'],
    action: 'join',
    ...overrides
  };
}

function archiveDocument(overrides: Partial<{
  filename: string;
  mimeType: string;
  buffer: Buffer;
  messageCount: number;
  chatTitle: string;
}> = {}) {
  return {
    filename: overrides.filename ?? 'group-archive.html',
    mimeType: overrides.mimeType ?? 'text/html; charset=utf-8',
    buffer: overrides.buffer ?? Buffer.from('<html>archive</html>'),
    messageCount: overrides.messageCount ?? 3,
    chatTitle: overrides.chatTitle ?? 'Group',
    format: 'html' as const
  };
}
