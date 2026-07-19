import { loadOperatorConsoleConfig } from './config';
import { OperatorConsoleAuth } from './auth';
import { OperatorConsoleProfileService } from './profileService';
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
  const profiles = new OperatorConsoleProfileService(config);
  const restoredProfileEnvFiles = await profiles.restoreMissingRuntimeBindingEnvFiles();
  const whatsappLinks = new OperatorConsoleWhatsAppLinkService(config, profiles);
  const whatsappWeb = new OperatorConsoleWhatsAppWebSessionService(config);
  const recoveredLinks = await whatsappLinks.recoverOrphanedSessions();
  profiles.setSessionLinkActiveChecker((sessionId) => whatsappLinks.isSessionLinking(sessionId));
  const operations = new OperatorConsoleOperationsService(prisma, undefined, undefined, {
    runtimeBridgeTarget: (envFile) => profiles.runtimeBridgeTarget(envFile),
    publicOrigin: config.publicOrigin
  });
  const registry = new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules());
  const tailscale = new TailscaleAccessService(config);
  const server = createOperatorConsoleServer({ config, auth, profiles, operations, registry, tailscale, whatsappLinks, whatsappWeb });

  await server.listen({ host: config.host, port: config.port });
  const url = auth.loginUrl();
  profiles.appendLauncherLog(`Operator console: ${url}`);
  if (restoredProfileEnvFiles) {
    profiles.appendLauncherLog(`[operator-console] Restored ${restoredProfileEnvFiles} runtime binding env file${restoredProfileEnvFiles === 1 ? '' : 's'} from database.`);
  }
  if (recoveredLinks) {
    profiles.appendLauncherLog(`[operator-console] Recovered ${recoveredLinks} stale WhatsApp link session${recoveredLinks === 1 ? '' : 's'}.`);
  }
  console.log(`Operator console: ${url}`);
  await profiles.startConfiguredProfilesOnBoot();
  const tailscaleBoot = await tailscale.startOnBootIfEnabled();
  if (tailscaleBoot.message) {
    profiles.appendLauncherLog(`[tailscale] ${tailscaleBoot.message}`);
  }
  if (config.remoteEnabled) {
    console.log('Remote mode is enabled. Keep this bound to a private VPN/interface; do not expose it publicly.');
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    await whatsappLinks.shutdown();
    await whatsappWeb.shutdown();
    await profiles.shutdown();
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
