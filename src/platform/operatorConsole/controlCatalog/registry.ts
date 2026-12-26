import type { PluginRequirementState } from '../../../../packages/plugin-sdk/src/plugin-requires';
import { webSearchAccountControls } from './webSearchAccountControls';
import { usableProfileWhere } from '../../governance/units/sharedProfiles';
import { compactConfiguredMessages, seedConfiguredPackMessages } from '../../i18n/messageCatalogs';
import { workspaceCapabilityOptionsKey, workspaceCapabilityOptionsSchema } from '../../../../packages/plugin-sdk/src/controls';
import { UnitClockService, bindUnitClockDefaults, preserveStoredUnitClockDefaults } from '../../governance/scopes/unitClock';
import { trafficPresetPolicy, trafficPresetPrivatePolicy } from '../trafficPolicy';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ConfigRestartRequirement, PluginInstallationStatus, Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { DEFAULT_BOT_ENV_FILE, normalizeComposeInfraMode, readEnvMap, readEnvText, selectedBotEnvFile, writeEnvFile } from '../envFile';
import type { OperatorConsoleCommandSummary, OperatorConsoleConfig } from '../types';
import { composeEnvFileArgs, dockerComposeCommand } from '../processUtils';
import { prisma } from '../../db/prisma';
import { type AppConfig, loadConfig } from '../../config/runtimeConfig';
import { BINDING_CONFIG_DRIFT_DEFAULTS } from '../../config/bindingConfigDrift';
import { isPlatformTransportSetting, GROUP_CONTROL_GOVERNOR_SETTING_KEY, PRIVATE_MESSAGE_SAFETY_SETTING_KEY, validateRuntimeSettingValue } from '../../config/configModel';
import { BotSettingsService } from '../../settings';
import { I18nService } from '../../i18n/i18nService';
import { CORE_EN_MESSAGES, CORE_PT_PT_SECURITY_MESSAGES } from '../../i18n/defaultCatalog';
import { MessageCatalogService, messageTextDefinitions, namespacedCatalog } from '../../i18n/messageCatalogs';
import type { MessageCatalog } from '../../i18n/types';
import { messageCatalogControl } from './messageCatalogControls';
import { parseKeepingSourceWording } from './sourceWordingFallback';
import { applyTranslatedConfiguredText, authoredConfiguredText, configuredTextTranslationProvider, saveChangedPluginText,
  deferConfiguredFieldTranslation, translatePendingConfiguredText } from '../../i18n/configuredTextTranslation';
import { logger } from '../../logging/logger';
import { MemoryTextTranslationJobStore, PrismaTextTranslationJobStore, TextTranslationQueue, type TextTranslationJobStore,
  type TextTranslationStatus, type TextTranslationTarget } from './textTranslationQueue';
import { sourceSeededTextInLocale } from '../../i18n/seededTextLocale';
import type { TranslationProvider } from '../../i18n/languagePackTranslation';
import { BUNDLED_OFFICIAL_PLUGINS, BUNDLED_OFFICIAL_PLUGIN_CONTROLS } from '../../../plugins/official';
import { getPluginManifest, PLUGIN_MANIFESTS } from '../../pluginRuntime/registry';
import { pluginIntegrationSections, pluginTextVariableSets, type IntegrationManifest, type PluginTextVariableSetOffer } from '../../pluginRuntime/manager/pluginIntegrationSettings';
import type { PluginManifest } from '../../pluginRuntime/manifest';
import { PluginManager } from '../../pluginRuntime/manager/pluginManager';
import { pluginManagerOptionsFromConfig } from '../../pluginRuntime/manager/pluginConfig';
import { pluginPackageManifestSchema } from '../../pluginRuntime/manager/pluginPackageManifest';
import { loadConsolePluginSource } from '../consolePluginSource';
import { PluginScopeResolver } from '../../pluginRuntime/runtime/pluginScopeResolver';
import { defaultCommunityAnnouncementGroupWidForProfile } from '../../governance/groups/communityAnnouncementDefaults';
import { OperatorConsoleOperationsService } from '../operationsService';
import { builtinActions } from './builtinActions';
import { builtinControls, TRAFFIC_LIMITED_SETTING_KEYS } from './builtinControls';
import { TRAFFIC_LIMITS_SETTING_KEY, trafficLimitsFromSetting, type TrafficLimitPolicy, type TrafficLimits } from '../../transport/trafficLimits';
import type { TrafficLimitBounds } from '../../transport/trafficLimitBounds';
import { pluginPackageControlDescriptors } from './pluginPackageControls';
import { installedPluginPanelDescriptors } from './installedPluginPanels';
import { pluginQueuePriorityDescriptors } from './pluginQueuePriorityControls';
import type {
  ActionDescriptor,
  CatalogResponse,
  ControlDescriptor,
  ControlPatchMutationResult,
  ControlReadContext,
  ControlValueOption,
  ControlValueResponse,
  PatchControlInput
} from './types';

const controlPatchSchema = z.object({
  translateFromSource: z.boolean().optional(),
  sourceLocale: z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u).optional(),
  fieldPath: z.array(z.union([z.string().min(1).refine(value => !['__proto__', 'prototype', 'constructor'].includes(value)), z.number().int().nonnegative()])).min(1).max(24).optional(),
  expectedValue: z.unknown().optional(),
  fieldGuards: z.array(z.object({ path: z.array(z.union([z.string().refine(value => !['__proto__', 'prototype', 'constructor'].includes(value)), z.number().int().nonnegative()])).min(1).max(24), expectedValue: z.string() }).strict()).max(12).optional(),
  value: z.unknown().optional(),
  clear: z.boolean().optional(),
  confirm: z.boolean().optional(),
  runtimeBindingId: z.string().min(1).optional(),
  profileId: z.string().min(1).optional(),
  unitId: z.string().min(1).optional()
}).transform(profileContext);

// Older control clients sent the profile key as unitId. Only the controls
// API accepts that spelling. Resolve actual ownership through UnitProfile.
function profileContext<T extends ControlReadContext>(context: T) {
  return { ...context, profileId: context.profileId ?? context.unitId };
}


interface RuntimeControlContext {
  runtimeBindingId: string;
  whatsAppSessionId: string;
  whatsAppAccountId: string;
  envFile?: string | undefined;
  appPort?: number | null | undefined;
  appBaseUrl?: string | null | undefined;
  envMap: Record<string, string>;
}

interface ControlCatalogServiceDeps {
  translationProvider?: TranslationProvider | undefined;
  operations?: Pick<OperatorConsoleOperationsService, 'commandInventory' | 'runPluginConfigurationAction'> | undefined;
  /** How long settings must stay unchanged before the plugin's configuration-changed action runs. */
  configurationActionQuietMs?: number | undefined;
  /** The longest a change waits for that quiet, while settings keep changing. */
  configurationActionMaxWaitMs?: number | undefined;
  /** 12-09: how long saved text must stay unchanged before it is translated, and the longest it waits for that. */
  textTranslationQuietMs?: number | undefined;
  textTranslationMaxWaitMs?: number | undefined;
  textTranslationJobs?: TextTranslationJobStore | undefined;
}

/**
 * 12-08: the settings page saves as the operator types (one save every few seconds). Each save used to run the plugin's
 * configuration-changed action at once: 15 saves of one Event Manager text in 3.5 minutes ran its job recovery 14 times on
 * the bot, whose jobs read group members, and WhatsApp throttled the account's group reads twice. The action now runs once
 * settings have been quiet for a while (or at the latest MAX_WAIT after the first unapplied change), and never twice at once.
 */
export const CONFIGURATION_ACTION_QUIET_MS = 30_000;
export const CONFIGURATION_ACTION_MAX_WAIT_MS = 120_000;

interface ConfigurationActionState {
  /** When the oldest change not yet given to the action was saved; undefined when there is none. */
  firstPendingAt: number | undefined;
  lastRequestAt: number;
}

type PluginManifestReadSession = Map<string, Promise<PluginManifest | undefined>>;

const PLATFORMS = [
  'compose-bootstrap',
  'container-runtime',
  'db-runtime-binding-config',
  'db-runtime-setting',
  'db-bot-setting',
  'db-domain-state',
  'plugin-profile-config',
  'runtime-bridge-action',
  'docker-lifecycle-action',
  'internal'
] as const;

export class ControlCatalogService {
  private readonly appConfig: AppConfig;
  private readonly staticControls: ControlDescriptor[];
  /** 12-08: each account's traffic limits, kept a second: the traffic page reads some 90 controls at once. */
  private readonly trafficLimitsCache = new Map<string, { expiresAtMs: number; value: Promise<TrafficLimits> }>();
  private readonly actions: ActionDescriptor[];
  private readonly operations: ControlCatalogServiceDeps['operations'];
  private readonly translationProvider: TranslationProvider | undefined;
  private readonly configurationActionsByRuntime = new Map<string, ConfigurationActionState>();
  private readonly configurationActionQuietMs: number;
  private readonly configurationActionMaxWaitMs: number;
  private readonly textTranslations: TextTranslationQueue;
  private readonly backgroundChangeListeners = new Set<() => void>();

  constructor(
    private readonly config: OperatorConsoleConfig,
    private readonly db: PrismaClient = prisma,
    appConfig: AppConfig = loadConfig(),
    deps: ControlCatalogServiceDeps = {}
  ) {
    this.appConfig = appConfig;
    this.operations = deps.operations;
    this.translationProvider = deps.translationProvider;
    this.configurationActionQuietMs = deps.configurationActionQuietMs ?? CONFIGURATION_ACTION_QUIET_MS;
    this.configurationActionMaxWaitMs = deps.configurationActionMaxWaitMs ?? CONFIGURATION_ACTION_MAX_WAIT_MS;
    const jobTable = (db as PrismaClient & { jobRecord?: { upsert?: unknown } }).jobRecord;
    this.textTranslations = new TextTranslationQueue({
      store: deps.textTranslationJobs ?? (typeof jobTable?.upsert === 'function' ? new PrismaTextTranslationJobStore(db) : new MemoryTextTranslationJobStore()),
      run: (target, fieldIds, commit) => this.translateSavedText(target, fieldIds, commit),
      quietMs: deps.textTranslationQuietMs, maxWaitMs: deps.textTranslationMaxWaitMs
    });
    this.staticControls = [...builtinControls, ...webSearchAccountControls, ...BUNDLED_OFFICIAL_PLUGIN_CONTROLS, messageCatalogControl('core'),
      ...BUNDLED_OFFICIAL_PLUGINS.filter(plugin => !plugin.manifest.configuration?.configuredMessages)
        .map(plugin => messageCatalogControl(plugin.manifest.messageNamespace, plugin.manifest.pluginId))].sort(byOrder);
    this.actions = [...builtinActions].sort(byOrder);
  }

  async catalog(): Promise<CatalogResponse> {
    return {
      generatedAt: new Date().toISOString(),
      planes: [...PLATFORMS],
      controls: await this.allControls(),
      actions: this.actions
    };
  }

  async listControls(): Promise<ControlDescriptor[]> {
    return (await this.allControls()).filter((control) => control.visibility !== 'internal');
  }

  private async integrationManifests(): Promise<Map<string, IntegrationManifest>> {
    const installed = await this.db.pluginInstallation.findMany({
      where: { status: PluginInstallationStatus.INSTALLED },
      orderBy: { installedAt: 'desc' },
      select: { packageManifestJson: true }
    });
    const manifests = new Map<string, IntegrationManifest>(PLUGIN_MANIFESTS.map(manifest => [manifest.pluginId, {
      ...manifest, name: manifest.name ?? manifest.pluginId
    }]));
    for (const item of installed) {
      const parsed = pluginPackageManifestSchema.safeParse(item.packageManifestJson);
      if (parsed.success && !manifests.has(parsed.data.pluginId)) manifests.set(parsed.data.pluginId, parsed.data);
    }
    return manifests;
  }

  private async enabledPluginIds(context: ControlReadContext & { profileId: string }): Promise<Set<string>> {
    const runtime = await this.runtimeControlContext(context);
    const manager = new PluginManager(this.db, [], undefined, {
      ...pluginManagerOptionsFromConfig(this.appConfigForRuntime(runtime)),
      runtimeBindingId: runtime.runtimeBindingId, whatsAppAccountId: runtime.whatsAppAccountId
    });
    return new Set(await manager.listEnabledPluginIds(context.profileId));
  }

  async integrationSections(pluginId: string, context: ControlReadContext, controls: ControlDescriptor[]) {
    context = profileContext(context);
    if (!context.profileId || !this.hasInstallationModel()) return [];
    const manifests = await this.integrationManifests();
    const sections = pluginIntegrationSections({ pluginId, manifests, controls });
    if (!sections.length) return [];
    const enabled = await this.enabledPluginIds({ ...context, profileId: context.profileId });
    return sections.map(section => ({ ...section, features: section.features.map(feature => ({
      ...feature, status: feature.status === 'compatible' && !enabled.has(section.peer)
        ? 'disabled' as const : feature.status
    })) }));
  }

  /**
   * Core API 0.3.103: every installed plugin with its name and whether it is on in the Bot Profile (itself or inherited),
   * for the console's "Needs …" marks (plugin-requires.ts).
   */
  async pluginRequirementStates(context: ControlReadContext): Promise<{ plugins: PluginRequirementState[] }> {
    context = profileContext(context);
    if (!context.profileId || !this.hasInstallationModel()) return { plugins: [] };
    const manifests = await this.integrationManifests();
    const enabled = await this.enabledPluginIds({ ...context, profileId: context.profileId });
    return { plugins: [...manifests.entries()].map(([pluginId, manifest]) => ({
      pluginId, name: manifest.name || pluginId, installed: true, enabled: enabled.has(pluginId)
    })).sort((a, b) => a.pluginId.localeCompare(b.pluginId)) };
  }

  /** Core API 0.3.73: the peers' text variable sets the plugin's texts may offer, and whether each peer is enabled here. */
  async textVariableSets(pluginId: string, context: ControlReadContext): Promise<PluginTextVariableSetOffer[]> {
    context = profileContext(context);
    if (!context.profileId || !this.hasInstallationModel()) return [];
    const manifests = await this.integrationManifests();
    const consumer = manifests.get(pluginId);
    const peers = [...(consumer?.dependencies ?? []), ...(consumer?.integrations ?? [])].map(row => manifests.get(row.pluginId));
    if (!peers.some(peer => peer?.services?.some(service => service.textVariableSets?.length))) return [];
    const enabledPluginIds = await this.enabledPluginIds({ ...context, profileId: context.profileId });
    return pluginTextVariableSets({ pluginId, manifests, enabledPluginIds });
  }

  async getControlDescriptor(id: string): Promise<ControlDescriptor> {
    const control = (await this.allControls()).find((candidate) => candidate.id === id);
    if (!control) {
      throw httpError(404, `Unknown operator-console control: ${id}`);
    }
    return control;
  }

  getActionDescriptor(id: string): ActionDescriptor | undefined {
    return this.actions.find((candidate) => candidate.id === id);
  }

  async search(query: string): Promise<CatalogResponse> {
    const normalized = query.trim().toLowerCase();
    if (!normalized) {
      return this.catalog();
    }
    const controls = await this.allControls();
    return {
      generatedAt: new Date().toISOString(),
      planes: [...PLATFORMS],
      controls: controls.filter((control) => matches(control, normalized)),
      actions: this.actions.filter((action) => matches(action, normalized))
    };
  }

  async scopeLocale(context: ControlReadContext): Promise<string> {
    context = profileContext(context);
    const runtime = await this.runtimeControlContext(context);
    if (context.profileId) await this.assertUsableProfile(context.profileId, runtime.whatsAppAccountId);
    const i18n = new I18nService({ db: this.db, whatsAppAccountId: runtime.whatsAppAccountId });
    await i18n.loadInstalledLanguagePacks();
    return (context.profileId ? await i18n.resolveUnitLocale(context.profileId) : await i18n.resolveGlobalLocale()).locale;
  }

  /** Resume saved-text translations a previous console process left waiting. */
  async startBackgroundWork(): Promise<void> {
    try {
      const resumed = await this.textTranslations.start();
      if (resumed) logger.info({ resumed }, 'Resumed saved-text translations');
    } catch (error) {
      logger.warn({ err: error }, 'Could not resume saved-text translations');
    }
  }

  stopBackgroundWork(): void {
    this.textTranslations.stop();
  }

  /** Told when the console changes stored settings by itself, such as a finished translation. */
  onBackgroundChange(listener: () => void): () => void {
    this.backgroundChangeListeners.add(listener);
    return () => this.backgroundChangeListeners.delete(listener);
  }

  async textTranslationStatus(controlId: string, context: ControlReadContext): Promise<TextTranslationStatus> {
    return this.textTranslations.status(await this.textTranslationTarget(await this.getControlDescriptor(controlId), context));
  }

  /** The editor was left, or the operator asked for translations now. */
  async flushTextTranslation(controlId: string, context: ControlReadContext, options: { retryNow?: boolean | undefined } = {}): Promise<TextTranslationStatus> {
    return this.textTranslations.flush(await this.textTranslationTarget(await this.getControlDescriptor(controlId), context), options);
  }

  /** Tests: run the translations that are due now. */
  async runDueTextTranslations(): Promise<void> {
    await this.textTranslations.runDue();
  }

  async controlValue(id: string, context: ControlReadContext = {}): Promise<ControlValueResponse> {
    const descriptor = await this.getControlDescriptor(id);
    return this.readDescriptor(descriptor, context);
  }

  /**
   * Read a descriptor returned by listControls without rebuilding the complete
   * installed-package catalog for every value in a bulk console response.
   * Callers must only pass descriptors obtained from this catalog instance.
   */
  async listedControlValue(
    descriptor: ControlDescriptor,
    context: ControlReadContext = {}
  ): Promise<ControlValueResponse> {
    return this.readDescriptor(descriptor, context);
  }

  /** Verify each requested plugin once per read, never sharing manifests across requests or mutations. */
  createReadSession(context: ControlReadContext): (descriptor: ControlDescriptor) => Promise<ControlValueResponse> {
    const session: PluginManifestReadSession = new Map();
    return (descriptor) => this.readDescriptor(descriptor, context, session);
  }

  async patchControl(id: string, body: unknown): Promise<ControlValueResponse> {
    return (await this.patchControlWithResult(id, body)).control;
  }

  async patchControlWithResult(id: string, body: unknown): Promise<ControlPatchMutationResult> {
    let descriptor = await this.getControlDescriptor(id);
    if (!descriptor.configurable) {
      throw httpError(400, `Control ${id} is not configurable.`);
    }
    const patch = controlPatchSchema.parse(body) satisfies PatchControlInput;
    // 12-08: a traffic setting or traffic limit is checked against this account's limits, not the catalog's defaults.
    if (descriptor.storage.kind === 'runtime-setting' && isTrafficLimitedKey(descriptor.storage.key)) {
      descriptor = (await this.limitedDescriptor(descriptor, '')).descriptor;
    }
    if (patch.translateFromSource && !patch.fieldPath) throw httpError(400, 'Automatic translation requires a source text field edit.');
    if (patch.sourceLocale && (!patch.translateFromSource || !patch.fieldPath || descriptor.storage.kind !== 'plugin-profile-config')) {
      throw httpError(400, 'An original language requires a saved template field edit.');
    }
    if (descriptor.dangerous && patch.confirm !== true) {
      throw httpError(409, `Confirmation required for ${id}.`);
    }
    if (patch.fieldPath && (!['plugin-profile-config', 'message-catalog'].includes(descriptor.storage.kind) || !Object.hasOwn(patch, 'expectedValue'))) {
      throw httpError(400, 'Field edits require a text or plugin control and the previous field value.');
    }
    const value = patch.clear ? undefined : patch.fieldPath ? patch.value : validateValue(descriptor, patch.value);
    const before = await this.controlMutationState(descriptor, patch);
    switch (descriptor.storage.kind) {
      case 'compose-env':
        await this.patchComposeEnv(descriptor, value);
        break;
      case 'runtime-binding-config':
        await this.patchRuntimeBindingConfig(descriptor.storage.key, value, patch);
        break;
      case 'runtime-setting':
        await this.patchRuntimeSetting(descriptor, value, patch);
        break;
      case 'bot-setting':
        await this.patchBotSetting(descriptor, value);
        break;
      case 'plugin-profile-config':
        await this.patchPluginScopeConfig(descriptor, patch, value);
        break;
      case 'message-catalog':
        await this.patchMessageCatalog(descriptor, patch);
        break;
      default:
        throw httpError(400, `Control ${id} is read-only or not directly patchable.`);
    }
    const [control, after] = await Promise.all([
      this.readDescriptor(descriptor, { runtimeBindingId: patch.runtimeBindingId, profileId: patch.profileId }),
      this.controlMutationState(descriptor, patch)
    ]);
    return {
      control,
      changed: !isDeepStrictEqual(before, after),
      auditContext: controlAuditContext(descriptor, patch)
    };
  }

  async applyTrafficPreset(body: unknown): Promise<{ controls: ControlValueResponse[] }> {
    const input = z.object({ runtimeBindingId: z.string().min(1).optional(), presetId: z.string().min(1) }).strict().parse(body);
    const policy = trafficPresetPolicy(input.presetId);
    const privatePolicy = trafficPresetPrivatePolicy(input.presetId);
    // One transaction: a preset applies its group pacing and its private message limits together or not at all.
    await this.writeRuntimeSettings(undefined, [
      { key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, update: () => ({ ...policy }) },
      { key: PRIVATE_MESSAGE_SAFETY_SETTING_KEY, update: () => ({ ...privatePolicy }) }
    ]);
    const descriptors = this.staticControls.filter((control) => control.storage.kind === 'runtime-setting'
      && (control.storage.key === GROUP_CONTROL_GOVERNOR_SETTING_KEY || control.storage.key === PRIVATE_MESSAGE_SAFETY_SETTING_KEY));
    return { controls: await Promise.all(descriptors.map((descriptor) => this.readDescriptor(descriptor, input))) };
  }

  private async controlMutationState(
    descriptor: ControlDescriptor,
    context: PatchControlInput
  ): Promise<unknown> {
    switch (descriptor.storage.kind) {
      case 'message-catalog':
        return (await this.readMessageCatalog(descriptor, context)).effectiveValue;
      case 'compose-env': {
        const envMap = readEnvMap(
          this.envPath(selectedBotEnvFile(process.env)),
          this.config.exampleEnvPath
        );
        return mutationState(envMap, descriptor.storage.key);
      }
      case 'runtime-binding-config': {
        const runtime = await this.runtimeControlContext(context);
        const row = await this.db.runtimeBindingConfig.findUnique({
          where: { runtimeBindingId: runtime.runtimeBindingId },
          select: { configJson: true }
        });
        return mutationState(isRecord(row?.configJson) ? row.configJson : {}, descriptor.storage.key);
      }
      case 'runtime-setting': {
        const account = isPlatformTransportSetting(descriptor.storage.key) ? '' : (await this.runtimeControlContext(context)).whatsAppAccountId;
        const row = await this.findRuntimeSetting(descriptor.storage.key, account);
        const configured = isRecord(row?.valueJson) ? row.valueJson : {};
        return mutationStateAtPath(configured, descriptor.storage.path);
      }
      case 'bot-setting': {
        const row = await this.db.botSetting.findUnique({ where: { key: descriptor.storage.key } });
        const value = descriptor.sensitivity.sensitive && row
          ? await new BotSettingsService(this.db).getSecret(descriptor.storage.key, this.appConfig)
          : row?.valueJson;
        return { configured: Boolean(row), value: cloneMutationValue(value) };
      }
      case 'plugin-profile-config': {
        const runtime = await this.runtimeControlContext(context);
        const profileId = context.profileId;
        if (!profileId) {
          throw httpError(400, `Control ${descriptor.id} requires a Bot Profile.`);
        }
        await this.assertUsableProfile(profileId, runtime.whatsAppAccountId);
        const row = await this.db.pluginInstance.findUnique({
          where: {
            pluginId_botProfileId: {
              pluginId: descriptor.storage.pluginId,
              botProfileId: profileId
            }
          },
          select: { configJson: true, enabled: true }
        });
        if (isTopLevelPluginEnablementControl(descriptor)) {
          return {
            configured: Boolean(row),
            enabled: row?.enabled,
            configJson: cloneMutationValue(row?.configJson)
          };
        }
        return mutationStateAtPath(
          isRecord(row?.configJson) ? row.configJson : {},
          descriptor.storage.path
        );
      }
      default:
        return { configurable: false };
    }
  }

  executeDockerLifecycleAction(id: string, body: unknown): { ok: true; actionId: string; command: { command: string; args: string[]; display: string } } {
    const action = this.getActionDescriptor(id);
    if (!action?.composeCommand) {
      throw httpError(404, `Unknown Docker lifecycle action: ${id}`);
    }
    const envFile = z.object({ envFile: z.string().trim().min(1).optional() }).passthrough().parse(body ?? {}).envFile ?? '.env';
    if (action.dangerous) {
      const parsed = z.object({ confirm: z.boolean().optional(), confirmationPhrase: z.string().optional() }).parse(body ?? {});
      if (!parsed.confirm && (!action.confirmation?.phrase || parsed.confirmationPhrase !== action.confirmation.phrase)) {
        throw httpError(409, `Confirmation required for ${id}.`);
      }
    }
    return {
      ok: true,
      actionId: id,
      command: dockerComposeCommand([...composeEnvFileArgs(envFile, undefined, this.composeInfraMode(envFile)), ...action.composeCommand])
    };
  }

  private composeInfraMode(envFile: string) {
    if (envFile !== DEFAULT_BOT_ENV_FILE) {
      return 'external';
    }
    const envMap = readEnvMap(path.resolve(this.config.runtimeRoot ?? this.config.repoRoot, envFile), this.config.exampleEnvPath);
    return normalizeComposeInfraMode(envMap.COMPOSE_INFRA_MODE);
  }

  private async readDescriptor(descriptor: ControlDescriptor, context: ControlReadContext = {}, session?: PluginManifestReadSession): Promise<ControlValueResponse> {
    context = profileContext(context);
    switch (descriptor.storage.kind) {
      case 'message-catalog':
        return this.readMessageCatalog(descriptor, context, session);
      case 'compose-env':
        return this.readComposeEnv(descriptor);
      case 'runtime-binding-config':
        return this.readRuntimeBindingConfig(descriptor, context);
      case 'runtime-setting':
        return this.readRuntimeSetting(descriptor, context);
      case 'bot-setting':
        return this.readBotSetting(descriptor);
      case 'plugin-profile-config':
        return this.readPluginScopeConfig(descriptor, context, session);
      default:
        return {
          descriptor,
          effectiveValue: descriptor.defaultValue,
          defaultValue: descriptor.defaultValue,
          source: 'internal',
          restartRequirement: descriptor.restartRequirement,
          redacted: false,
          validationWarnings: []
        };
    }
  }

  private readComposeEnv(descriptor: ControlDescriptor): ControlValueResponse {
    const key = descriptor.storage.kind === 'compose-env' ? descriptor.storage.key : descriptor.id;
    const envFile = selectedBotEnvFile(process.env);
    const envMap = readEnvMap(this.envPath(envFile), this.config.exampleEnvPath);
    const raw = envMap[key];
    const effective = raw ?? descriptor.defaultValue ?? this.appConfig[key as keyof AppConfig];
    return this.valueResponse(descriptor, effective, raw !== undefined ? 'env' : 'default', {
      envFallback: raw,
      lastChanged: undefined
    });
  }

  private async readRuntimeBindingConfig(descriptor: ControlDescriptor, context: ControlReadContext): Promise<ControlValueResponse> {
    const runtime = await this.runtimeControlContext(context);
    const key = descriptor.storage.kind === 'runtime-binding-config' ? descriptor.storage.key : descriptor.id;
    const row = await this.db.runtimeBindingConfig.findUnique({
      where: { runtimeBindingId: runtime.runtimeBindingId },
      select: { configJson: true, updatedAt: true, importedFromEnvAt: true }
    });
    const dbOverride = isRecord(row?.configJson) ? row.configJson[key] : undefined;
    const envFallback = runtime.envMap[key];
    const effective = dbOverride ?? envFallback ?? descriptor.defaultValue;
    return this.valueResponse(descriptor, effective, dbOverride !== undefined ? 'db' : envFallback !== undefined ? 'env' : 'default', {
      dbOverride,
      envFallback,
      lastChanged: row ? {
        updatedAt: row.updatedAt.toISOString(),
        importedFromEnvAt: row.importedFromEnvAt?.toISOString()
      } : undefined
    });
  }

  private async readRuntimeSetting(descriptor: ControlDescriptor, context: ControlReadContext): Promise<ControlValueResponse> {
    if (descriptor.storage.kind !== 'runtime-setting') {
      throw new Error(`Control ${descriptor.id} is not backed by a runtime setting.`);
    }
    const account = isPlatformTransportSetting(descriptor.storage.key) ? '' : (await this.runtimeControlContext(context)).whatsAppAccountId;
    const setting = await this.findRuntimeSetting(descriptor.storage.key, account);
    const configured = isRecord(setting?.valueJson) ? setting.valueJson : {};
    const dbOverride = getPath(configured, descriptor.storage.path);
    const fallback = descriptor.defaultValue;
    const saved = dbOverride ?? fallback;
    // 12-08: the value the bot uses is the saved one moved into this account's traffic limits.
    const limited = isTrafficLimitedKey(descriptor.storage.key)
      ? await this.limitedDescriptor(descriptor, account) : { descriptor };
    const shown = limited.descriptor;
    const effective = limited.bounds && typeof saved === 'number' ? Math.min(limited.bounds.max, Math.max(limited.bounds.min, saved)) : saved;
    const outside = effective !== saved
      ? [`Saved as ${String(saved)}; platform pacing limits make it ${String(effective)} until they change.`] : [];
    return this.valueResponse(shown, effective, dbOverride !== undefined ? 'db' : 'default', {
      validationWarnings: [...validationWarnings(shown, effective), ...outside],
      dbOverride,
      lastChanged: setting ? {
        updatedAt: setting.updatedAt.toISOString(),
        importedFromEnvAt: setting.importedFromEnvAt?.toISOString()
      } : undefined
    });
  }

  private async readBotSetting(descriptor: ControlDescriptor): Promise<ControlValueResponse> {
    const key = descriptor.storage.kind === 'bot-setting' ? descriptor.storage.key : descriptor.id;
    const row = await this.db.botSetting.findUnique({ where: { key } });
    return this.valueResponse(descriptor, row?.valueJson ?? descriptor.defaultValue, row ? 'db' : 'default', {
      dbOverride: row?.valueJson,
      lastChanged: row ? { updatedAt: row.updatedAt.toISOString() } : undefined
    });
  }

  private async messageCatalogInput(descriptor: ControlDescriptor, context: ControlReadContext, session?: PluginManifestReadSession) {
    context = profileContext(context);
    if (descriptor.storage.kind !== 'message-catalog') throw httpError(400, 'Not a message catalog.');
    const runtime = await this.runtimeControlContext(context);
    const accountId = await this.catalogAccount(runtime.whatsAppAccountId, context.profileId);
    if (context.profileId) await this.assertUsableProfile(context.profileId, accountId);
    const { namespace, pluginId } = descriptor.storage;
    const manifest = pluginId ? await this.pluginManifest(pluginId, session) : undefined;
    if (pluginId && (!manifest || manifest.messageNamespace !== namespace)) throw httpError(503, 'The installed plugin message catalog is unavailable.');
    const defaults = namespacedCatalog(namespace, manifest?.defaultMessages ?? CORE_EN_MESSAGES);
    const seeds: Record<string, MessageCatalog> = { en: defaults };
    const scopeSeeds: Record<string, MessageCatalog> = {};
    if (!pluginId) seeds['pt-PT'] = namespacedCatalog(namespace, CORE_PT_PT_SECURITY_MESSAGES);
    const packs = await this.db.languagePackInstallation.findMany({ where: {
      whatsAppAccountId: accountId, enabled: true,
      OR: [{ scopeKind: 'GLOBAL', subjectId: 'global' }, ...(context.profileId ? [{ scopeKind: 'PROFILE' as const, subjectId: context.profileId }] : [])]
    }, orderBy: [{ scopeKind: 'asc' }, { installedAt: 'asc' }] });
    for (const pack of packs) {
      const catalog = isRecord(pack.catalogsJson) ? pack.catalogsJson[namespace] : undefined;
      if (!isRecord(catalog)) continue;
      const strings = Object.fromEntries(Object.entries(catalog).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
      const target = pack.scopeKind === 'PROFILE' ? scopeSeeds : seeds;
      target[pack.locale] = { ...target[pack.locale], ...namespacedCatalog(namespace, strings) };
    }
    return { runtime, accountId, namespace, seeds, scopeSeeds, defaults };
  }

  /**
   * Whose stored texts and packs a Bot Profile's messages are (Bot Profiles v2: any bot may edit a profile of the
   * shared library, and every bot reads its texts under the account that owns the profile). Until then, the bot's own.
   */
  private async catalogAccount(runtimeAccountId: string, profileId: string | undefined): Promise<string> {
    if (!profileId) return runtimeAccountId;
    const profile = await this.db.botProfile.findUnique({ where: { id: profileId }, select: { whatsAppAccountId: true } });
    return profile?.whatsAppAccountId ?? runtimeAccountId;
  }

  private async readMessageCatalog(descriptor: ControlDescriptor, context: ControlReadContext, session?: PluginManifestReadSession): Promise<ControlValueResponse> {
    const { accountId, namespace, seeds, scopeSeeds, defaults } = await this.messageCatalogInput(descriptor, context, session);
    const { row, messages } = await new MessageCatalogService(this.db, accountId).read(namespace, seeds, context.profileId, scopeSeeds);
    return this.valueResponse({ ...descriptor, ui: { ...descriptor.ui, textDefinitions: messageTextDefinitions(namespace, defaults) } },
      messages, row ? 'db' : 'default', { defaultValue: messages, dbOverride: row?.valueJson,
        lastChanged: row ? { updatedAt: row.updatedAt.toISOString() } : undefined });
  }

  private async patchMessageCatalog(descriptor: ControlDescriptor, patch: PatchControlInput): Promise<void> {
    if (!patch.fieldPath || !Object.hasOwn(patch, 'expectedValue') || patch.clear) throw httpError(400, 'Save one source message with its previous value.');
    const { runtime, accountId, namespace, seeds, scopeSeeds } = await this.messageCatalogInput(descriptor, patch);
    const scopeLocale = await this.scopeLocale(patch);
    const target: TextTranslationTarget = { kind: 'message-catalog', controlId: descriptor.id, runtimeBindingId: runtime.runtimeBindingId,
      namespace, ...(patch.profileId ? { profileId: patch.profileId } : {}) };
    await this.textTranslations.withLock(target, async () => {
      const { pending } = await new MessageCatalogService(this.db, accountId).save({ namespace, seeds, scopeSeeds, profileId: patch.profileId,
        fieldPath: patch.fieldPath!, expectedValue: patch.expectedValue, value: patch.value, scopeLocale });
      await this.textTranslations.schedule(target, pending);
    });
  }

  /**
   * The background half of a text save: translate the fields queued by saves, from a copy read now, then store the
   * translations under the save lock wherever the source is still the one translated.
   */
  private async translateSavedText(target: TextTranslationTarget, fieldIds: string[], commit: (done: string[]) => Promise<void>): Promise<void> {
    const runtime = await this.runtimeControlContext({ runtimeBindingId: target.runtimeBindingId });
    const scopeLocale = await this.scopeLocale({ runtimeBindingId: target.runtimeBindingId, ...(target.profileId ? { profileId: target.profileId } : {}) });
    if (target.kind === 'message-catalog') {
      const descriptor = await this.getControlDescriptor(target.controlId);
      const { accountId, namespace, seeds, scopeSeeds } = await this.messageCatalogInput(descriptor, { runtimeBindingId: target.runtimeBindingId, profileId: target.profileId });
      const catalogs = new MessageCatalogService(this.db, accountId);
      const copy = { messages: (await catalogs.read(namespace, seeds, target.profileId, scopeSeeds)).messages } as Record<string, unknown>;
      await translatePendingConfiguredText({ config: copy, namespace, scopeLocale, fieldIds,
        provider: async () => this.translationProvider ?? configuredTextTranslationProvider(this.db, this.appConfigForRuntime(runtime), { feature: namespace, profileId: target.profileId, accountId: runtime.whatsAppAccountId }) });
      await this.textTranslations.withLock(target, async () => {
        await commit(await catalogs.applyTranslations({ namespace, seeds, scopeSeeds, profileId: target.profileId,
          translated: copy.messages as Parameters<MessageCatalogService['applyTranslations']>[0]['translated'], fieldIds }));
      });
      for (const listener of this.backgroundChangeListeners) listener();
      return;
    }
    const manifest = await this.pluginManifest(target.pluginId);
    if (!manifest) throw httpError(503, `Plugin ${target.pluginId} is not installed.`);
    const read = () => this.db.pluginInstance.findUnique({ where: { pluginId_botProfileId: { pluginId: target.pluginId, botProfileId: target.profileId } },
      select: { id: true, configJson: true, enabled: true, updatedAt: true } });
    const snapshot = await read();
    const copy = cloneJsonRecord(snapshot?.configJson);
    await translatePendingConfiguredText({ config: copy, namespace: manifest.pluginId, scopeLocale, fieldIds,
      provider: async () => this.translationProvider ?? configuredTextTranslationProvider(this.db, this.appConfigForRuntime(runtime), { feature: manifest.pluginId, profileId: target.profileId, accountId: runtime.whatsAppAccountId }) });
    const stored = await this.textTranslations.withLock(target, async () => {
      const latest = await read();
      if (!latest) { await commit(fieldIds); return undefined; }
      const candidate = cloneJsonRecord(latest.configJson);
      const done = applyTranslatedConfiguredText({ config: candidate, translated: copy, namespace: manifest.pluginId, fieldIds });
      if (!isDeepStrictEqual(candidate, cloneJsonRecord(latest.configJson))) {
        // The plugin's own checks (lengths, template syntax, allowed variables) apply to translations too.
        manifest.configSchema.parse(await seedConfiguredPackMessages(this.db, runtime.whatsAppAccountId, target.profileId, manifest, cloneJsonRecord(candidate)));
        const result = await this.db.pluginInstance.updateMany({ where: { id: latest.id, updatedAt: latest.updatedAt }, data: { configJson: candidate as Prisma.InputJsonObject } });
        if (result.count !== 1) throw httpError(409, 'Configuration changed while translating.');
      }
      await commit(done);
      return done.length ? latest : undefined;
    });
    if (!stored) return;
    for (const listener of this.backgroundChangeListeners) listener();
    // Plugins that apply wording to WhatsApp (such as group descriptions in the community's language) need the new text.
    const manager = await this.scopeConfigurationManager(runtime, manifest);
    await manager.scopeConfigurationChanged(manifest, target.profileId, stored.enabled === true);
    if (manifest.configuration?.changedActionId) this.schedulePluginConfigurationAction(runtime, manifest.pluginId);
  }

  private async textTranslationTarget(descriptor: ControlDescriptor, context: ControlReadContext): Promise<TextTranslationTarget> {
    context = profileContext(context);
    const runtime = await this.runtimeControlContext(context);
    if (context.profileId) await this.assertUsableProfile(context.profileId, runtime.whatsAppAccountId);
    if (descriptor.storage.kind === 'plugin-profile-config') {
      if (!context.profileId) throw httpError(400, `Control ${descriptor.id} requires a Bot Profile.`);
      return { kind: 'plugin-profile-config', controlId: descriptor.id, runtimeBindingId: runtime.runtimeBindingId,
        pluginId: descriptor.storage.pluginId, profileId: context.profileId };
    }
    if (descriptor.storage.kind === 'message-catalog') {
      return { kind: 'message-catalog', controlId: descriptor.id, runtimeBindingId: runtime.runtimeBindingId,
        namespace: descriptor.storage.namespace, ...(context.profileId ? { profileId: context.profileId } : {}) };
    }
    throw httpError(400, `Control ${descriptor.id} has no translated text.`);
  }

  private async readPluginScopeConfig(descriptor: ControlDescriptor, context: ControlReadContext, session?: PluginManifestReadSession): Promise<ControlValueResponse> {
    if (descriptor.storage.kind !== 'plugin-profile-config') {
      return this.valueResponse(descriptor, descriptor.defaultValue, 'internal', {});
    }
    const runtime = await this.runtimeControlContext(context);
    const profileId = context.profileId;
    const topLevelEnablement = isTopLevelPluginEnablementControl(descriptor);
    const defaultConfig = await this.pluginDefaultConfig(descriptor.storage.pluginId, session, runtime.whatsAppAccountId, profileId);
    const staticDefaultValue = topLevelEnablement ? false : getPath(defaultConfig, descriptor.storage.path) ?? descriptor.defaultValue;
    if (!profileId) {
      return this.valueResponse(descriptor, staticDefaultValue, 'default', {
        defaultValue: staticDefaultValue,
        validationWarnings: ['Choose a Bot Profile to view or change plugin configuration.']
      });
    }
    await this.assertUsableProfile(profileId, runtime.whatsAppAccountId);
    const [contextualDefault, dynamicOptions] = await Promise.all([
      this.contextualPluginDefaultValue(descriptor, runtime, profileId, staticDefaultValue),
      this.dynamicOptionsForPluginControl(descriptor, runtime, profileId)
    ]);
    const defaultValue = await this.seededDefaultInScopeLocale(descriptor.storage.pluginId, profileId, contextualDefault, context, session);
    const row = await this.db.pluginInstance.findUnique({
      where: {
        pluginId_botProfileId: {
          pluginId: descriptor.storage.pluginId,
          botProfileId: profileId
        }
      },
      select: { configJson: true, enabled: true, updatedAt: true }
    });
    const configured = topLevelEnablement
      ? row?.enabled
      : isRecord(row?.configJson) ? getPath(row.configJson, descriptor.storage.path) : undefined;
    const manifest = descriptor.storage.path === 'messages' && configured ? await this.pluginManifest(descriptor.storage.pluginId, session) : undefined;
    const effective = manifest?.configuration?.configuredMessages
      ? (await seedConfiguredPackMessages(this.db, runtime.whatsAppAccountId, profileId, manifest, { messages: configured })).messages
      : configured ?? defaultValue;
    const capabilityWarnings: string[] = [];
    if (descriptor.ui.dynamicOptions?.source === 'workspace-capabilities') {
      if (!dynamicOptions?.length) capabilityWarnings.push('The capability catalog is unavailable or stale. Existing selections are preserved; refresh the Workspace connection before adding permissions.');
      const selected = Array.isArray(effective) ? effective.filter((value): value is string => typeof value === 'string') : [];
      for (const value of selected) {
        if (!dynamicOptions?.some(option => option.value === value)) {
          capabilityWarnings.push(`Selected capability is not in the current catalog: ${value}`);
          dynamicOptions?.push({ value, label: value, reference: 'Unavailable in current catalog', disabled: true });
        }
      }
    }
    return this.valueResponse(descriptor, effective, configured !== undefined ? 'db' : 'default', {
      defaultValue,
      dynamicOptions,
      ...(capabilityWarnings.length ? { validationWarnings: capabilityWarnings } : {}),
      dbOverride: configured,
      lastChanged: row?.updatedAt ? { updatedAt: row.updatedAt.toISOString() } : undefined
    });
  }

  private async contextualPluginDefaultValue(
    descriptor: ControlDescriptor,
    runtime: RuntimeControlContext,
    profileId: string,
    staticDefaultValue: unknown
  ): Promise<unknown> {
    if (descriptor.ui.defaultSource === 'community-announcement-group') {
      const defaultGroupWid = await defaultCommunityAnnouncementGroupWidForProfile({
        db: this.db,
        runtimeBindingId: runtime.runtimeBindingId,
        profileId
      }).catch(() => undefined);
      return defaultGroupWid ?? staticDefaultValue;
    }
    return staticDefaultValue;
  }

  private async dynamicOptionsForPluginControl(
    descriptor: ControlDescriptor,
    runtime: RuntimeControlContext,
    profileId: string
  ): Promise<ControlValueOption[] | undefined> {
    if (descriptor.ui.dynamicOptions?.source === 'workspace-capabilities') {
      if (descriptor.storage.kind !== 'plugin-profile-config') return [];
      const binding = await this.db.runtimeBindingConfig.findUnique({ where: { runtimeBindingId: runtime.runtimeBindingId }, select: { configJson: true } });
      const config = { ...runtime.envMap, ...(isRecord(binding?.configJson) ? binding.configJson : {}) };
      const installationId = config.WORKSPACE_CONNECTOR_INSTALLATION_ID;
      if (typeof installationId !== 'string' || !installationId) return [];
      const record = await this.db.pluginDataRecord.findFirst({ where: {
        pluginId: descriptor.storage.pluginId, unitId: null,
        key: workspaceCapabilityOptionsKey(runtime.whatsAppAccountId, installationId)
      }, select: { valueJson: true } });
      const snapshot = workspaceCapabilityOptionsSchema.safeParse(record?.valueJson);
      if (!snapshot.success || snapshot.data.accountId !== runtime.whatsAppAccountId
        || snapshot.data.installationId !== installationId
        || snapshot.data.baseUrl !== String(config.WORKSPACE_CONNECTOR_BASE_URL ?? '').replace(/\/$/u, '')
        || Date.now() - Date.parse(snapshot.data.capturedAt) > 5 * 60_000
        || Date.parse(snapshot.data.capturedAt) > Date.now() + 60_000) return [];
      return snapshot.data.options;
    }
    if (descriptor.ui.dynamicOptions?.source === 'command-inventory') {
      return this.commandInventoryOptions(runtime, descriptor.ui.dynamicOptions);
    }
    if (descriptor.ui.dynamicOptions?.source === 'command-families') {
      return this.commandFamilyOptions(runtime, descriptor.ui.dynamicOptions);
    }
    if (descriptor.ui.widget !== 'entity-picker' || descriptor.ui.label !== 'Group') {
      return undefined;
    }
    const owner = await this.db.unitProfile.findUnique({ where: { profileId }, select: { unitId: true } });
    if (!owner) return [];
    const groups = await new PluginScopeResolver(
      this.db,
      runtime.whatsAppAccountId,
      runtime.runtimeBindingId
    ).resolveGroupsForEffectiveScope(owner.unitId).catch(() => []);
    return groups.map((group) => {
      const label = group.groupDisplayName?.trim() || group.groupWid;
      return {
        value: group.groupWid,
        label,
        reference: group.groupWid,
        searchText: `${label} ${group.groupWid}`
      };
    });
  }

  private async commandInventoryOptions(
    runtime: RuntimeControlContext,
    hint: NonNullable<ControlDescriptor['ui']['dynamicOptions']>
  ): Promise<ControlValueOption[]> {
    const commands = await this.commandInventoryForOptions(runtime);
    return commands
      .filter((command) => commandMatchesDynamicOptionFilter(command, hint.filter))
      .map((command) => ({
        value: command.command,
        label: command.command,
        reference: [
          command.familyKey,
          command.permission,
          command.dangerous ? 'dangerous' : ''
        ].filter(Boolean).join(' · '),
        searchText: [
          command.command,
          command.usage,
          command.familyKey,
          command.descriptionKey,
          command.permission,
          command.pluginId
        ].filter(Boolean).join(' ')
      }));
  }

  private async commandFamilyOptions(
    runtime: RuntimeControlContext,
    hint: NonNullable<ControlDescriptor['ui']['dynamicOptions']>
  ): Promise<ControlValueOption[]> {
    const commands = await this.commandInventoryForOptions(runtime);
    const families = new Map<string, { count: number; dangerous: boolean }>();
    for (const command of commands) {
      if (!command.familyKey || !commandMatchesDynamicOptionFilter(command, hint.filter)) {
        continue;
      }
      const existing = families.get(command.familyKey);
      families.set(command.familyKey, {
        count: (existing?.count ?? 0) + 1,
        dangerous: existing?.dangerous === true || command.dangerous
      });
    }
    return [...families.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([familyKey, summary]) => ({
        value: familyKey,
        label: familyKey,
        reference: `${summary.count} ${summary.count === 1 ? 'command' : 'commands'}${summary.dangerous ? ' · includes dangerous' : ''}`,
        searchText: familyKey
      }));
  }

  private async commandInventoryForOptions(runtime: RuntimeControlContext) {
    const operations = this.operations ?? new OperatorConsoleOperationsService(
      this.db,
      this.appConfigForRuntime(runtime),
      this.config.repoRoot
    );
    return operations.commandInventory({ runtimeBindingId: runtime.runtimeBindingId }).catch(() => []);
  }

  private valueResponse(
    descriptor: ControlDescriptor,
    effectiveValue: unknown,
    source: ControlValueResponse['source'],
    extra: Partial<ControlValueResponse>
  ): ControlValueResponse {
    const redacted = descriptor.sensitivity.sensitive;
    const { defaultValue: explicitDefaultValue, ...restExtra } = extra;
    const defaultValue = explicitDefaultValue ?? descriptor.defaultValue;
    return {
      descriptor,
      effectiveValue: redacted ? secretState(effectiveValue) : effectiveValue,
      defaultValue: redacted ? secretState(defaultValue) : defaultValue,
      source,
      restartRequirement: descriptor.restartRequirement,
      redacted,
      validationWarnings: validationWarnings(descriptor, effectiveValue),
      ...restExtra,
      envFallback: redacted && restExtra.envFallback !== undefined ? secretState(restExtra.envFallback) : restExtra.envFallback,
      dbOverride: redacted && restExtra.dbOverride !== undefined ? secretState(restExtra.dbOverride) : restExtra.dbOverride
    };
  }

  private async patchComposeEnv(descriptor: ControlDescriptor, value: unknown): Promise<void> {
    if (descriptor.storage.kind !== 'compose-env') return;
    const envFile = selectedBotEnvFile(process.env);
    const text = readEnvText(this.envPath(envFile), this.config.exampleEnvPath);
    writeEnvFile(this.envPath(envFile), text, { [descriptor.storage.key]: value === undefined ? '' : serializeEnvValue(value) }, [descriptor.storage.key]);
  }

  private async patchRuntimeBindingConfig(key: string, value: unknown, context: PatchControlInput): Promise<void> {
    const runtime = await this.runtimeControlContext(context);
    const envFile = runtime.envFile;
    if (!envFile) {
      throw new Error('The selected bot does not have a runtime env file.');
    }
    await this.db.whatsAppSession.upsert({
      where: { id: runtime.whatsAppSessionId },
      create: {
        id: runtime.whatsAppSessionId,
        localAuthPath: runtime.envMap.WA_LOCAL_AUTH_PATH ?? this.appConfig.WA_LOCAL_AUTH_PATH
      },
      update: {
        localAuthPath: runtime.envMap.WA_LOCAL_AUTH_PATH ?? this.appConfig.WA_LOCAL_AUTH_PATH
      }
    });
    await this.db.whatsAppAccount.upsert({
      where: { id: runtime.whatsAppAccountId },
      create: { id: runtime.whatsAppAccountId },
      update: {}
    });
    await this.db.runtimeBinding.upsert({
      where: { id: runtime.runtimeBindingId },
      create: {
        id: runtime.runtimeBindingId,
        whatsAppSessionId: runtime.whatsAppSessionId,
        whatsAppAccountId: runtime.whatsAppAccountId,
        envFile,
        appPort: Number(runtime.envMap.APP_PORT || runtime.appPort || this.appConfig.APP_PORT),
        appBaseUrl: runtime.envMap.APP_BASE_URL ?? runtime.appBaseUrl ?? this.appConfig.APP_BASE_URL
      },
      update: {
        whatsAppSessionId: runtime.whatsAppSessionId,
        whatsAppAccountId: runtime.whatsAppAccountId
      }
    });
    // A role key (START_ON_OPERATOR_CONSOLE_BOOT among the controls) is also read from the env file:
    // a row-only write is drift, and the console then refuses every start and restart of this bot.
    // Written first, so a failed env write leaves both as they were. Clearing the row needs no env
    // write: a key absent from the row is no override.
    const envPath = this.envPath(envFile);
    if (value !== undefined && Object.hasOwn(BINDING_CONFIG_DRIFT_DEFAULTS, key) && existsSync(envPath)) {
      writeEnvFile(envPath, readFileSync(envPath, 'utf8'), { [key]: serializeEnvValue(value) }, [key]);
    }
    const existing = await this.db.runtimeBindingConfig.findUnique({
      where: { runtimeBindingId: runtime.runtimeBindingId },
      select: { configJson: true }
    });
    const next = { ...(isRecord(existing?.configJson) ? existing.configJson : {}) };
    if (value === undefined) {
      delete next[key];
    } else {
      next[key] = value;
    }
    await this.db.runtimeBindingConfig.upsert({
      where: { runtimeBindingId: runtime.runtimeBindingId },
      create: {
        runtimeBindingId: runtime.runtimeBindingId,
        configJson: next as Prisma.InputJsonObject,
        restartRequirement: ConfigRestartRequirement.NO_RESTART
      },
      update: {
        configJson: next as Prisma.InputJsonObject,
        restartRequirement: ConfigRestartRequirement.NO_RESTART
      }
    });
  }

  private async patchRuntimeSetting(descriptor: ControlDescriptor, value: unknown, context: PatchControlInput): Promise<void> {
    if (descriptor.storage.kind !== 'runtime-setting') {
      throw new Error(`Control ${descriptor.id} is not backed by a runtime setting.`);
    }
    const { key, path } = descriptor.storage;
    const runtime = isPlatformTransportSetting(key) ? undefined : await this.runtimeControlContext(context);
    await this.writeRuntimeSetting(runtime, key, (current) => {
      setPath(current, path, value);
      return current;
    });
  }

  private async writeRuntimeSetting(runtime: RuntimeControlContext | undefined, key: string, update: (current: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
    await this.writeRuntimeSettings(runtime, [{ key, update }]);
  }

  /** Writes several runtime settings in one transaction, locking them in key order. */
  private async writeRuntimeSettings(
    runtime: RuntimeControlContext | undefined,
    entries: ReadonlyArray<{ key: string; update: (current: Record<string, unknown>) => Record<string, unknown> }>
  ): Promise<void> {
    await this.db.$transaction(async (tx) => {
      for (const { key, update } of [...entries].sort((left, right) => left.key.localeCompare(right.key))) {
        const account = isPlatformTransportSetting(key) ? null : runtime?.whatsAppAccountId;
        if (account === undefined) throw httpError(400, 'Select an account.');
        const lockKey = `operator-console:runtime-setting:${account ?? 'platform'}:${key}`;
        await tx.$executeRaw(
          Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 6912473::bigint))`
        );
        const existing = await this.findRuntimeSetting(key, account ?? '', tx);
        const nextRecord = update({ ...(isRecord(existing?.valueJson) ? existing.valueJson : {}) });
        validateRuntimeSettingValue(key, nextRecord);
        const data = { valueJson: nextRecord as Prisma.InputJsonObject, restartRequirement: ConfigRestartRequirement.NO_RESTART };
        if (existing && existing.whatsAppAccountId === account) {
          await tx.runtimeSetting.update({ where: { id: existing.id }, data });
        } else {
          await tx.runtimeSetting.create({ data: { ...data, whatsAppAccountId: account, key, description: runtimeSettingDescription(key) } });
        }
      }
    });
    // After the commit, so the next read can't keep the limits from before it.
    if (entries.some((entry) => entry.key === TRAFFIC_LIMITS_SETTING_KEY)) this.trafficLimitsCache.delete('');
  }

  private async patchBotSetting(descriptor: ControlDescriptor, value: unknown): Promise<void> {
    if (descriptor.storage.kind !== 'bot-setting') return;
    const key = descriptor.storage.key;
    if (value === undefined) {
      await this.db.botSetting.deleteMany({ where: { key } });
      return;
    }
    if (descriptor?.sensitivity.sensitive) {
      await new BotSettingsService(this.db).setSecret(key, String(value), this.appConfig);
      return;
    }
    await this.db.botSetting.upsert({
      where: { key },
      create: { key, valueJson: value as Prisma.InputJsonValue },
      update: { valueJson: value as Prisma.InputJsonValue }
    });
  }

  private async patchPluginScopeConfig(descriptor: ControlDescriptor, context: PatchControlInput, value: unknown): Promise<void> {
    if (descriptor.storage.kind !== 'plugin-profile-config') return;
    const runtime = await this.runtimeControlContext(context);
    const profileId = context.profileId;
    if (!profileId) {
      throw httpError(400, `Control ${descriptor.id} requires a Bot Profile.`);
    }
    await this.assertUsableProfile(profileId, runtime.whatsAppAccountId);
    const manifest = await this.pluginManifest(descriptor.storage.pluginId);
    if (!manifest) {
      throw httpError(400, `Unknown plugin: ${descriptor.storage.pluginId}`);
    }
    if (isTopLevelPluginEnablementControl(descriptor)) {
      const enabled = value === undefined ? false : z.boolean().parse(value);
      const manager = await this.scopeConfigurationManager(runtime, manifest);
      await manager.setEnabled(descriptor.storage.pluginId, profileId, enabled);
      if (enabled && manifest.configuration?.changedActionId) {
        this.schedulePluginConfigurationAction(runtime, manifest.pluginId);
      }
      return;
    }
    const storage = descriptor.storage;
    const target: TextTranslationTarget = { kind: 'plugin-profile-config', controlId: descriptor.id, runtimeBindingId: runtime.runtimeBindingId,
      pluginId: storage.pluginId, profileId };
    // Saves and background translations of this plugin's settings take turns, so neither overwrites the other.
    const saved = await this.textTranslations.withLock(target, async () => {
      const existing = await this.db.pluginInstance.findUnique({
        where: {
          pluginId_botProfileId: {
            pluginId: storage.pluginId,
            botProfileId: profileId
          }
        },
        select: { id: true, configJson: true, enabled: true, updatedAt: true }
      });
      const stored = cloneJsonRecord(existing?.configJson);
      const next = storage.path === 'messages'
        ? await seedConfiguredPackMessages(this.db, runtime.whatsAppAccountId, profileId, manifest, stored) : stored;
      // Compare against the same effective default the editor was shown, including
      // first-time setup where no stored control value exists yet.
      if (getPath(next, storage.path) === undefined && Object.hasOwn(context, 'expectedValue')) {
        const defaults = await this.pluginDefaultConfig(storage.pluginId, undefined, runtime.whatsAppAccountId, profileId);
        const fallback = await this.seededDefaultInScopeLocale(storage.pluginId, profileId,
          await this.contextualPluginDefaultValue(descriptor, runtime, profileId, getPath(defaults, storage.path) ?? descriptor.defaultValue), context);
        setPath(next, storage.path, structuredClone(fallback));
      }
      if (descriptor.ui.dynamicOptions?.source === 'workspace-capabilities' && value !== undefined) {
        const options = await this.dynamicOptionsForPluginControl(descriptor, runtime, profileId) ?? [];
        const previous = getPath(next, storage.path);
        const retained = Array.isArray(previous) ? previous : [];
        if (!Array.isArray(value) || value.some(item => !retained.includes(item) && !options.some(option => option.value === item))) {
          throw httpError(400, 'Select permissions from the current Workspace capability catalog.');
        }
      }
      if (context.fieldPath) {
        const root = getPath(next, storage.path);
        for (const guard of context.fieldGuards ?? []) {
          const actual = guard.path.reduce<unknown>((value, key) => value && typeof value === 'object' && Object.hasOwn(value, key) ? (value as Record<string | number, unknown>)[key] : undefined, root);
          if (actual !== guard.expectedValue) throw httpError(409, 'This item moved or was renamed. Your draft has been kept; reopen it before saving.');
        }
        let parent = root as Record<string | number, unknown>;
        for (const segment of context.fieldPath.slice(0, -1)) {
          if (!parent || typeof parent !== 'object' || !Object.hasOwn(parent, segment)) throw httpError(409, 'This item changed. Reopen it before saving.');
          parent = parent[segment] as Record<string | number, unknown>;
        }
        const key = context.fieldPath.at(-1)!;
        if (!parent || typeof parent !== 'object' || !isDeepStrictEqual(parent[key] ?? null, context.expectedValue)) {
          throw httpError(409, 'This text was edited elsewhere. Your draft has been kept; reopen the item to review the saved version.');
        }
        parent[key] = value;
      } else {
        // Translations change in the background, so only the authored wording can conflict.
        if (Object.hasOwn(context, 'expectedValue')
          && !isDeepStrictEqual(authoredConfiguredText(getPath(next, storage.path)), authoredConfiguredText(context.expectedValue))) {
          throw httpError(409, 'These settings changed elsewhere. Your draft has been kept.');
        }
        setPath(next, storage.path, value);
      }
      const validatedInput = manifest.unitClock?.timezoneConfigPaths.length
        ? bindUnitClockDefaults(next, manifest.unitClock, (await new UnitClockService(this.db, runtime.whatsAppAccountId).clockFor(profileId)).timezone)
        : next;
      // 12-09: an old translation never blocks a save whose source wording is valid (sourceWordingFallback.ts).
      const translatable = Boolean(manifest.configuration?.configuredMessages || manifest.configuration?.localizedText);
      const previousSeeded = translatable
        ? await seedConfiguredPackMessages(this.db, runtime.whatsAppAccountId, profileId, manifest, cloneJsonRecord(existing?.configJson)) : undefined;
      const parseSettings = (config: Record<string, unknown>) => translatable
        ? parseKeepingSourceWording({ parse: (candidate) => manifest.configSchema.parse(candidate), config, namespace: manifest.pluginId,
          previous: previousSeeded })
        : manifest.configSchema.parse(config);
      let parsed = preserveStoredUnitClockDefaults(parseSettings(await seedConfiguredPackMessages(this.db, runtime.whatsAppAccountId, profileId, manifest, validatedInput)), manifest.unitClock, cloneJsonRecord(existing?.configJson));
      if (!isRecord(parsed)) {
        throw httpError(400, `Plugin ${storage.pluginId} config schema must resolve to an object.`);
      }
      // Text this scope has not stored yet is a seed: it starts in the scope's language.
      const scopeLocale = translatable ? await this.scopeLocale(context) : undefined;
      if (scopeLocale) sourceSeededTextInLocale(parsed, existing?.configJson ?? undefined, scopeLocale);
      if (translatable) {
        const wording = { config: parsed, namespace: manifest.pluginId, scopeLocale: scopeLocale! };
        if (context.fieldPath) {
          deferConfiguredFieldTranslation({ ...wording, sourceLocale: context.sourceLocale,
            fieldPath: [...storage.path.split('.'), ...context.fieldPath] });
        } else {
          const previous = parsedPrevious(() => manifest.configSchema.parse(structuredClone(previousSeeded!)), previousSeeded!);
          saveChangedPluginText({ ...wording, previous: seededPrevious(previous, existing?.configJson, scopeLocale!) });
        }
        parsed = preserveStoredUnitClockDefaults(parseSettings(parsed), manifest.unitClock, cloneJsonRecord(existing?.configJson));
      } else if (context.translateFromSource) {
        throw httpError(400, 'This plugin does not support localized settings.');
      }
      const publicMessages = manifest.configuration?.configuredMessages
        ? (await seedConfiguredPackMessages(this.db, runtime.whatsAppAccountId, profileId, manifest, {})).messages : undefined;
      const forStorage = compactConfiguredMessages(parsed, publicMessages, cloneJsonRecord(existing?.configJson).messages);
      if (existing) {
        const result = await this.db.pluginInstance.updateMany({
          where: { id: existing.id, updatedAt: existing.updatedAt },
          data: { configJson: forStorage as Prisma.InputJsonObject }
        });
        if (result.count !== 1) throw httpError(409, 'Configuration changed while saving. Your draft has been kept; retry the edit.');
      } else await this.db.pluginInstance.create({
        data: {
          pluginId: storage.pluginId,
          botProfileId: profileId,
          enabled: false,
          configJson: forStorage as Prisma.InputJsonObject
        }
      }).catch((error: unknown) => {
        if (isRecord(error) && error.code === 'P2002') throw httpError(409, 'Configuration was created elsewhere. Your draft has been kept; reopen it before saving.');
        throw error;
      });
      return { parsed, enabled: existing?.enabled === true };
    });
    const parsed = saved.parsed;
    // The settings page writes config directly. Plugins such as the group
    // administration assistant apply that config from profile.configuration.changed,
    // which PluginManager.configure queues and this path otherwise skipped.
    const manager = await this.scopeConfigurationManager(runtime, manifest);
    await manager.scopeConfigurationChanged(manifest, profileId, saved.enabled);
    if (manifest.configuration?.changedActionId) {
      this.schedulePluginConfigurationAction(runtime, manifest.pluginId);
    }
  }

  private async scopeConfigurationManager(runtime: RuntimeControlContext, manifest: PluginManifest) {
    const observers = new Map(PLUGIN_MANIFESTS.map(item => [item.pluginId, item]));
    if (this.hasInstallationModel()) {
      const installed = await this.db.pluginInstallation.findMany({
        where: { status: PluginInstallationStatus.INSTALLED }, select: { pluginId: true, packageManifestJson: true }
      });
      for (const item of installed) {
        const metadata = pluginPackageManifestSchema.safeParse(item.packageManifestJson);
        if (metadata.success && metadata.data.backgroundJobs?.includes('profile.help.changed') && item.pluginId !== manifest.pluginId) {
          const observer = await this.pluginManifest(item.pluginId);
          if (observer) observers.set(item.pluginId, observer);
        }
      }
    }
    observers.set(manifest.pluginId, manifest);
    return new PluginManager(this.db, [...observers.values()], undefined, {
      ...pluginManagerOptionsFromConfig(this.appConfigForRuntime(runtime)), runtimeBindingId: runtime.runtimeBindingId,
      whatsAppAccountId: runtime.whatsAppAccountId
    });
  }

  private schedulePluginConfigurationAction(runtime: RuntimeControlContext, pluginId: string): void {
    const operations = this.operations;
    if (!operations) {
      return;
    }
    const runtimeBindingId = runtime.runtimeBindingId;
    const key = `${runtimeBindingId}:${pluginId}`;
    const now = Date.now();
    const pending = this.configurationActionsByRuntime.get(key);
    if (pending) {
      // The waiting (or running) action takes this change too: a running one is followed by one more run.
      pending.lastRequestAt = now;
      pending.firstPendingAt ??= now;
      return;
    }
    const state: ConfigurationActionState = { firstPendingAt: now, lastRequestAt: now };
    this.configurationActionsByRuntime.set(key, state);
    const quietMs = this.configurationActionQuietMs;
    const maxWaitMs = this.configurationActionMaxWaitMs;
    const settle = async (): Promise<void> => {
      for (;;) {
        const wait = Math.min(state.lastRequestAt + quietMs, (state.firstPendingAt ?? state.lastRequestAt) + maxWaitMs) - Date.now();
        if (wait <= 0) return;
        await new Promise<void>(resolve => setTimeout(resolve, wait).unref?.());
      }
    };
    const recover = async (): Promise<void> => {
      for (;;) {
        await settle();
        state.firstPendingAt = undefined;
        try {
          await operations.runPluginConfigurationAction(runtimeBindingId, pluginId);
        } catch {
          // Recovery is best-effort and must not turn an already-persisted config save into a failed request.
        }
        if (state.firstPendingAt === undefined) {
          // Checked and removed in one step: a change saved from now on starts a new wait.
          if (this.configurationActionsByRuntime.get(key) === state) this.configurationActionsByRuntime.delete(key);
          return;
        }
      }
    };
    void recover();
  }

  private async assertUsableProfile(profileId: string, whatsAppAccountId: string): Promise<void> {
    const scope = await this.db.botProfile.findFirst({
      where: { id: profileId, ...usableProfileWhere(whatsAppAccountId) },
      select: { id: true }
    });
    if (!scope) throw httpError(404, `Bot Profile not found: ${profileId}`);
  }

  /** A default shown or stored for a scope starts in the scope's language when the plugin ships it. */
  private async seededDefaultInScopeLocale(pluginId: string, profileId: string, value: unknown, context: ControlReadContext, session?: PluginManifestReadSession): Promise<unknown> {
    if (value === undefined || value === null || typeof value !== 'object') return value;
    const manifest = await this.pluginManifest(pluginId, session);
    if (!manifest?.configuration?.localizedText) return value;
    const seeded = structuredClone(value);
    sourceSeededTextInLocale(seeded, undefined, await this.scopeLocale({ ...context, profileId }));
    return seeded;
  }

  private async pluginDefaultConfig(pluginId: string, session?: PluginManifestReadSession, accountId?: string, profileId?: string): Promise<Record<string, unknown>> {
    const manifest = await this.pluginManifest(pluginId, session);
    if (!manifest) {
      return {};
    }
    const defaults = accountId && profileId ? await seedConfiguredPackMessages(this.db, accountId, profileId, manifest, {}) : {};
    const parsed = manifest.configSchema.safeParse(defaults);
    return parsed.success && isRecord(parsed.data) ? parsed.data : {};
  }

  private async allControls(): Promise<ControlDescriptor[]> {
    return dedupeControls([
      ...this.staticControls.filter((control) => !isDerivedClockControl(control, getPluginManifest)),
      ...await this.installedPackageControls()
    ]).sort(byOrder);
  }

  private async installedPackageControls(): Promise<ControlDescriptor[]> {
    if (!this.hasInstallationModel()) {
      return [];
    }
    try {
      const installations = await this.db.pluginInstallation.findMany({
        where: { status: PluginInstallationStatus.INSTALLED },
        orderBy: [{ pluginId: 'asc' }, { installedAt: 'desc' }]
      });
      const controls: ControlDescriptor[] = [];
      const seenPlugins = new Set<string>();
      for (const installation of installations) {
        if (seenPlugins.has(installation.pluginId)) {
          continue;
        }
        seenPlugins.add(installation.pluginId);
        const packageManifest = pluginPackageManifestSchema.safeParse(installation.packageManifestJson);
        if (!packageManifest.success) {
          continue;
        }
        controls.push(...pluginPackageControlDescriptors({
          pluginId: packageManifest.data.pluginId,
          pluginName: packageManifest.data.name,
          operatorConsole: packageManifest.data.operatorConsole,
          unitClock: packageManifest.data.unitClock
        }));
        controls.push(...installedPluginPanelDescriptors(packageManifest.data));
        controls.push(...pluginQueuePriorityDescriptors(packageManifest.data));
        if (!packageManifest.data.configuration?.configuredMessages) {
          controls.push(messageCatalogControl(packageManifest.data.messageNamespace, packageManifest.data.pluginId));
        }
      }
      return controls;
    } catch {
      return [];
    }
  }

  private async pluginManifest(pluginId: string, session?: PluginManifestReadSession): Promise<PluginManifest | undefined> {
    const local = getPluginManifest(pluginId);
    if (local) {
      return local;
    }
    if (!this.hasInstallationModel()) {
      return undefined;
    }
    const existing = session?.get(pluginId);
    if (existing) {
      return existing;
    }
    const manifest = this.installedPluginManifest(pluginId);
    session?.set(pluginId, manifest);
    return manifest;
  }

  private async installedPluginManifest(pluginId: string): Promise<PluginManifest | undefined> {
    try {
      return (await loadConsolePluginSource(this.db, this.appConfig, pluginId))?.plugin.manifest;
    } catch {
      return undefined;
    }
  }

  private hasInstallationModel(): boolean {
    const model = (this.db as PrismaClient & { pluginInstallation?: { findMany?: unknown } }).pluginInstallation;
    return typeof model?.findMany === 'function';
  }

  private async runtimeControlContext(context: ControlReadContext | PatchControlInput): Promise<RuntimeControlContext> {
    const runtimeBindingId = context.runtimeBindingId?.trim();
    if (!runtimeBindingId) {
      throw httpError(400, 'Select a bot before using this control.');
    }
    const binding = await this.db.runtimeBinding.findUnique({
      where: { id: runtimeBindingId },
      select: {
        id: true,
        whatsAppSessionId: true,
        whatsAppAccountId: true,
        envFile: true,
        appPort: true,
        appBaseUrl: true
      }
    });
    if (!binding) {
      throw httpError(404, `Unknown bot: ${runtimeBindingId}`);
    }
    const envMap = binding.envFile ? readEnvMap(this.envPath(binding.envFile), this.config.exampleEnvPath) : {};
    return {
      runtimeBindingId: binding.id,
      whatsAppSessionId: binding.whatsAppSessionId,
      whatsAppAccountId: binding.whatsAppAccountId,
      ...(binding.envFile ? { envFile: binding.envFile } : {}),
      appPort: binding.appPort,
      appBaseUrl: binding.appBaseUrl,
      envMap
    };
  }

  private appConfigForRuntime(runtime: RuntimeControlContext): AppConfig {
    return {
      ...this.appConfig,
      WHATSAPP_ACCOUNT_ID: runtime.whatsAppAccountId,
      RUNTIME_BINDING_ID: runtime.runtimeBindingId
    };
  }

  /** 12-08: this account's traffic limits (or the platform's), the defaults where none are set. */
  private accountTrafficLimits(whatsAppAccountId: string): Promise<TrafficLimits> {
    const cached = this.trafficLimitsCache.get(whatsAppAccountId);
    if (cached && cached.expiresAtMs > Date.now()) return cached.value;
    const value = this.findRuntimeSetting(TRAFFIC_LIMITS_SETTING_KEY, whatsAppAccountId)
      .then((setting) => trafficLimitsFromSetting(setting?.valueJson));
    this.trafficLimitsCache.set(whatsAppAccountId, { expiresAtMs: Date.now() + 1_000, value });
    value.catch(() => this.trafficLimitsCache.delete(whatsAppAccountId));
    return value;
  }

  /**
   * 12-08: a traffic setting's control takes its account's limits as its lowest and highest value; a limit's lowest
   * can't pass its highest, nor the other way round. `bounds` is what the bots clamp the setting into.
   */
  private async limitedDescriptor(descriptor: ControlDescriptor, whatsAppAccountId: string): Promise<{ descriptor: ControlDescriptor; bounds?: TrafficLimitBounds }> {
    if (descriptor.storage.kind !== 'runtime-setting' || descriptor.schema.type !== 'number') return { descriptor };
    const limits = await this.accountTrafficLimits(whatsAppAccountId);
    const policy = TRAFFIC_LIMITED_SETTING_KEYS[descriptor.storage.key];
    if (policy) {
      const bounds = (limits[policy] as Record<string, TrafficLimitBounds>)[descriptor.storage.path];
      return bounds ? { descriptor: { ...descriptor, schema: { ...descriptor.schema, min: bounds.min, max: bounds.max } }, bounds } : { descriptor };
    }
    const [limitPolicy, key, end] = descriptor.storage.path.split('.');
    const pair = limits[limitPolicy as TrafficLimitPolicy] ? (limits[limitPolicy as TrafficLimitPolicy] as Record<string, TrafficLimitBounds>)[key ?? ''] : undefined;
    if (!pair) return { descriptor };
    return { descriptor: { ...descriptor, schema: end === 'min' ? { ...descriptor.schema, max: pair.max } : { ...descriptor.schema, min: pair.min } } };
  }

  private async findRuntimeSetting(
    key: string,
    whatsAppAccountId: string,
    client: Pick<PrismaClient, 'runtimeSetting'> = this.db
  ) {
    const accountSetting = isPlatformTransportSetting(key) ? null : await client.runtimeSetting.findUnique({
      where: {
        whatsAppAccountId_key: {
          whatsAppAccountId,
          key
        }
      }
    });
    if (accountSetting) {
      return accountSetting;
    }
    return client.runtimeSetting.findFirst({
      where: {
        key,
        whatsAppAccountId: null
      },
      orderBy: { updatedAt: 'desc' }
    });
  }

  private envPath(envFile: string): string {
    return `${this.config.runtimeRoot ?? this.config.repoRoot}/${envFile}`;
  }
}

function isTrafficLimitedKey(key: string): boolean {
  return key === TRAFFIC_LIMITS_SETTING_KEY || Object.hasOwn(TRAFFIC_LIMITED_SETTING_KEYS, key);
}

function runtimeSettingDescription(key: string): string {
  const label = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[._-]+/g, ' ')
    .trim()
    .toLowerCase();
  return `Live ${label || 'runtime setting'} for this account.`;
}

export function validateValue(descriptor: ControlDescriptor, value: unknown): unknown {
  if (value === undefined) return undefined;
  const schema = descriptor.schema;
  if (schema.type === 'boolean') return z.boolean().parse(value);
  // 12-10: an object control (a localized text, saved whole by a structured list's shared field) is checked by its owner's schema.
  // A localized text may also be a plain string (one text for every language), as object controls took before #368.
  if (schema.type === 'object') {
    if (!isRecord(value) && typeof value !== 'string') throw httpError(400, `${descriptor.label} must be a text or an object.`);
    return value;
  }
  if (schema.type === 'number') {
    const parsed = z.coerce.number().int().parse(value);
    if (schema.min !== undefined && parsed < schema.min) {
      throw httpError(400, `${descriptor.label} must be at least ${schema.min}.`);
    }
    if (schema.max !== undefined && parsed > schema.max) {
      throw httpError(400, `${descriptor.label} must be at most ${schema.max}.`);
    }
    return parsed;
  }
  if (schema.type === 'array') return z.array(z.unknown()).parse(value);
  if (schema.type === 'enum') {
    const parsed = z.string().parse(value);
    if (!schema.enum?.some((option) => option.value === parsed)) {
      throw httpError(400, `${descriptor.label} must be one of: ${schema.enum?.map((option) => option.value).join(', ')}.`);
    }
    return parsed;
  }
  const parsed = z.string().parse(value);
  if (schema.format === 'url' && parsed && !z.string().url().safeParse(parsed).success) {
    throw httpError(400, `${descriptor.label} must be a valid URL.`);
  }
  if (schema.format === 'timezone' && parsed && !isValidTimeZone(parsed)) {
    throw httpError(400, `${descriptor.label} must be a valid IANA timezone.`);
  }
  if (schema.type === 'secret' && schema.min && parsed && parsed.length < schema.min) {
    throw httpError(400, `${descriptor.label} must be at least ${schema.min} characters.`);
  }
  return parsed;
}

function commandMatchesDynamicOptionFilter(
  command: OperatorConsoleCommandSummary,
  filter: NonNullable<ControlDescriptor['ui']['dynamicOptions']>['filter']
): boolean {
  if (filter?.newcomerGuideEligible && !command.newcomerGuideEligible) {
    return false;
  }
  return filter?.includeDangerous === true || !command.dangerous;
}

function validationWarnings(descriptor: ControlDescriptor, value: unknown): string[] {
  if (descriptor.schema.format === 'url' && typeof value === 'string' && value && !z.string().url().safeParse(value).success) {
    return ['Invalid URL.'];
  }
  if (descriptor.schema.format === 'timezone' && typeof value === 'string' && value && !isValidTimeZone(value)) {
    return ['Invalid IANA timezone.'];
  }
  return [];
}

function isValidTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

function secretState(value: unknown): { configured: boolean } {
  return { configured: value !== undefined && value !== null && String(value).length > 0 };
}

function serializeEnvValue(value: unknown): string {
  if (Array.isArray(value)) return value.join(',');
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value ?? '');
}

function matches(item: { id: string; label?: string | undefined; description: string; domain: string; section: string }, query: string): boolean {
  return [item.id, item.label, item.description, item.domain, item.section]
    .filter(Boolean)
    .some((value) => String(value).toLowerCase().includes(query));
}

function byOrder<T extends { domain: string; section: string; order: number; id: string }>(left: T, right: T): number {
  return left.domain.localeCompare(right.domain) ||
    left.section.localeCompare(right.section) ||
    left.order - right.order ||
    left.id.localeCompare(right.id);
}

function dedupeControls(controls: ControlDescriptor[]): ControlDescriptor[] {
  const seen = new Set<string>();
  const deduped: ControlDescriptor[] = [];
  for (const control of controls) {
    if (seen.has(control.id)) {
      continue;
    }
    seen.add(control.id);
    deduped.push(control);
  }
  return deduped;
}

function isTopLevelPluginEnablementControl(control: ControlDescriptor): boolean {
  return control.storage.kind === 'plugin-profile-config' &&
    control.storage.path === 'enabled' &&
    control.schema.type === 'boolean';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function cloneJsonRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

function getPath(value: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>((current, part) => isRecord(current) ? current[part] : undefined, value);
}

function mutationState(value: Record<string, unknown>, key: string): { configured: boolean; value: unknown } {
  return {
    configured: Object.hasOwn(value, key),
    value: cloneMutationValue(value[key])
  };
}

function controlAuditContext(
  descriptor: ControlDescriptor,
  patch: PatchControlInput
): ControlPatchMutationResult['auditContext'] {
  const runtimeScoped = descriptor.storage.kind === 'runtime-binding-config' ||
    descriptor.storage.kind === 'runtime-setting' ||
    descriptor.storage.kind === 'plugin-profile-config' || descriptor.storage.kind === 'message-catalog';
  const scopeScoped = descriptor.storage.kind === 'plugin-profile-config' || descriptor.storage.kind === 'message-catalog';
  return {
    clear: patch.clear === true,
    ...(runtimeScoped && patch.runtimeBindingId ? { runtimeBindingId: patch.runtimeBindingId } : {}),
    ...(scopeScoped && patch.profileId ? { profileId: patch.profileId } : {})
  };
}

function mutationStateAtPath(value: Record<string, unknown>, path: string): { configured: boolean; value: unknown } {
  const parts = path.split('.');
  let cursor: unknown = value;
  for (const part of parts.slice(0, -1)) {
    if (!isRecord(cursor) || !Object.hasOwn(cursor, part)) {
      return { configured: false, value: undefined };
    }
    cursor = cursor[part];
  }
  const leaf = parts.at(-1);
  if (!leaf || !isRecord(cursor)) {
    return { configured: false, value: undefined };
  }
  return mutationState(cursor, leaf);
}

function cloneMutationValue(value: unknown): unknown {
  if (value === undefined || value === null || typeof value !== 'object') {
    return value;
  }
  return JSON.parse(JSON.stringify(value)) as unknown;
}

function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.');
  let cursor = target;
  for (const part of parts.slice(0, -1)) {
    const next = cursor[part];
    if (!isRecord(next)) {
      cursor[part] = {};
    }
    cursor = cursor[part] as Record<string, unknown>;
  }
  const leaf = parts.at(-1);
  if (!leaf) return;
  if (value === undefined) {
    delete cursor[leaf];
  } else {
    cursor[leaf] = value;
  }
}

function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  const error = new Error(message) as Error & { statusCode: number };
  error.statusCode = statusCode;
  return error;
}

function isDerivedClockControl(control: ControlDescriptor, manifestFor: (pluginId: string) => PluginManifest | undefined): boolean {
  return control.storage.kind === 'plugin-profile-config'
    && (manifestFor(control.storage.pluginId)?.unitClock?.timezoneConfigPaths.includes(control.storage.path) ?? false);
}

/** The stored settings as the plugin reads them; stored settings it now refuses are compared as stored (12-09). */
function parsedPrevious(parse: () => unknown, seeded: Record<string, unknown>): Record<string, unknown> {
  try { return parse() as Record<string, unknown>; } catch { return seeded; }
}

/** Compare edits against the stored config as the editor showed it, seeds in the scope's language. */
function seededPrevious(previous: Record<string, unknown>, stored: unknown, scopeLocale: string): Record<string, unknown> {
  sourceSeededTextInLocale(previous, stored ?? undefined, scopeLocale);
  return previous;
}
