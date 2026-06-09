import type { CommandRouter } from '../../router/commandRouter';
import type { PermissionManager } from '../permissionManager/permissionManager';
import type { TagManager } from './tagManager';

function parseKeyValue(raw: string): { key: string; value: string } | null {
  const index = raw.indexOf('=');
  if (index <= 0) {
    return null;
  }
  return { key: raw.slice(0, index), value: raw.slice(index + 1) };
}

export function registerTagCommands(input: {
  router: CommandRouter;
  tags: TagManager;
  permissions: PermissionManager;
}): void {
  const groupMember = {
    plane: 'group_operation' as const,
    interaction: 'group_same_chat' as const,
    requiredAccessPlane: 'group_member' as const,
    featureId: 'tags.core'
  };
  const groupAdmin = {
    ...groupMember,
    requiredAccessPlane: 'group_admin' as const
  };

  input.router.register('tag', 'list', {
    ...groupMember,
    help: {
      family: 'Tags',
      familyOrder: 120,
      order: 10,
      usage: '/tag list [@user]',
      description: 'List tags for yourself or another member.'
    }
  }, async ({ message, command, scopeId }) => {
    const targetWid = command.mentions[0] ?? command.args[0] ?? message.senderWid;
    const effectiveScopeId = scopeId ?? (await input.permissions.ensureGlobalScope(message.senderWid));
    const tags = await input.tags.list(targetWid, effectiveScopeId);
    return { handled: true, text: tags.length > 0 ? tags.join('\n') : 'No tags.' };
  });

  input.router.register('tag', 'assign', {
    ...groupAdmin,
    permission: 'tag.assign',
    help: {
      family: 'Tags',
      familyOrder: 120,
      order: 20,
      usage: '/tag assign @user key=value',
      description: 'Assign a tag to a member.'
    }
  }, async ({ message, command, scopeId }) => {
    const targetWid = command.mentions[0] ?? command.args[0];
    const kvArg = command.args.find((arg) => arg.includes('='));
    const kv = kvArg ? parseKeyValue(kvArg) : null;
    if (!targetWid || !kv) {
      return { handled: true, text: 'Usage: /tag assign @user key=value' };
    }
    const effectiveScopeId = scopeId ?? (await input.permissions.ensureGlobalScope(message.senderWid));
    await input.tags.assign({
      actorWid: message.senderWid,
      targetWid,
      scopeId: effectiveScopeId,
      key: kv.key,
      value: kv.value
    });
    return { handled: true, text: `Tag assigned: ${kv.key}=${kv.value}` };
  });

  input.router.register('tag', 'revoke', {
    ...groupAdmin,
    permission: 'tag.revoke',
    dangerous: true,
    help: {
      family: 'Tags',
      familyOrder: 120,
      order: 30,
      usage: '/tag revoke @user key',
      description: 'Remove a tag from a member.'
    }
  }, async ({ message, command, scopeId }) => {
    const targetWid = command.mentions[0] ?? command.args[0];
    const key = command.args.find((arg) => arg !== targetWid && !arg.includes('@'));
    if (!targetWid || !key) {
      return { handled: true, text: 'Usage: /tag revoke @user key' };
    }
    const effectiveScopeId = scopeId ?? (await input.permissions.ensureGlobalScope(message.senderWid));
    const count = await input.tags.revoke({
      actorWid: message.senderWid,
      targetWid,
      scopeId: effectiveScopeId,
      key
    });
    return { handled: true, text: `Revoked ${count} tag(s).` };
  });

  input.router.register('tag', 'search', {
    ...groupAdmin,
    help: {
      family: 'Tags',
      familyOrder: 120,
      order: 40,
      usage: '/tag search key=value',
      description: 'Find members with a matching tag.'
    }
  }, async ({ message, command, scopeId }) => {
    const kv = command.args[0] ? parseKeyValue(command.args[0]) : null;
    if (!kv) {
      return { handled: true, text: 'Usage: /tag search key=value' };
    }
    const effectiveScopeId = scopeId ?? (await input.permissions.ensureGlobalScope(message.senderWid));
    const rows = await input.tags.search(effectiveScopeId, kv.key, kv.value);
    return { handled: true, text: rows.length > 0 ? rows.join('\n') : 'No matching tags.' };
  });
}
