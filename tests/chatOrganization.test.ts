import { afterEach, describe, expect, it, vi } from 'vitest';
import { mergeChatOrganization, missingChatOrganization } from '../src/platform/chatState/chatOrganizationStore';
import { ChatStateStore } from '../src/platform/chatState/chatStateStore';
import type { ChatOrganizationAction, ChatOrganizationSnapshot } from '../src/platform/transport/chatStateEvents';
import { currentPaceTier, resolvePaceRule } from '../src/platform/transport/paceGate';
import { TransportRateLimitError } from '../src/platform/transport/transportErrors';
import { CHAT_ORGANIZATION_SEED_DELAY, createChatOrganizationSeed } from '../src/runtime/accountRuntime/chatOrganizationSeed';

const chatId = '123@g.us';
const favorite = (at: number, chats: string[] = [chatId]): ChatOrganizationAction => ({ kind: 'favorites', at, chats });
const member = (at: number, member: boolean): ChatOrganizationAction => ({ kind: 'membership', at, member, id: '17', chatId });
const snapshot = (version: string, startedAt: number, actions: ChatOrganizationAction[]): ChatOrganizationSnapshot => ({
  collection: 'lists', version, startedAt, actions
});

describe('stored WhatsApp organization', () => {
  it('keeps the newest favorite replacement and retains a known empty collection', () => {
    const empty = mergeChatOrganization({ actions: [favorite(11)] }, [favorite(13, [])])!;
    expect(empty.actions).toEqual([favorite(13, [])]);
    expect(mergeChatOrganization(empty, [favorite(12)])).toBeUndefined();
  });

  it('orders live changes per entry and rejects stale snapshots and omitted old labels', () => {
    const label = { kind: 'list', at: 7, id: '17', name: 'Trips' } as const;
    const original = mergeChatOrganization({ actions: [member(13, false)] }, snapshot('10', 10, [label, member(8, true)]))!;
    expect(original.actions).toEqual([member(13, false), label]);
    expect(mergeChatOrganization(original, [member(12, true)])).toBeUndefined();
    expect(mergeChatOrganization(original, snapshot('9', 20, []))).toBeUndefined();
    const next = mergeChatOrganization(original, snapshot('11', 19, []))!;
    expect(next.actions).toEqual([]);
    expect(mergeChatOrganization(next, [label, member(12, true)])).toBeUndefined();
    expect(mergeChatOrganization(next, [{ ...label, at: 20 }])?.actions).toEqual([{ ...label, at: 20 }]);
  });

  it('writes and hints once per changed batch, and recognizes known collections after a restart', async () => {
    const persisted = new Map<string, unknown>();
    let selectedCollection: string;
    const tx = {
      $queryRaw: vi.fn(async (parts: TemplateStringsArray, value: string, collection?: string) => {
        if (parts[0]?.includes('pg_advisory_xact_lock')) return [];
        selectedCollection = collection!;
        const state = persisted.get(selectedCollection);
        return state ? [{ state }] : [];
      }),
      $executeRaw: vi.fn(async (_parts: TemplateStringsArray, _binding: string, collection: string, json: string) => {
        persisted.set(collection, JSON.parse(json));
      })
    };
    const db = {
      $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(tx),
      $queryRaw: async () => [...persisted].map(([collection, state]) => ({ runtimeBindingId: 'one', collection, state }))
    } as never;
    const publish = vi.fn();
    const store = new ChatStateStore(db, 'one', { publish });
    await store.onOrganization([favorite(1), favorite(3, []), favorite(2)]);
    expect(tx.$executeRaw).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledOnce();
    await new ChatStateStore(db, 'one', { publish }).onOrganization([favorite(2)]);
    expect(publish).toHaveBeenCalledOnce();
    expect(await missingChatOrganization(db, 'one')).toEqual(['lists']);
    await store.onOrganization([member(5, true)]);
    expect(await missingChatOrganization(db, 'one')).toEqual(['lists']);
    await store.onOrganization(snapshot('7', 7, [member(5, true)]));
    expect(await missingChatOrganization(db, 'one')).toEqual(['lists']);
    await store.onOrganization({ ...snapshot('7', 8, [
      member(5, true), { kind: 'list', id: '17', at: 5, name: null, businessLabel: { name: 'Paid', color: 2 } }
    ]), businessLabels: true });
    expect(await missingChatOrganization(db, 'one')).toEqual([]);
  });
});

describe('startup organization read', () => {
  afterEach(() => vi.useRealTimers());

  it('waits after readiness, reads only missing collections at background lookup pace, and does not retry failures', async () => {
    vi.useFakeTimers();
    const operateNativeChatSettings = vi.fn(async () => {
      expect(currentPaceTier()).toBe('background');
      throw new Error('unavailable');
    });
    const onError = vi.fn();
    const missing = vi.fn(async () => ['lists'] as const);
    const seed = createChatOrganizationSeed({ missing: async () => [...await missing()], transport: { operateNativeChatSettings }, isReady: () => true, onError });
    seed.ready('123@c.us');
    seed.ready('123@c.us');
    await vi.advanceTimersByTimeAsync(CHAT_ORGANIZATION_SEED_DELAY - 1);
    expect(operateNativeChatSettings).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    seed.ready('123@c.us');
    await vi.advanceTimersByTimeAsync(CHAT_ORGANIZATION_SEED_DELAY);
    expect(missing).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
    expect(operateNativeChatSettings).toHaveBeenCalledExactlyOnceWith('123@c.us', { kind: 'chat-lists' });
    expect(resolvePaceRule('operateNativeChatSettings', ['123@c.us', { kind: 'chat-lists' }]))
      .toEqual({ lane: 'governed', paceClass: 'lookup' });
  });

  it('stops after the first collection hits a rate limit', async () => {
    vi.useFakeTimers();
    const operateNativeChatSettings = vi.fn().mockRejectedValue(new TransportRateLimitError({
      providerId: 'whatsmeow', method: 'operateNativeChatSettings', source: 'provider', outcome: 'not_attempted'
    }));
    const seed = createChatOrganizationSeed({ missing: async () => ['favorites', 'lists'],
      transport: { operateNativeChatSettings }, isReady: () => true, onError: vi.fn() });
    seed.ready('123@c.us');
    await vi.advanceTimersByTimeAsync(CHAT_ORGANIZATION_SEED_DELAY);
    expect(operateNativeChatSettings).toHaveBeenCalledExactlyOnceWith('123@c.us', { kind: 'chat-favorites' });
  });
});
