import path from 'node:path';
import { ConfigRestartRequirement, PluginInstallationStatus, Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { DEFAULT_BOT_ENV_FILE, normalizeComposeInfraMode, readEnvMap, readEnvText, selectedBotEnvFile, writeEnvFile } from '../envFile';
import type { OperatorConsoleConfig } from '../types';
import { composeEnvFileArgs, dockerComposeCommand } from '../processUtils';
import { prisma } from '../../db/prisma';
import { type AppConfig, loadConfig } from '../../config/runtimeConfig';
import { CHAT_ARCHIVE_POLICY_SETTING_KEY } from '../../config/configModel';
import { BotSettingsService } from '../../settings';
import { BUNDLED_OFFICIAL_PLUGIN_CONTROLS } from '../../../plugins/official';
import { BUNDLED_PLUGINS, getPluginManifest } from '../../pluginRuntime/registry';
import type { PluginManifest } from '../../pluginRuntime/manifest';
import { pluginLoadPolicyFromConfig } from '../../pluginRuntime/manager/pluginConfig';
import { pluginPackageManifestSchema } from '../../pluginRuntime/manager/pluginPackageManifest';
import { PluginRuntimeLoader } from '../../pluginRuntime/manager/pluginRuntimeLoader';
import { builtinActions } from './builtinActions';
import { builtinControls } from './builtinControls';
import { pluginPackageControlDescriptors } from './pluginPackageControls';
import type {
  ActionDescriptor,
  CatalogResponse,
  ControlDescriptor,
  ControlReadContext,
  ControlValueResponse,
  PatchControlInput
} from './types';

const controlPatchSchema = z.object({
  value: z.unknown().optional(),
  clear: z.boolean().optional(),
  scopeId: z.string().min(1).optional()
});

const PLATFORMS = [
  'compose-bootstrap',
  'container-runtime',
  'db-bot-profile-config',
  'db-runtime-setting',
  'db-bot-setting',
  'db-domain-state',
  'plugin-scope-config',
  'runtime-bridge-action',
  'docker-lifecycle-action',
  'internal'
] as const;

export class ControlCatalogService {
  private readonly appConfig: AppConfig;
  private readonly staticControls: ControlDescriptor[];
  private readonly actions: ActionDescriptor[];

  constructor(
    private readonly config: OperatorConsoleConfig,
    private readonly db: PrismaClient = prisma,
    appConfig: AppConfig = loadConfig()
  ) {
    this.appConfig = appConfig;
    this.staticControls = [...builtinControls, ...BUNDLED_OFFICIAL_PLUGIN_CONTROLS].sort(byOrder);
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

  async controlValue(id: string, context: ControlReadContext = {}): Promise<ControlValueResponse> {
    const descriptor = await this.getControlDescriptor(id);
    return this.readDescriptor(descriptor, context);
  }

  async patchControl(id: string, body: unknown): Promise<ControlValueResponse> {
    const descriptor = await this.getControlDescriptor(id);
    if (!descriptor.configurable) {
      throw httpError(400, `Control ${id} is not configurable.`);
    }
    const patch = controlPatchSchema.parse(body) satisfies PatchControlInput;
    const value = patch.clear ? undefined : validateValue(descriptor, patch.value);
    switch (descriptor.storage.kind) {
      case 'compose-env':
        await this.patchComposeEnv(descriptor, value);
        break;
      case 'bot-profile-config':
        await this.patchBotProfileConfig(descriptor.storage.key, value);
        break;
      case 'runtime-setting':
        await this.patchRuntimeSetting(descriptor.storage.key, descriptor.storage.path, value);
        break;
      case 'bot-setting':
        await this.patchBotSetting(descriptor, value);
        break;
      case 'plugin-scope-config':
        await this.patchPluginScopeConfig(descriptor, patch.scopeId, value);
        break;
      default:
        throw httpError(400, `Control ${id} is read-only or not directly patchable.`);
    }
    return this.readDescriptor(descriptor, { scopeId: patch.scopeId });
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
    const envMap = readEnvMap(path.resolve(this.config.repoRoot, envFile), this.config.exampleEnvPath);
    return normalizeComposeInfraMode(envMap.COMPOSE_INFRA_MODE);
  }

  private async readDescriptor(descriptor: ControlDescriptor, context: ControlReadContext = {}): Promise<ControlValueResponse> {
    switch (descriptor.storage.kind) {
      case 'compose-env':
        return this.readComposeEnv(descriptor);
      case 'bot-profile-config':
        return this.readBotProfileConfig(descriptor);
      case 'runtime-setting':
        return this.readRuntimeSetting(descriptor);
      case 'bot-setting':
        return this.readBotSetting(descriptor);
      case 'plugin-scope-config':
        return this.readPluginScopeConfig(descriptor, context.scopeId);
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

  private async readBotProfileConfig(descriptor: ControlDescriptor): Promise<ControlValueResponse> {
    const key = descriptor.storage.kind === 'bot-profile-config' ? descriptor.storage.key : descriptor.id;
    const row = await this.db.botProfileConfig.findUnique({
      where: { botProfileId: this.appConfig.BOT_PROFILE_ID },
      select: { configJson: true, updatedAt: true, importedFromEnvAt: true }
    });
    const dbOverride = isRecord(row?.configJson) ? row.configJson[key] : undefined;
    const envFile = selectedBotEnvFile(process.env);
    const envMap = readEnvMap(this.envPath(envFile), this.config.exampleEnvPath);
    const envFallback = envMap[key] ?? this.appConfig[key as keyof AppConfig];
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

  private async readRuntimeSetting(descriptor: ControlDescriptor): Promise<ControlValueResponse> {
    const setting = await this.findRuntimeSetting(CHAT_ARCHIVE_POLICY_SETTING_KEY);
    const configured = isRecord(setting?.valueJson) ? setting.valueJson : {};
    const path = descriptor.storage.kind === 'runtime-setting' ? descriptor.storage.path : undefined;
    const dbOverride = path ? getPath(configured, path) : configured;
    const fallback = descriptor.defaultValue ?? this.appConfig[`CHAT_ARCHIVE_${String(path ?? '').toUpperCase()}` as keyof AppConfig];
    const effective = dbOverride ?? fallback;
    return this.valueResponse(descriptor, effective, dbOverride !== undefined ? 'db' : 'default', {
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

  private async readPluginScopeConfig(descriptor: ControlDescriptor, scopeId: string | undefined): Promise<ControlValueResponse> {
    if (descriptor.storage.kind !== 'plugin-scope-config') {
      return this.valueResponse(descriptor, descriptor.defaultValue, 'internal', {});
    }
    const defaultConfig = await this.pluginDefaultConfig(descriptor.storage.pluginId);
    const defaultValue = getPath(defaultConfig, descriptor.storage.path) ?? descriptor.defaultValue;
    if (!scopeId) {
      return this.valueResponse(descriptor, defaultValue, 'default', {
        defaultValue,
        validationWarnings: ['Select a scope to read or write plugin config.']
      });
    }
    const row = await this.db.pluginInstance.findUnique({
      where: {
        pluginId_scopeId: {
          pluginId: descriptor.storage.pluginId,
          scopeId
        }
      },
      select: { configJson: true, updatedAt: true }
    });
    const configured = isRecord(row?.configJson) ? getPath(row.configJson, descriptor.storage.path) : undefined;
    const effective = configured ?? defaultValue;
    return this.valueResponse(descriptor, effective, configured !== undefined ? 'db' : 'default', {
      defaultValue,
      dbOverride: configured,
      lastChanged: row?.updatedAt ? { updatedAt: row.updatedAt.toISOString() } : undefined
    });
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

  private async patchBotProfileConfig(key: string, value: unknown): Promise<void> {
    const envFile = selectedBotEnvFile(process.env);
    if (!envFile.startsWith('.env.') || !this.appConfig.WHATSAPP_SESSION_ID || !this.appConfig.RUNTIME_BINDING_ID) {
      throw new Error('Select or create a bot before editing bot-scoped settings.');
    }
    await this.db.whatsAppSession.upsert({
      where: { id: this.appConfig.WHATSAPP_SESSION_ID },
      create: {
        id: this.appConfig.WHATSAPP_SESSION_ID,
        localAuthPath: this.appConfig.WA_LOCAL_AUTH_PATH
      },
      update: {
        localAuthPath: this.appConfig.WA_LOCAL_AUTH_PATH
      }
    });
    await this.db.botProfile.upsert({
      where: { id: this.appConfig.BOT_PROFILE_ID },
      create: { id: this.appConfig.BOT_PROFILE_ID },
      update: {}
    });
    await this.db.runtimeBinding.upsert({
      where: { id: this.appConfig.RUNTIME_BINDING_ID },
      create: {
        id: this.appConfig.RUNTIME_BINDING_ID,
        whatsAppSessionId: this.appConfig.WHATSAPP_SESSION_ID,
        botProfileId: this.appConfig.BOT_PROFILE_ID,
        envFile,
        appPort: this.appConfig.APP_PORT,
        appBaseUrl: this.appConfig.APP_BASE_URL
      },
      update: {
        whatsAppSessionId: this.appConfig.WHATSAPP_SESSION_ID,
        botProfileId: this.appConfig.BOT_PROFILE_ID
      }
    });
    const existing = await this.db.botProfileConfig.findUnique({
      where: { botProfileId: this.appConfig.BOT_PROFILE_ID },
      select: { configJson: true }
    });
    const next = { ...(isRecord(existing?.configJson) ? existing.configJson : {}) };
    if (value === undefined) {
      delete next[key];
    } else {
      next[key] = value;
    }
    await this.db.botProfileConfig.upsert({
      where: { botProfileId: this.appConfig.BOT_PROFILE_ID },
      create: {
        botProfileId: this.appConfig.BOT_PROFILE_ID,
        configJson: next as Prisma.InputJsonObject,
        restartRequirement: ConfigRestartRequirement.BOT_PROFILE_RESTART
      },
      update: {
        configJson: next as Prisma.InputJsonObject,
        restartRequirement: ConfigRestartRequirement.BOT_PROFILE_RESTART
      }
    });
  }

  private async patchRuntimeSetting(key: string, path: string | undefined, value: unknown): Promise<void> {
    const existing = await this.findRuntimeSetting(key);
    const next = { ...(isRecord(existing?.valueJson) ? existing.valueJson : {}) };
    if (path) {
      setPath(next, path, value);
    }
    await this.db.runtimeSetting.upsert({
      where: {
        botProfileId_key: {
          botProfileId: this.appConfig.BOT_PROFILE_ID,
          key
        }
      },
      create: {
        botProfileId: this.appConfig.BOT_PROFILE_ID,
        key,
        valueJson: next as Prisma.InputJsonObject,
        restartRequirement: ConfigRestartRequirement.NO_RESTART,
        description: 'Live chat archive policy for this bot profile.'
      },
      update: {
        valueJson: next as Prisma.InputJsonObject,
        restartRequirement: ConfigRestartRequirement.NO_RESTART
      }
    });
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

  private async patchPluginScopeConfig(descriptor: ControlDescriptor, scopeId: string | undefined, value: unknown): Promise<void> {
    if (descriptor.storage.kind !== 'plugin-scope-config') return;
    if (!scopeId) {
      throw httpError(400, `Control ${descriptor.id} requires scopeId.`);
    }
    await this.assertScopeBelongsToInstance(scopeId);
    const manifest = await this.pluginManifest(descriptor.storage.pluginId);
    if (!manifest) {
      throw httpError(400, `Unknown plugin: ${descriptor.storage.pluginId}`);
    }
    const existing = await this.db.pluginInstance.findUnique({
      where: {
        pluginId_scopeId: {
          pluginId: descriptor.storage.pluginId,
          scopeId
        }
      },
      select: { configJson: true, enabled: true }
    });
    const next = cloneJsonRecord(existing?.configJson);
    setPath(next, descriptor.storage.path, value);
    const parsed = manifest.configSchema.parse(next);
    if (!isRecord(parsed)) {
      throw httpError(400, `Plugin ${descriptor.storage.pluginId} config schema must resolve to an object.`);
    }
    await this.db.pluginInstance.upsert({
      where: {
        pluginId_scopeId: {
          pluginId: descriptor.storage.pluginId,
          scopeId
        }
      },
      create: {
        pluginId: descriptor.storage.pluginId,
        scopeId,
        enabled: false,
        configJson: parsed as Prisma.InputJsonObject
      },
      update: {
        enabled: existing?.enabled ?? false,
        configJson: parsed as Prisma.InputJsonObject
      }
    });
  }

  private async assertScopeBelongsToInstance(scopeId: string): Promise<void> {
    const scopeModel = this.db.scope as PrismaClient['scope'] & {
      findFirst?: PrismaClient['scope']['findFirst'];
      findUnique?: PrismaClient['scope']['findUnique'];
    };
    if (scopeModel.findFirst) {
      const scope = await scopeModel.findFirst({
        where: { id: scopeId, botProfileId: this.appConfig.BOT_PROFILE_ID },
        select: { id: true }
      });
      if (scope) {
        return;
      }
    }
    if (scopeModel.findUnique) {
      const scope = await scopeModel.findUnique({
        where: { id: scopeId },
        select: { id: true, botProfileId: true }
      });
      if (scope && (!('botProfileId' in scope) || !scope.botProfileId || scope.botProfileId === this.appConfig.BOT_PROFILE_ID)) {
        return;
      }
    }
    throw httpError(404, `Unknown scope: ${scopeId}`);
  }

  private async pluginDefaultConfig(pluginId: string): Promise<Record<string, unknown>> {
    const manifest = await this.pluginManifest(pluginId);
    if (!manifest) {
      return {};
    }
    const parsed = manifest.configSchema.safeParse({});
    return parsed.success && isRecord(parsed.data) ? parsed.data : {};
  }

  private async allControls(): Promise<ControlDescriptor[]> {
    return dedupeControls([
      ...this.staticControls,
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
        if (!packageManifest.success || packageManifest.data.operatorConsole.controls.length === 0) {
          continue;
        }
        controls.push(...pluginPackageControlDescriptors({
          pluginId: packageManifest.data.pluginId,
          pluginName: packageManifest.data.name,
          operatorConsole: packageManifest.data.operatorConsole
        }));
      }
      return controls;
    } catch {
      return [];
    }
  }

  private async pluginManifest(pluginId: string): Promise<PluginManifest | undefined> {
    const bundled = getPluginManifest(pluginId);
    if (bundled) {
      return bundled;
    }
    if (!this.hasInstallationModel()) {
      return undefined;
    }
    try {
      const runtime = await new PluginRuntimeLoader({
        db: this.db,
        bundledPlugins: BUNDLED_PLUGINS,
        policy: pluginLoadPolicyFromConfig(this.appConfig)
      }).loadPlugins();
      return runtime.plugins.find((plugin) => plugin.manifest.pluginId === pluginId)?.manifest;
    } catch {
      return undefined;
    }
  }

  private hasInstallationModel(): boolean {
    const model = (this.db as PrismaClient & { pluginInstallation?: { findMany?: unknown } }).pluginInstallation;
    return typeof model?.findMany === 'function';
  }

  private async findRuntimeSetting(key: string) {
    return this.db.runtimeSetting.findFirst({
      where: {
        key,
        OR: [
          { botProfileId: this.appConfig.BOT_PROFILE_ID },
          { botProfileId: null }
        ]
      },
      orderBy: [
        { botProfileId: 'desc' },
        { updatedAt: 'desc' }
      ]
    });
  }

  private envPath(envFile: string): string {
    return `${this.config.repoRoot}/${envFile}`;
  }
}

function validateValue(descriptor: ControlDescriptor, value: unknown): unknown {
  if (value === undefined) return undefined;
  const schema = descriptor.schema;
  if (schema.type === 'boolean') return z.boolean().parse(value);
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
  if (schema.type === 'secret' && schema.min && parsed && parsed.length < schema.min) {
    throw httpError(400, `${descriptor.label} must be at least ${schema.min} characters.`);
  }
  return parsed;
}

function validationWarnings(descriptor: ControlDescriptor, value: unknown): string[] {
  if (descriptor.schema.format === 'url' && typeof value === 'string' && value && !z.string().url().safeParse(value).success) {
    return ['Invalid URL.'];
  }
  return [];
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
