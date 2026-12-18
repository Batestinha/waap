import { loadCentralAppearanceToken } from '../integrations/centralAppearance';
import { OperatorAppearanceService } from './appearance';
import { OperatorWorkspaceOrderService } from './workspaceOrder';
import { CompanionRoutes } from './companionRoutes';
import { WhatsAppWebCompatibilityMonitor } from '../webCompatibility/monitor';
import { OperatorConsoleNotificationCenterService } from './notificationCenterService';
import { loadOperatorConsoleConfig } from './config';
import { createOperatorConsoleAuth } from './authFactory';
import { OperatorConsoleAccountRuntimeService } from './accountRuntimeService';
import { OperatorConsoleOperationsService } from './operationsService';
import { createOperatorConsoleServer } from './server';
import { createRedisChatEventSubscriber } from '../chatEvents/chatEvents';
import { startMemberArchiveSite } from './memberArchiveSiteStartup';
import { OperatorConsoleModuleRegistry } from './moduleRegistry';
import { createDefaultOperatorConsoleModules } from './defaultModules';
import { OperatorConsoleWhatsAppLinkService } from './whatsappLinkService';
import { OperatorConsoleWhatsAppWebSessionService } from './whatsappWebSessionService';
import { PrimaryDeviceRelinkSupervisor } from './primaryDeviceRelinkSupervisor';
import { PrimaryDeviceOnboardingService } from './primaryDeviceOnboarding';
import { PrimaryDeviceManagementService } from './primaryDeviceManagement';
import { IdentityChannel } from './primaryDeviceIdentities';
import { PrimaryDeviceExits } from './primaryDeviceExits';
import type { WorkspaceLinker } from './primaryDeviceLinking';
import { PrimaryDeviceClient } from '../primaryDevice/client';
import { DovecoteClient } from '../dovecote/client';
import { DovecoteManagementService } from './dovecoteManagement';
import { PrismaAuditLogger } from '../audit/auditLog';
import { prisma } from '../db/prisma';
import { installPrivateProbeBundles } from '../transport/privateProbeBundles';
import { spawnSync } from 'node:child_process';
import { LOCAL_OPERATOR_CONSOLE_OWNER } from './authProvider';
import { loadConfig } from '../config/runtimeConfig';
import { warmConsolePluginSources } from './consolePluginSource';
import { assertContainerRuntime } from '../runtime/containerRuntime';

async function main(): Promise<void> {
  const repoRoot = process.cwd();
  assertContainerRuntime('Operator console', 'docker compose up operator-console');
  applyDatabaseMigrationsIfEnabled();
  const config = loadOperatorConsoleConfig({ repoRoot, env: process.env });
  const accountRuntimes = new OperatorConsoleAccountRuntimeService(config);
  const auth = await createOperatorConsoleAuth(config, prisma, (line) => {
    accountRuntimes.appendLauncherLog(line);
    console.log(line);
  });
  const restoredRuntimeEnvFiles = await accountRuntimes.restoreMissingRuntimeBindingEnvFiles();
  const reconciledRuntimeEnvFiles = await accountRuntimes.reconcileSharedRuntimeDeploymentEnvFiles();
  const whatsappLinks = new OperatorConsoleWhatsAppLinkService(config, accountRuntimes);
  const whatsappWeb = new OperatorConsoleWhatsAppWebSessionService(config);
  const recoveredLinks = await whatsappLinks.recoverOrphanedSessions();
  accountRuntimes.setSessionLinkActiveChecker((sessionId) => whatsappLinks.isSessionLinking(sessionId));
  const operations = new OperatorConsoleOperationsService(prisma, undefined, undefined, {
    runtimeBridgeTarget: (envFile) => accountRuntimes.runtimeBridgeTarget(envFile),
    publicOrigin: config.publicOrigin,
    operatorConsoleOwnerUserId: config.ownerTopomareUserId,
    ...(config.authProvider === 'local' || config.authProvider === 'oidc' ? { operatorConsoleOwner: LOCAL_OPERATOR_CONSOLE_OWNER } : {})
  });
  // Private-probe page code can be released on its own; see privateProbeBundles.ts.
  installPrivateProbeBundles(prisma);
  const compatibility = new WhatsAppWebCompatibilityMonitor(prisma, {
    probes: sessionId => operations.webCompatibilityProbeReport(sessionId),
    viewport: (sessionId, signal, checkIdleProbes, groupName) => whatsappWeb.checkTestViewport(sessionId, signal, checkIdleProbes, groupName)
  }, accountRuntimes);
  // The accounts' primary device (Waydroid) types pairing codes, connects accounts from their number and relinks them.
  const primaryDevice = PrimaryDeviceClient.fromEnv();
  // Dovecote, the phone-number platform that holds the bots' numbers (Batestinha/dovecote), when this install has it.
  const dovecoteClient = DovecoteClient.fromEnv();
  const registry = new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules({
    primaryDevice: Boolean(primaryDevice), dovecote: Boolean(dovecoteClient)
  }));
  const notifications = new OperatorConsoleNotificationCenterService({ accountRuntimes, operations });
  // The device also links the accounts' console WhatsApp Web workspaces: operators have no device to scan a QR with.
  // Separate identities and their exits: requests to silver-rabbit-net on the host, beside the device socket.
  const identityChannel = primaryDevice ? IdentityChannel.fromEnv() : null;
  const companionRoutes = identityChannel ? new CompanionRoutes(prisma, identityChannel) : null;
  companionRoutes?.start(line => accountRuntimes.appendLauncherLog(line));
  const linkWorkspace: WorkspaceLinker = (sessionId, enterCode, signal, options) => whatsappWeb.linkWorkspace(sessionId, enterCode, signal, options);
  const primaryDeviceOnboarding = primaryDevice
    ? new PrimaryDeviceOnboardingService({
      db: prisma,
      links: whatsappLinks,
      device: primaryDevice,
      // With the number's SIM on the card, WhatsApp's SMS code needs no person.
      dovecote: dovecoteClient,
      workspace: linkWorkspace,
      runtimes: accountRuntimes,
      // Separate identities (opt-in): requests to silver-rabbit-net on the host, beside the device socket.
      identities: identityChannel,
      audit: new PrismaAuditLogger(prisma),
      log: (line) => accountRuntimes.appendLauncherLog(line)
    })
    : null;
  const primaryDeviceManagement = primaryDevice && primaryDeviceOnboarding
    ? new PrimaryDeviceManagementService({
      db: prisma,
      device: primaryDevice,
      onboarding: primaryDeviceOnboarding,
      companions: companionRoutes,
      exits: identityChannel
        ? new PrimaryDeviceExits({ channel: identityChannel, audit: new PrismaAuditLogger(prisma), log: (line) => accountRuntimes.appendLauncherLog(line) })
        : null,
      audit: new PrismaAuditLogger(prisma),
      log: (line) => accountRuntimes.appendLauncherLog(line)
    })
    : null;
  const dovecote = dovecoteClient
    ? new DovecoteManagementService({
      dovecote: dovecoteClient,
      db: prisma,
      audit: new PrismaAuditLogger(prisma),
      log: (line) => accountRuntimes.appendLauncherLog(line)
    })
    : null;
  const proxyToken = await loadCentralAppearanceToken(config.authProvider);
  const appearance = new OperatorAppearanceService(prisma, {
    issuer: config.oidc?.issuer, centralSessionUrl: config.sessionProjectionUrl, proxyToken
  });
  const server = createOperatorConsoleServer({
    config, auth, accountRuntimes, operations, registry, appearance,
    workspaceOrder: new OperatorWorkspaceOrderService(prisma, { issuer: config.oidc?.issuer }), whatsappLinks, whatsappWeb, notifications, primaryDeviceOnboarding,
    primaryDevice: primaryDeviceManagement, dovecote, chatEvents: createRedisChatEventSubscriber(loadConfig().REDIS_URL)
  });

  await server.listen({ host: config.host, port: config.port });
  const refreshModels = () => operations.assistantAccounts.discoverExistingTierModels().catch(() => console.warn('AI model inventory refresh deferred.'));
  void refreshModels();
  const catalogTimer = setInterval(() => void refreshModels(), 3_600_000).unref();
  const memberSite = await startMemberArchiveSite({ repoRoot, accountRuntimes, log: (line) => accountRuntimes.appendLauncherLog(line) });
  compatibility.start();
  // Verify and load every installed plugin once in the background, so the first settings page after a release
  // reads them warm instead of hashing each plugin's artifact on the operator's request.
  setTimeout(() => {
    void warmConsolePluginSources(prisma, loadConfig()).then(async (count) => {
      accountRuntimes.appendLauncherLog(`[operator-console] Verified ${count} installed plugin package${count === 1 ? '' : 's'} for the console.`);
      // Settings pages with command-family pickers read the command inventory; build it once per bot up front.
      for (const binding of await prisma.runtimeBinding.findMany({ select: { id: true } })) {
        await operations.commandInventory({ runtimeBindingId: binding.id }).catch(() => undefined);
      }
    }).catch(() => undefined);
  }, 5_000).unref();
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
  // Providers that WhatsApp logs out are relinked through the accounts' primary device (when this install has one).
  const relinks = primaryDevice
    ? new PrimaryDeviceRelinkSupervisor({
      db: prisma,
      links: whatsappLinks,
      runtimes: accountRuntimes,
      device: primaryDevice,
      workspace: linkWorkspace,
      numberBusy: (number) => primaryDeviceOnboarding?.holds(number) ?? false,
      audit: new PrismaAuditLogger(prisma),
      log: (line) => accountRuntimes.appendLauncherLog(line)
    })
    : null;
  relinks?.start();
  // The sidecar's warnings (a WhatsApp code nobody here asked for, a number about to lapse) become audit rows: the bell.
  dovecote?.start();
  const recoveredNativeControlOperations = await operations.recoverNativeControlOperations();
  if (recoveredNativeControlOperations) {
    accountRuntimes.appendLauncherLog(
      `[operator-console] Resumed ${recoveredNativeControlOperations} interrupted native control operation${recoveredNativeControlOperations === 1 ? '' : 's'}.`
    );
  }
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    clearInterval(catalogTimer);
    companionRoutes?.stop();
    await relinks?.stop();
    dovecote?.stop();
    await compatibility.stop();
    await whatsappLinks.shutdown();
    await whatsappWeb.shutdown();
    await accountRuntimes.shutdown();
    auth.close?.();
    await memberSite?.close();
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

/**
 * Standalone installations apply pending database migrations when the console
 * starts (WABP_AUTO_MIGRATE=true in the base Compose file). Release-managed
 * deployments migrate in their own release step and leave it off.
 */
function applyDatabaseMigrationsIfEnabled(): void {
  if (process.env.WABP_AUTO_MIGRATE?.trim() !== 'true') return;
  console.log('[operator-console] Applying database migrations...');
  const result = spawnSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy', '--schema', 'prisma/schema.prisma'], {
    stdio: 'inherit',
    env: { ...process.env, XDG_CACHE_HOME: '/tmp/prisma-cache' },
    timeout: 10 * 60 * 1000
  });
  if (result.status !== 0) {
    throw new Error(`Database migration failed (exit ${result.status ?? result.signal ?? 'unknown'}); the console did not start.`);
  }
}
