import { prisma } from '../db/prisma';
import { LOCAL_OPERATOR_CONSOLE_OWNER } from './authProvider';
import { assertContainerRuntime } from '../runtime/containerRuntime';
import { loadOperatorConsoleConfig } from './config';
import { OperatorConsoleOperationsService } from './operationsService';
import { parseMachineCommand } from './machineCommand';

async function main(): Promise<void> {
  assertContainerRuntime('Operator console machine command', 'docker exec operator-console');
  if (process.getuid?.() !== 62003) throw new Error('Machine commands require the operator-console runtime user.');
  const config = loadOperatorConsoleConfig({ repoRoot: process.cwd() });
  const command = parseMachineCommand(process.argv.slice(2));
  const operations = new OperatorConsoleOperationsService(prisma, undefined, undefined, {
    publicOrigin: config.publicOrigin,
    operatorConsoleOwnerUserId: config.ownerTopomareUserId,
    ...(config.authProvider === 'local' || config.authProvider === 'oidc' ? { operatorConsoleOwner: LOCAL_OPERATOR_CONSOLE_OWNER } : {})
  });
  const result = command.kind === 'plugin-update'
    ? await operations.machineUpdatePlugin(command)
    : await operations.machineConfigureAssistantAcknowledgement(command);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (require.main === module) {
  void main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }).finally(() => prisma.$disconnect());
}
