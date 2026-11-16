import { describe, expect, it, vi } from 'vitest';
import { CommandRouter } from '../src/adminBot/router/commandRouter';

const metadata = {
  plane: 'group_operation' as const,
  interaction: 'either_same_chat' as const,
  invocation: 'either' as const,
  interactionPolicy: { kind: 'guided', conversationAudience: 'requester', resultAudience: 'requester' } as const,
  mutation: 'durable' as const,
  pluginId: 'official.workspace-connector',
  privateScopeAuthorization: 'handler' as const,
  auditAction: 'workspace-connector.invoke',
  help: {
    familyKey: 'official.workspace-connector.help.family',
    featureId: 'workspace-connector',
    descriptionKey: 'official.workspace-connector.help.command'
  }
};

describe('Workspace catalog alias routing', () => {
  it('replaces one catalog atomically while retaining the recovery namespace', () => {
    const router = new CommandRouter();
    router.register('workspace', '*', metadata, vi.fn());
    router.replaceNamespaceAliasesAtomically('official.workspace-connector', [
      { namespace: 'register', metadata, handler: vi.fn() },
      { namespace: 'gallery', metadata, handler: vi.fn() }
    ]);
    expect(router.listCommands().map(({ namespace }) => namespace)).toEqual([
      'workspace', 'register', 'gallery'
    ]);

    router.replaceNamespaceAliasesAtomically('official.workspace-connector', [
      { namespace: 'enroll', metadata, handler: vi.fn() }
    ]);
    expect(router.listCommands().map(({ namespace }) => namespace)).toEqual([
      'workspace', 'enroll'
    ]);
  });

  it('rejects malformed, reserved, duplicate, and conflicting catalogs without changing routes', () => {
    const router = new CommandRouter();
    router.register('workspace', '*', metadata, vi.fn());
    router.register('gallery', '*', metadata, vi.fn());
    router.replaceNamespaceAliasesAtomically('official.workspace-connector', [
      { namespace: 'register', metadata, handler: vi.fn() }
    ]);
    const before = router.listCommands();

    for (const aliases of [
      [{ namespace: 'Bad_alias', metadata, handler: vi.fn() }],
      [{ namespace: 'stop', metadata, handler: vi.fn() }],
      [
        { namespace: 'register', metadata, handler: vi.fn() },
        { namespace: 'register', metadata, handler: vi.fn() }
      ],
      [{ namespace: 'gallery', metadata, handler: vi.fn() }]
    ]) {
      expect(() => router.replaceNamespaceAliasesAtomically(
        'official.workspace-connector', aliases
      )).toThrow();
      expect(router.listCommands()).toEqual(before);
    }
  });
});
