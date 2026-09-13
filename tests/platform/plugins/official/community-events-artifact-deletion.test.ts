import { describe, expect, it, vi } from 'vitest';
import type { PluginDatabase } from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import { deleteEventArtifacts } from '../../../../.cache/official-plugin-tests/community-events/src/eventArtifactDeletion';

describe('community events artifact deletion', () => {
  it('limits replacement cleanup to the captured artifact ids in the event scope', async () => {
    const run = vi.fn().mockReturnValue({ changes: 1, lastInsertRowid: 0 });
    const db = {
      all: vi.fn().mockReturnValue([
        artifactRow({ id: 'old-poll', messageId: 'poll-message' }),
        artifactRow({ id: 'old-hint', messageId: 'hint-message', kind: 'calendar_hint' }),
        artifactRow({ id: 'other-scope', messageId: 'other-message', scopeId: 'scope-2' })
      ]),
      run
    } as unknown as PluginDatabase;
    const deleteMessage = vi.fn().mockResolvedValue(undefined);

    const result = await deleteEventArtifacts({
      db,
      event: { id: 'event-1', scopeId: 'scope-1' },
      deleteMessage,
      artifactIds: ['old-hint', 'other-scope']
    });

    expect(result).toMatchObject({
      requested: true,
      attempted: 1,
      deleted: [{ id: 'old-hint', kind: 'calendar_hint', messageId: 'hint-message' }],
      failed: []
    });
    expect(deleteMessage).toHaveBeenCalledOnce();
    expect(deleteMessage).toHaveBeenCalledWith('hint-message');
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]?.at(-1)).toBe('old-hint');
  });

  it('treats an empty captured-id list as an intentional no-op', async () => {
    const db = {
      all: vi.fn().mockReturnValue([
        artifactRow({ id: 'old-poll', messageId: 'poll-message' })
      ])
    } as unknown as PluginDatabase;
    const deleteMessage = vi.fn().mockResolvedValue(undefined);

    await expect(deleteEventArtifacts({
      db,
      event: { id: 'event-1', scopeId: 'scope-1' },
      deleteMessage,
      artifactIds: []
    })).resolves.toMatchObject({ attempted: 0, deleted: [], failed: [] });
    expect(deleteMessage).not.toHaveBeenCalled();
  });
});

function artifactRow(input: {
  id: string;
  messageId: string;
  kind?: 'poll' | 'calendar_hint';
  scopeId?: string;
}) {
  return {
    id: input.id,
    event_id: 'event-1',
    scope_id: input.scopeId ?? 'scope-1',
    kind: input.kind ?? 'poll',
    delivery_key: 'initial',
    chat_id: 'announcements@g.us',
    message_id: input.messageId,
    created_at: '2026-08-14T00:00:00.000Z',
    deleted_at: null,
    delete_error: null
  };
}
