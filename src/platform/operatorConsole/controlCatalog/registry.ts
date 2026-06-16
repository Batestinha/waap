import { ConfigRestartRequirement, Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { readEnvMap, readEnvText, selectedBotEnvFile, writeEnvFile } from '../envFile';
import type { OperatorConsoleConfig } from '../types';
import { dockerComposeCommand } from '../processUtils';
import { prisma } from '../../db/prisma';
import { type AppConfig, loadConfig } from '../../config/runtimeConfig';
import { CHAT_ARCHIVE_POLICY_SETTING_KEY } from '../../config/configModel';
import { BotSettingsService } from '../../settings';
import { OFFICIAL_PLUGIN_CONTROLS } from '../../../plugins/official';
import { builtinActions } from './builtinActions';
import { builtinControls } from './builtinControls';
import type {
  ActionDescriptor,
  CatalogResponse,
  ControlDescriptor,
  ControlValueResponse,
  PatchControlInput
} from './types';

const controlPatchSchema = z.object({
  value: z.unknown().optional(),
  clear: z.boolean().optional()
});

const PLATFORMS = [
  'compose-bootstrap',
  'container-runtime',
  'db-bot-instance-config',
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
  private readonly controls: ControlDescriptor[];
  private readonly actions: ActionDescriptor[];

  constructor(
    private readonly config: OperatorConsoleConfig,
    private readonly db: PrismaClient = prisma,
    appConfig: AppConfig = loadConfig()
  ) {
    this.appConfig = appConfig;
    this.controls = [...builtinControls, ...OFFICIAL_PLUGIN_CONTROLS].sort(byOrder);
    this.actions = [...builtinActions].sort(byOrder);
  }

  catalog(): CatalogResponse {
    return {
      generatedAt: new Date().toISOString(),
      planes: [...PLATFORMS],
      controls: this.controls,
      actions: this.actions
    };
  }

  listControls(): ControlDescriptor[] {
    return this.controls.filter((control) => control.visibility !== 'internal');
  }

  getControlDescriptor(id: string): ControlDescriptor {
    const control = this.controls.find((candidate) => candidate.id === id);
    if (!control) {
      throw httpError(404, `Unknown operator-console control: ${id}`);
    }
    return control;
  }

  getActionDescriptor(id: string): ActionDescriptor | undefined {
    return this.actions.find((candidate) => candidate.id === id);
  }

  search(query: string): CatalogResponse {
    const normalized = query.trim().toLowerCase();
    if (!normalized) {
      return this.catalog();
    }
    return {
      generatedAt: new Date().toISOString(),
      planes: [...PLATFORMS],
      controls: this.controls.filter((control) => matches(control, normalized)),
      actions: this.actions.filter((action) => matches(action, normalized))
    };
  }

  async controlValue(id: string): Promise<ControlValueResponse> {
    const descriptor = this.getControlDescriptor(id);
    return this.readDescriptor(descriptor);
  }

  async patchControl(id: string, body: unknown): Promise<ControlValueResponse> {
    const descriptor = this.getControlDescriptor(id);
    if (!descriptor.configurable) {
      throw httpError(400, `Control ${id} is not configurable.`);
    }
    const patch = controlPatchSchema.parse(body) satisfies PatchControlInput;
    const value = patch.clear ? undefined : validateValue(descriptor, patch.value);
    switch (descriptor.storage.kind) {
      case 'compose-env':
        await this.patchComposeEnv(descriptor, value);
        break;
      case 'bot-instance-config':
        await this.patchBotInstanceConfig(descriptor.storage.key, value);
        break;
      case 'runtime-setting':
        await this.patchRuntimeSetting(descriptor.storage.key, descriptor.storage.path, value);
        break;
      case 'bot-setting':
        await this.patchBotSetting(descriptor.storage.key, value);
        break;
      default:
        throw httpError(400, `Control ${id} is read-only or not directly patchable.`);
    }
    return this.readDescriptor(descriptor);
  }

  executeDockerLifecycleAction(id: string, body: unknown): { ok: true; actionId: string; command: { command: string; args: string[]; display: string } } {
    const action = this.getActionDescriptor(id);
    if (!action?.composeCommand) {
      throw httpError(404, `Unknown Docker lifecycle action: ${id}`);
    }
    if (action.dangerous) {
      const parsed = z.object({ confirm: z.boolean().optional(), confirmationPhrase: z.string().optional() }).parse(body ?? {});
      if (!parsed.confirm && (!action.confirmation?.phrase || parsed.confirmationPhrase !== action.confirmation.phrase)) {
        throw httpError(409, `Confirmation required for ${id}.`);
      }
    }
    return {
      ok: true,
      actionId: id,
      command: dockerComposeCommand(action.composeCommand)
    };
  }

  private async readDescriptor(descriptor: ControlDescriptor): Promise<ControlValueResponse> {
    switch (descriptor.storage.kind) {
      case 'compose-env':
        return this.readComposeEnv(descriptor);
      case 'bot-instance-config':
        return this.readBotInstanceConfig(descriptor);
      case 'runtime-setting':
        return this.readRuntimeSetting(descriptor);
      case 'bot-setting':
        return this.readBotSetting(descriptor);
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

  private async readBotInstanceConfig(descriptor: ControlDescriptor): Promise<ControlValueResponse> {
    const key = descriptor.storage.kind === 'bot-instance-config' ? descriptor.storage.key : descriptor.id;
    const row = await this.db.botInstanceConfig.findUnique({
      where: { botInstanceId: this.appConfig.BOT_INSTANCE_ID },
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

  private valueResponse(
    descriptor: ControlDescriptor,
    effectiveValue: unknown,
    source: ControlValueResponse['source'],
    extra: Partial<ControlValueResponse>
  ): ControlValueResponse {
    const redacted = descriptor.sensitivity.sensitive;
    return {
      descriptor,
      effectiveValue: redacted ? secretState(effectiveValue) : effectiveValue,
      defaultValue: descriptor.sensitivity.sensitive ? secretState(descriptor.defaultValue) : descriptor.defaultValue,
      source,
      restartRequirement: descriptor.restartRequirement,
      redacted,
      validationWarnings: validationWarnings(descriptor, effectiveValue),
      ...extra,
      envFallback: descriptor.sensitivity.sensitive && extra.envFallback !== undefined ? secretState(extra.envFallback) : extra.envFallback,
      dbOverride: descriptor.sensitivity.sensitive && extra.dbOverride !== undefined ? secretState(extra.dbOverride) : extra.dbOverride
    };
  }

  private async patchComposeEnv(descriptor: ControlDescriptor, value: unknown): Promise<void> {
    if (descriptor.storage.kind !== 'compose-env') return;
    const envFile = selectedBotEnvFile(process.env);
    const text = readEnvText(this.envPath(envFile), this.config.exampleEnvPath);
    writeEnvFile(this.envPath(envFile), text, { [descriptor.storage.key]: value === undefined ? '' : serializeEnvValue(value) }, [descriptor.storage.key]);
  }

  private async patchBotInstanceConfig(key: string, value: unknown): Promise<void> {
    await this.db.botInstance.upsert({
      where: { id: this.appConfig.BOT_INSTANCE_ID },
      create: { id: this.appConfig.BOT_INSTANCE_ID },
      update: {}
    });
    const existing = await this.db.botInstanceConfig.findUnique({
      where: { botInstanceId: this.appConfig.BOT_INSTANCE_ID },
      select: { configJson: true }
    });
    const next = { ...(isRecord(existing?.configJson) ? existing.configJson : {}) };
    if (value === undefined) {
      delete next[key];
    } else {
      next[key] = value;
    }
    await this.db.botInstanceConfig.upsert({
      where: { botInstanceId: this.appConfig.BOT_INSTANCE_ID },
      create: {
        botInstanceId: this.appConfig.BOT_INSTANCE_ID,
        configJson: next as Prisma.InputJsonObject,
        restartRequirement: ConfigRestartRequirement.BOT_INSTANCE_RESTART
      },
      update: {
        configJson: next as Prisma.InputJsonObject,
        restartRequirement: ConfigRestartRequirement.BOT_INSTANCE_RESTART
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
        botInstanceId_key: {
          botInstanceId: this.appConfig.BOT_INSTANCE_ID,
          key
        }
      },
      create: {
        botInstanceId: this.appConfig.BOT_INSTANCE_ID,
        key,
        valueJson: next as Prisma.InputJsonObject,
        restartRequirement: ConfigRestartRequirement.NO_RESTART,
        description: 'Live chat archive policy for this bot instance.'
      },
      update: {
        valueJson: next as Prisma.InputJsonObject,
        restartRequirement: ConfigRestartRequirement.NO_RESTART
      }
    });
  }

  private async patchBotSetting(key: string, value: unknown): Promise<void> {
    if (value === undefined) {
      await this.db.botSetting.deleteMany({ where: { key } });
      return;
    }
    const descriptor = this.controls.find((control) => control.storage.kind === 'bot-setting' && control.storage.key === key);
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

  private async findRuntimeSetting(key: string) {
    return this.db.runtimeSetting.findFirst({
      where: {
        key,
        OR: [
          { botInstanceId: this.appConfig.BOT_INSTANCE_ID },
          { botInstanceId: null }
        ]
      },
      orderBy: [
        { botInstanceId: 'desc' },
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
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
