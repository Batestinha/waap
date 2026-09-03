import { loadOperatorConsoleConfig } from './config';
import { OperatorConsoleAuth } from './auth';
import { OperatorConsoleAccountRuntimeService } from './accountRuntimeService';
import { OperatorConsoleOperationsService } from './operationsService';
import { createOperatorConsoleServer } from './server';
import { OperatorConsoleModuleRegistry } from './moduleRegistry';
import { createDefaultOperatorConsoleModules } from './defaultModules';
import { loadSelectedEnv } from './envFile';
import { TailscaleAccessService } from './tailscaleAccess';
import { OperatorConsoleWhatsAppLinkService } from './whatsappLinkService';
import { OperatorConsoleWhatsAppWebSessionService } from './whatsappWebSessionService';
import { prisma } from '../db/prisma';
import { assertContainerRuntime } from '../runtime/containerRuntime';

async function main(): Promise<void> {
  const repoRoot = process.cwd();
  loadSelectedEnv(repoRoot, process.env);
  assertContainerRuntime('Operator console', 'docker compose up operator-console');
  const config = loadOperatorConsoleConfig({ repoRoot, env: process.env });
  const auth = new OperatorConsoleAuth(config);
  const accountRuntimes = new OperatorConsoleAccountRuntimeService(config);
  const restoredRuntimeEnvFiles = await accountRuntimes.restoreMissingRuntimeBindingEnvFiles();
  const reconciledRuntimeEnvFiles = await accountRuntimes.reconcileSharedRuntimeDeploymentEnvFiles();
  const whatsappLinks = new OperatorConsoleWhatsAppLinkService(config, accountRuntimes);
  const whatsappWeb = new OperatorConsoleWhatsAppWebSessionService(config);
  const recoveredLinks = await whatsappLinks.recoverOrphanedSessions();
  accountRuntimes.setSessionLinkActiveChecker((sessionId) => whatsappLinks.isSessionLinking(sessionId));
  const operations = new OperatorConsoleOperationsService(prisma, undefined, undefined, {
    runtimeBridgeTarget: (envFile) => accountRuntimes.runtimeBridgeTarget(envFile),
    publicOrigin: config.publicOrigin,
    operatorConsoleOwnerUserId: config.ownerTopomareUserId
  });
  const registry = new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules());
  const tailscale = new TailscaleAccessService(config);
  const server = createOperatorConsoleServer({ config, auth, accountRuntimes, operations, registry, tailscale, whatsappLinks, whatsappWeb });

  await server.listen({ host: config.host, port: config.port });
  accountRuntimes.appendLauncherLog(`Operator console: ${config.publicOrigin}`);
  if (restoredRuntimeEnvFiles) {
    accountRuntimes.appendLauncherLog(`[operator-console] Restored ${restoredRuntimeEnvFiles} runtime binding env file${restoredRuntimeEnvFiles === 1 ? '' : 's'} from database.`);
  }
  if (reconciledRuntimeEnvFiles) {
    accountRuntimes.appendLauncherLog(`[operator-console] Reconciled shared deployment settings in ${reconciledRuntimeEnvFiles} runtime env file${reconciledRuntimeEnvFiles === 1 ? '' : 's'}.`);
  }
  if (recoveredLinks) {
    accountRuntimes.appendLauncherLog(`[operator-console] Recovered ${recoveredLinks} stale WhatsApp link session${recoveredLinks === 1 ? '' : 's'}.`);
  }
  console.log(`Operator console: ${config.publicOrigin}`);
  await accountRuntimes.startConfiguredRuntimesOnBoot();
  const recoveredNativeControlOperations = await operations.recoverNativeControlOperations();
  if (recoveredNativeControlOperations) {
    accountRuntimes.appendLauncherLog(
      `[operator-console] Resumed ${recoveredNativeControlOperations} interrupted native control operation${recoveredNativeControlOperations === 1 ? '' : 's'}.`
    );
  }
  const tailscaleBoot = await tailscale.startOnBootIfEnabled();
  if (tailscaleBoot.message) {
    accountRuntimes.appendLauncherLog(`[tailscale] ${tailscaleBoot.message}`);
  }
  if (config.remoteEnabled) {
    console.log(config.tailscaleOrigin
      ? `Remote mode is enabled for ${config.publicOrigin} with ${config.tailscaleOrigin} as its alternate.`
      : `Remote mode is enabled for canonical origin ${config.publicOrigin}.`);
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    await whatsappLinks.shutdown();
    await whatsappWeb.shutdown();
    await accountRuntimes.shutdown();
    await server.close();
    await prisma.$disconnect();
  };

  process.once('SIGINT', () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.once('SIGTERM', () => {
    void shutdown().finally(() => process.exit(0));
  });
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
