import type { CommandRouter } from '../../router/commandRouter';
import type { TranslateFn } from '../i18n';
import type { ScopeDetail, ScopeManager, ScopeSummary, ScopeTree, ScopeTreeNode } from './scopeManager';

const MAX_TREE_LINES = 80;

export function registerScopeCommands(router: CommandRouter, scopes: ScopeManager): void {
  const admin = {
    plane: 'bot_admin' as const,
    interaction: 'private_same_chat' as const,
    requiredAccessPlane: 'bot_admin' as const,
    permission: 'permission.inspect',
    auditAction: 'scope.inspect',
    mutation: 'none' as const
  };

  router.register('scope', 'list', {
    ...admin,
    help: {
      familyKey: 'core.help.family.scopes',
      familyOrder: 52,
      order: 10,
      usage: '/scope list',
      descriptionKey: 'core.help.description.scopeList'
    }
  }, async ({ t }) => {
    const rows = await scopes.listScopes();
    return {
      handled: true,
      text: rows.length > 0 ? rows.map(formatScopeListRow).join('\n') : t('core.scope.empty')
    };
  });

  router.register('scope', 'show', {
    ...admin,
    help: {
      familyKey: 'core.help.family.scopes',
      familyOrder: 52,
      order: 20,
      usage: '/scope show scopeId',
      descriptionKey: 'core.help.description.scopeShow'
    }
  }, async ({ command, t }) => {
    const scopeId = command.args[0];
    if (!scopeId) {
      return { handled: true, text: t('core.scope.usageShow') };
    }
    const scope = await scopes.getScope(scopeId);
    if (!scope) {
      return { handled: true, text: t('core.scope.notFound', { scopeId }) };
    }
    return { handled: true, text: formatScopeDetail(scope) };
  });

  router.register('scope', 'tree', {
    ...admin,
    help: {
      familyKey: 'core.help.family.scopes',
      familyOrder: 52,
      order: 30,
      usage: '/scope tree [scopeId]',
      descriptionKey: 'core.help.description.scopeTree'
    }
  }, async ({ command, t }) => {
    const rootScopeId = command.args[0];
    const tree = await scopes.buildTree(rootScopeId);
    if (!tree) {
      return { handled: true, text: t('core.scope.notFound', { scopeId: rootScopeId ?? '' }) };
    }
    const rendered = formatScopeTree(tree);
    if (rendered.lines.length === 0) {
      return { handled: true, text: t('core.scope.empty') };
    }
    return {
      handled: true,
      text: rendered.truncated
        ? [...rendered.lines, t('core.scope.treeTruncated', { limit: MAX_TREE_LINES })].join('\n')
        : rendered.lines.join('\n')
    };
  });
}

function formatScopeListRow(scope: ScopeSummary): string {
  return [
    `${scope.id}`,
    `kind=${scope.kind}`,
    `name=${scope.name}`,
    `parent=${scope.parentName ? `${scope.parentName} (${scope.parentScopeId})` : scope.parentScopeId ?? 'none'}`,
    `groups=${scope.groupCount}`
  ].join(' ');
}

function formatScopeDetail(scope: ScopeDetail): string {
  return [
    `id=${scope.id}`,
    `name=${scope.name}`,
    `kind=${scope.kind}`,
    `parent=${scope.parentName ? `${scope.parentName} (${scope.parentScopeId})` : scope.parentScopeId ?? 'none'}`,
    `children=${scope.children.length > 0 ? scope.children.map((child) => `${child.name} (${child.id}, ${child.kind})`).join(', ') : 'none'}`,
    `groups=${scope.groups.length > 0 ? scope.groups.map((group) => `${group.displayName} (${group.chatId}, ${group.enrollmentStatus}, ${group.managementMode})`).join(', ') : 'none'}`,
    `createdAt=${scope.createdAt.toISOString()}`
  ].join('\n');
}

function formatScopeTree(tree: ScopeTree): { lines: string[]; truncated: boolean } {
  const lines: string[] = [];
  let truncated = false;

  for (const root of tree.roots) {
    appendNode(root, 0, lines, () => {
      truncated = true;
    });
    if (truncated) {
      break;
    }
  }

  return { lines, truncated };
}

function appendNode(
  node: ScopeTreeNode,
  depth: number,
  lines: string[],
  markTruncated: () => void
): void {
  if (lines.length >= MAX_TREE_LINES) {
    markTruncated();
    return;
  }
  const indent = '  '.repeat(depth);
  lines.push(`${indent}- ${node.name} (${node.id}) kind=${node.kind} groups=${node.groupCount}${node.cycle ? ' [cycle]' : ''}`);
  if (node.cycle) {
    return;
  }
  for (const child of node.children) {
    appendNode(child, depth + 1, lines, markTruncated);
  }
}
