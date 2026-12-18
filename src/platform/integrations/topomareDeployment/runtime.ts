import { loadAccountDeployment, type AccountDeployment } from '../deploymentAdapter';
import { accountPolicy, botAccess } from '../accountDelivery';
import type { LoadedPluginRecord } from '../../pluginRuntime/manager/pluginRuntimeLoader';
import type { PrismaClient } from '@prisma/client';
import type { AppConfig } from '../../config/runtimeConfig';
import type { DeploymentIntegration, DeploymentIntegrationPreparation } from '../deploymentIntegration';
import { configuredRegistrationScopes } from '../topomareBrowserRegistration/scopes';
import { TopomareBrowserRegistrationService } from '../topomareBrowserRegistration/service';
import { piwigoGalleryCallbackOidcConfigFromAppConfig } from '../piwigoGalleryCallback/config';
import { PrismaPiwigoGalleryCallbackReceiptStore } from '../piwigoGalleryCallback/receiptStore';
import { PiwigoGalleryCallbackService } from '../piwigoGalleryCallback/service';
import { PiwigoGalleryCallbackTokenVerifier } from '../piwigoGalleryCallback/tokenVerifier';
import { topomareRegistrationLinkOidcConfigFromAppConfig } from '../topomareRegistrationLink/config';
import { TopomareRegistrationLinkService } from '../topomareRegistrationLink/service';
import { topomareMfaWhatsappConfigFromAppConfig } from '../topomareMfaWhatsapp/config';
import { PrismaTopomareMfaWhatsappReceiptStore } from '../topomareMfaWhatsapp/receiptStore';
import { loadTopomareMfaReleaseBinding } from '../topomareMfaWhatsapp/releaseReceipt';
import {
  hasTopomareMfaWhatsappAuthoritativeAccountIdentity,
  isTopomareMfaWhatsappTransportReady,
  TopomareMfaWhatsappService
} from '../topomareMfaWhatsapp/service';
import { assertMfaSendPathIsolated, sealMfaTransport } from '../topomareMfaWhatsapp/sendPath';
import { resolveWorkspaceOtpMessageSettings } from '../topomareMfaWhatsapp/messageSettings';
import { backfillLegacySensitiveMessages, type SensitiveMessageSuppressionService } from '../../chatArchive/sensitiveMessageSuppression';
import type { IdentityAddressService } from '../../identity/identityAddressService';
import type { createRuntimeTransport } from '../../transport/factory';
import type { TransportAdapter } from '../../transport/transportTypes';
import type { I18nService } from '../../i18n';
import type { PluginManager } from '../../pluginRuntime/manager/pluginManager';
import type { PluginExternalActionRegistry } from '../../pluginRuntime/runtime/pluginExternalActionRegistry';
import { UnitResolver } from '../../governance/units/unitResolver';
import { storedRegistrationIdentityIds } from '../../governance/authz/storedIntegrationScopeMembers';
import { PrismaAuditLogger } from '../../audit/auditLog';
import { topomareDeploymentIntegration } from './http';
import { crewServedAccounts, type CrewStanding } from '../../governance/crews/crewRoles';

/**
 * The Topomare deployment's integrations of the account runtime: the gallery upload callback, website
 * registration link, browser registration and the WhatsApp login-code (MFA) sender.
 * Each is inert unless its TOPOMARE_* / PIWIGO_* settings are configured. The account runtime reaches them only
 * through deploymentIntegrations.ts; nothing else in the host names them.
 *
 * The code below is the runtime's own wiring, moved here unchanged, in two phases that keep its order:
 * prepare() where the runtime used to run it (the legacy login-code suppression backfill, and sealing the
 * login sender before slot or archive wrappers can replace the transport), then create() once plugins and
 * host contracts are known.
 */

type Logger = { info(object: unknown, message?: string): void; error(object: unknown, message?: string): void; warn(object: unknown, message?: string): void };

export interface TopomarePrepareInput {
  config: AppConfig;
  prisma: PrismaClient;
  identityAddresses: IdentityAddressService;
  runtimeTransport: ReturnType<typeof createRuntimeTransport>;
  logger: Logger;
  accountDeploymentDigest?: string | undefined;
}

export interface TopomareCreateInput {
  config: AppConfig;
  loadedEnv: NodeJS.ProcessEnv;
  prisma: PrismaClient;
  identityAddresses: IdentityAddressService;
  transport: TransportAdapter;
  runtimeTransport: ReturnType<typeof createRuntimeTransport>;
  sensitiveMessages: SensitiveMessageSuppressionService;
  i18n: I18nService;
  pluginManager: PluginManager;
  pluginExternalActionRegistry: PluginExternalActionRegistry;
  loadedPluginIds: ReadonlySet<string>;
  pluginRecords?: LoadedPluginRecord[];
  connectionOwnerId: string;
  managerLoaded: boolean;
  /** This bot's place in its crew: a standby worker also serves its employer's communities for sign-in codes. */
  crewStanding?: (() => Promise<CrewStanding>) | undefined;
}

export async function prepareTopomareDeployment(input: TopomarePrepareInput): Promise<DeploymentIntegrationPreparation> {
  const { config, prisma, identityAddresses, runtimeTransport, logger } = input;
    if (await prisma.topomareMfaWhatsappReceipt.count({ where: { whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID } })) {
      const privateChats = await prisma.waChat.findMany({ where: { runtimeBindingId: config.RUNTIME_BINDING_ID, context: 'PRIVATE' }, select: { chatId: true } });
      const candidateChatIds = privateChats.map(chat => chat.chatId);
      let identityCursor: string | undefined;
      for (;;) {
        // Candidate generation grants no access. Include persisted former contacts
        // whose old LID may no longer have an account access record.
        const identities = await prisma.waIdentity.findMany({ select: { id: true }, orderBy: { id: 'asc' }, take: 500,
          ...(identityCursor ? { cursor: { id: identityCursor }, skip: 1 } : {}) });
        for (const identity of identities) candidateChatIds.push(...await identityAddresses.privateArchiveChatIds(identity.id));
        if (identities.length < 500) break;
        identityCursor = identities.at(-1)!.id;
      }
      const observedMessageIds: string[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await prisma.waMessage.findMany({ where: { runtimeBindingId: config.RUNTIME_BINDING_ID },
          select: { id: true, chatId: true, waMsgId: true, reply: { select: { targetWaMsgId: true } } },
          orderBy: { id: 'asc' }, take: 1_000, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) });
        for (const row of page) {
          candidateChatIds.push(row.chatId);
          observedMessageIds.push(row.waMsgId);
          if (row.reply) observedMessageIds.push(row.reply.targetWaMsgId);
        }
        if (page.length < 1_000) break;
        cursor = page.at(-1)!.id;
      }
      const backfill = await backfillLegacySensitiveMessages({ db: prisma, runtimeBindingId: config.RUNTIME_BINDING_ID,
        whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID, candidateChatIds, observedMessageIds });
      // An unresolved receipt may represent an unsent code or an unknown old alias.
      // Exact receipt-based checks also guard later private replay/capture.
      logger.info(backfill, 'Legacy OTP archive suppression backfill completed');
    }
    // Copy the login sender before slot or archive wrappers can replace it.
    // A failed isolation check leaves WhatsApp up and does not register login.
    let mfaTransport: ReturnType<typeof sealMfaTransport> | undefined;
    let mfaSendPathReady = false;
    try {
      mfaTransport = sealMfaTransport(runtimeTransport);
      await assertMfaSendPathIsolated();
      mfaSendPathReady = true;
    } catch (error) {
      logger.error(
        { errorName: error instanceof Error ? error.name : 'Error' },
        'MFA WhatsApp send path is closed'
      );
    }
  const accountDeployment = input.accountDeploymentDigest === undefined
    ? undefined : loadAccountDeployment(input.accountDeploymentDigest);
  return { mfaTransport, mfaSendPathReady, accountDeployment };
}

export async function createTopomareDeployment(
  prepared: DeploymentIntegrationPreparation,
  input: TopomareCreateInput
): Promise<DeploymentIntegration> {
  const { config, loadedEnv, prisma, identityAddresses, transport, runtimeTransport, sensitiveMessages, i18n,
    pluginManager, pluginExternalActionRegistry, loadedPluginIds, connectionOwnerId, managerLoaded } = input;
  const { mfaTransport, mfaSendPathReady } = prepared as { mfaTransport: ReturnType<typeof sealMfaTransport> | undefined; mfaSendPathReady: boolean };
    const scopesOf = (manager: Pick<PluginManager, 'listEnabledScopes' | 'resolveConfig'>, bindingId: string) => configuredRegistrationScopes({
      installationId: config.WORKSPACE_CONNECTOR_INSTALLATION_ID,
      pluginLoaded: loadedPluginIds.has(connectionOwnerId),
      listProfiles: () => manager.listEnabledScopes(connectionOwnerId),
      actingChats: () => new UnitResolver(prisma, bindingId).actingChats(),
      resolveConfig: async scopeId => {
        const { config: settings } = await manager.resolveConfig(connectionOwnerId, scopeId);
        return managerLoaded ? settings : { ...settings, websiteAccountAccess: Array.isArray(settings.allowedCapabilities) &&
          settings.allowedCapabilities.some(id => id === 'account.registration.v1' || id === 'account.whatsapp-link.v1') };
      }
    });
    // Crew failover (crewRoles.ts): a standby worker serves its employer's communities too, by the employer's own
    // settings, so sign-in codes and registration keep working while the employer is down.
    const registrationScopes = async () => {
      const own = await scopesOf(pluginManager, config.RUNTIME_BINDING_ID);
      if (!input.crewStanding) return own;
      let served: Awaited<ReturnType<typeof crewServedAccounts>>;
      try {
        served = await crewServedAccounts(prisma, await input.crewStanding());
      } catch {
        return own;
      }
      const result = [...own];
      for (const account of served) {
        const employer = await botAccess(prisma, account.whatsAppAccountId, connectionOwnerId);
        if (!employer || employer.mode === 'disabled') continue;
        const employerScopes = await scopesOf(pluginManager.readViewForAccount(account.whatsAppAccountId, account.bindingId), account.bindingId)
          .catch(() => []);
        for (const scope of employerScopes) {
          if (!result.some((existing) => existing.scopeId === scope.scopeId)) result.push(scope);
        }
      }
      return result;
    };
    const eligibleScopes = async (identityId: string) => {
      const eligible = [];
      for (const scope of await registrationScopes()) {
        const members = await storedRegistrationIdentityIds(prisma, scope.scopeId, connectionOwnerId);
        if (members?.includes(identityId)) eligible.push(scope);
      }
      return eligible;
    };
    // Without a pinned deployment there are no account routes or crew capability.
    const deployment = prepared.accountDeployment as AccountDeployment | undefined;
    const pin = deployment?.pluginSha256;
    const authorize = pin === undefined ? undefined : accountPolicy({
      db: prisma, records: input.pluginRecords ?? [], owner: connectionOwnerId, pin,
      accountId: config.WHATSAPP_ACCOUNT_ID, bindingId: config.RUNTIME_BINDING_ID,
      installationId: config.WORKSPACE_CONNECTOR_INSTALLATION_ID ?? '',
      scopes: registrationScopes, eligible: eligibleScopes
    });
    const websiteAccountAccess = async () => Boolean(await authorize?.('readiness'));
    const piwigoGalleryCallbackOidcConfig = piwigoGalleryCallbackOidcConfigFromAppConfig(config);
    const piwigoGalleryCallback = piwigoGalleryCallbackOidcConfig
      ? new PiwigoGalleryCallbackService({
          whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
          tokenVerifier: new PiwigoGalleryCallbackTokenVerifier(piwigoGalleryCallbackOidcConfig),
          receipts: new PrismaPiwigoGalleryCallbackReceiptStore(prisma),
          executeExternalAction: (actionId, body) => pluginExternalActionRegistry.execute(actionId, body),
          audit: new PrismaAuditLogger(prisma)
        })
      : undefined;
    const topomareRegistrationLinkOidcConfig =
      topomareRegistrationLinkOidcConfigFromAppConfig(config);
    const topomareRegistrationLink = authorize && topomareRegistrationLinkOidcConfig
      ? new TopomareRegistrationLinkService({
          config: topomareRegistrationLinkOidcConfig,
          websiteAccountAccess,
          authorize,
          tokenVerifier: new PiwigoGalleryCallbackTokenVerifier(
            topomareRegistrationLinkOidcConfig
          ),
          db: prisma,
          resolveNumber: (number) => identityAddresses.resolveSensitiveStableIdentityReference(number, 'whatsmeow'),
          isKnownContact: (chatId) => transport.isKnownContact(chatId, { requiredProviderId: 'whatsmeow' })
        })
      : undefined;
    const topomareMfaWhatsappConfig = authorize && topomareMfaWhatsappConfigFromAppConfig(config);
    const topomareMfaReleaseBinding = topomareMfaWhatsappConfig
      ? loadTopomareMfaReleaseBinding({
          config: topomareMfaWhatsappConfig,
          whatsAppSessionId: config.WHATSAPP_SESSION_ID,
          runtimeBindingId: config.RUNTIME_BINDING_ID,
          whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
          releaseEnvironment: loadedEnv
        })
      : undefined;
    const topomareMfaWhatsappReceipts = topomareMfaWhatsappConfig
      ? new PrismaTopomareMfaWhatsappReceiptStore(prisma)
      : undefined;
    if (topomareMfaWhatsappConfig && topomareMfaWhatsappReceipts) {
      await topomareMfaWhatsappReceipts.assertFingerprintKeyNamespace({
        whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
        fingerprintKeyNamespace: topomareMfaWhatsappConfig.fingerprintKeyNamespace,
        fingerprintKeyId: topomareMfaWhatsappConfig.fingerprintKeyId
      });
    }
    const topomareMfaWhatsapp = authorize && topomareMfaWhatsappConfig && mfaTransport && mfaSendPathReady
      ? new TopomareMfaWhatsappService({
          whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
          whatsAppSessionId: config.WHATSAPP_SESSION_ID,
          runtimeBindingId: config.RUNTIME_BINDING_ID,
          config: topomareMfaWhatsappConfig,
          receipts: topomareMfaWhatsappReceipts!,
          sensitiveMessages,
          identities: identityAddresses,
          // Sealed before slot and archive wrappers. The copy keeps provider
          // pinning and stable send IDs, and a later assignment cannot replace it.
          transport: mfaTransport,
          i18n,
          audit: new PrismaAuditLogger(prisma),
          releaseBinding: topomareMfaReleaseBinding!,
          websiteAccountAccess,
          authorize,
          resolveMessageSettings: async () => {
            const pluginId = connectionOwnerId;
            if (!loadedPluginIds.has(pluginId)) return {};
            return resolveWorkspaceOtpMessageSettings({
              pluginId, db: prisma, whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
              resolveConfig: (id, scopeId) => pluginManager.resolveConfig(id, scopeId)
            });
          }
        })
      : undefined;
    const topomareMfaWhatsappTransportReady = topomareMfaWhatsappConfig
      ? async (): Promise<boolean> => {
          if (!await websiteAccountAccess()) return false;
          const [status, account] = await Promise.all([
            runtimeTransport.getTransportStatus?.(),
            prisma.whatsAppAccount.findUnique({
              where: { id: config.WHATSAPP_ACCOUNT_ID },
              select: { identityId: true, wid: true, phoneNumber: true }
            })
          ]);
          return isTopomareMfaWhatsappTransportReady({
            status,
            matchesExpectedAccount: async (userWid) => Boolean(
              hasTopomareMfaWhatsappAuthoritativeAccountIdentity(account)
              && account
              && (await identityAddresses.matchConfiguredAccount(account, userWid)).ok
            )
          });
        }
      : undefined;
    const topomareBrowserRegistration = topomareRegistrationLinkOidcConfig && topomareMfaWhatsapp && topomareMfaWhatsappTransportReady
      ? new TopomareBrowserRegistrationService({
          config: topomareRegistrationLinkOidcConfig,
          tokenVerifier: new PiwigoGalleryCallbackTokenVerifier(topomareRegistrationLinkOidcConfig),
          identities: identityAddresses,
          isKnownContact: chatId => runtimeTransport.isKnownContact(chatId, { requiredProviderId: 'whatsmeow' }),
          otp: topomareMfaWhatsapp, transportReady: topomareMfaWhatsappTransportReady,
          configuredScopes: async () => {
            const scope = (await authorize?.('readiness'))?.independentScope;
            const configured = await registrationScopes();
            return scope ? [...configured, scope] : configured;
          },
          eligibleScopes: async identityId => {
            if (!authorize) return [];
            const allowed = await authorize('resolve', identityId);
            if (!allowed) return [];
            const scopes = await eligibleScopes(identityId);
            return allowed.independentScope ? [...scopes, allowed.independentScope] : scopes;
          }
        })
      : undefined;
  return topomareDeploymentIntegration({
    accountAdapter: deployment?.register,
    ...(piwigoGalleryCallback ? { piwigoGalleryCallback } : {}),
    ...(topomareRegistrationLink ? { topomareRegistrationLink } : {}),
    ...(topomareBrowserRegistration ? { topomareBrowserRegistration } : {}),
    ...(topomareMfaWhatsapp ? { topomareMfaWhatsapp } : {}),
    ...(topomareMfaWhatsappTransportReady ? { topomareMfaWhatsappTransportReady } : {}),
    // The crew role the relay fails over: sign-in codes (and the registration routes beside them) from this bot.
    ...(topomareMfaWhatsapp && topomareMfaWhatsappTransportReady ? {
      crewRoles: {
        'login-codes': async () => {
          try {
            topomareMfaWhatsapp.releaseReadiness();
          } catch {
            return false;
          }
          return topomareMfaWhatsappTransportReady();
        }
      }
    } : {})
  });
}
