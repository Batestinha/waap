/**
 * Operator CLI for moving a host access decision from host standing rules to a plugin.
 * --decision chat-archive.read (default) | private-commands.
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
  requireDecision,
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
      decision: { type: 'string' },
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
  const decision = requireDecision(values.decision?.trim());
  const db = new PrismaClient();
  try {
    let result: unknown;
    switch (command) {
      case 'plan': result = await planAccessOwnership(db, binding, requirePlugin(), decision); break;
      case 'shadow': result = await enterAccessShadow(db, { runtimeBindingId: binding, pluginId: requirePlugin(), revision, decision }); break;
      case 'summary': result = await accessShadowSummary(db, binding, since, decision); break;
      case 'switch':
        if (revision === undefined) throw new Error('--revision is required: record the runtime revision the switch belongs to.');
        result = await switchAccessToPlugin(db, { runtimeBindingId: binding, pluginId: requirePlugin(), revision,
          ...(since ? { shadowSince: since } : {}), allowMismatches: values['allow-mismatches'] === true, decision });
        break;
      case 'rollback': result = await rollbackAccessOwnership(db, { runtimeBindingId: binding, decision }); break;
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
