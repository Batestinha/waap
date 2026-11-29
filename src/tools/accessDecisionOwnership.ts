/**
 * Operator CLI for moving the chat archive read decision from host standing rules to a plugin.
 *
 *   node dist/src/tools/accessDecisionOwnership.js plan     --binding <id> --plugin <id>
 *   node dist/src/tools/accessDecisionOwnership.js shadow   --binding <id> --plugin <id> [--revision N]
 *   node dist/src/tools/accessDecisionOwnership.js summary  --binding <id> [--since ISO]
 *   node dist/src/tools/accessDecisionOwnership.js switch   --binding <id> --plugin <id> --revision N [--since ISO] [--allow-mismatches]
 *   node dist/src/tools/accessDecisionOwnership.js rollback --binding <id>
 *
 * Mutating steps print a receipt and take effect when the bot and worker restart.
 */
import { parseArgs } from 'node:util';
import { PrismaClient } from '@prisma/client';
import {
  accessShadowSummary,
  enterAccessShadow,
  planAccessOwnership,
  rollbackAccessOwnership,
  switchAccessToPlugin
} from '../platform/governance/access/accessOwnershipMigration';

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      binding: { type: 'string' },
      plugin: { type: 'string' },
      revision: { type: 'string' },
      since: { type: 'string' },
      'allow-mismatches': { type: 'boolean', default: false }
    }
  });
  const command = positionals[0];
  const binding = values.binding?.trim();
  if (!command || !binding) {
    throw new Error('Usage: accessDecisionOwnership <plan|shadow|summary|switch|rollback> --binding <runtimeBindingId> …');
  }
  const pluginId = values.plugin?.trim();
  const revision = values.revision ? Number.parseInt(values.revision, 10) : undefined;
  if (values.revision && !Number.isSafeInteger(revision)) throw new Error('--revision must be an integer runtime revision.');
  const since = values.since ? new Date(values.since) : undefined;
  if (since && Number.isNaN(since.getTime())) throw new Error('--since must be an ISO timestamp.');
  const requirePlugin = () => {
    if (!pluginId) throw new Error('--plugin is required for this step.');
    return pluginId;
  };
  const db = new PrismaClient();
  try {
    let result: unknown;
    switch (command) {
      case 'plan': result = await planAccessOwnership(db, binding, requirePlugin()); break;
      case 'shadow': result = await enterAccessShadow(db, { runtimeBindingId: binding, pluginId: requirePlugin(), revision }); break;
      case 'summary': result = await accessShadowSummary(db, binding, since); break;
      case 'switch':
        if (revision === undefined) throw new Error('--revision is required: record the runtime revision the switch belongs to.');
        result = await switchAccessToPlugin(db, { runtimeBindingId: binding, pluginId: requirePlugin(), revision,
          ...(since ? { shadowSince: since } : {}), allowMismatches: values['allow-mismatches'] === true });
        break;
      case 'rollback': result = await rollbackAccessOwnership(db, { runtimeBindingId: binding }); break;
      default: throw new Error(`Unknown step: ${command}`);
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    await db.$disconnect();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
