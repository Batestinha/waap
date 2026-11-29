/**
 * Operator CLI for moving community inheritance from the host to its plugin.
 *
 *   node dist/src/tools/topologyCoverageOwnership.js plan     --binding <id> --plugin <id>
 *   node dist/src/tools/topologyCoverageOwnership.js shadow   --binding <id> --plugin <id> [--revision N]
 *   node dist/src/tools/topologyCoverageOwnership.js summary  --binding <id> [--since ISO]
 *   node dist/src/tools/topologyCoverageOwnership.js switch   --binding <id> --plugin <id> --revision N [--since ISO]
 *   node dist/src/tools/topologyCoverageOwnership.js rollback --binding <id>
 *
 * Every mutating step prints a receipt and takes effect when the bot and worker
 * restart. `plan` and `summary` only read.
 */
import { parseArgs } from 'node:util';
import { PrismaClient } from '@prisma/client';
import {
  enterTopologyCoverageShadow,
  planTopologyCoverageMigration,
  rollbackTopologyCoverage,
  switchTopologyCoverageToPlugin,
  topologyCoverageShadowSummary
} from '../platform/governance/groups/topologyCoverageMigration';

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
    throw new Error('Usage: topologyCoverageOwnership <plan|shadow|summary|switch|rollback> --binding <runtimeBindingId> …');
  }
  const pluginId = values.plugin?.trim();
  const revision = values.revision ? Number.parseInt(values.revision, 10) : undefined;
  if (values.revision && !Number.isSafeInteger(revision)) {
    throw new Error('--revision must be an integer runtime revision.');
  }
  const since = values.since ? new Date(values.since) : undefined;
  if (since && Number.isNaN(since.getTime())) {
    throw new Error('--since must be an ISO timestamp.');
  }
  const requirePlugin = () => {
    if (!pluginId) {
      throw new Error('--plugin is required for this step.');
    }
    return pluginId;
  };

  const db = new PrismaClient();
  try {
    let result: unknown;
    switch (command) {
      case 'plan':
        result = await planTopologyCoverageMigration(db, binding, requirePlugin());
        break;
      case 'shadow':
        result = await enterTopologyCoverageShadow(db, { runtimeBindingId: binding, pluginId: requirePlugin(), revision });
        break;
      case 'summary':
        result = await topologyCoverageShadowSummary(db, binding, since);
        break;
      case 'switch':
        if (revision === undefined) {
          throw new Error('--revision is required: record the runtime revision the switch belongs to.');
        }
        result = await switchTopologyCoverageToPlugin(db, {
          runtimeBindingId: binding,
          pluginId: requirePlugin(),
          revision,
          ...(since ? { shadowSince: since } : {}),
          allowMismatches: values['allow-mismatches'] === true
        });
        break;
      case 'rollback':
        result = await rollbackTopologyCoverage(db, { runtimeBindingId: binding });
        break;
      default:
        throw new Error(`Unknown step: ${command}`);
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
