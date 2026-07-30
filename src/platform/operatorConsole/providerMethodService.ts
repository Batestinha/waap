import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../db/prisma';
import {
  fixedTransportMethodOwnership,
  TRANSPORT_METHOD_NAME_SET,
  transportMethodOwnerProviderId,
  transportMethodPolicyConfigurable,
  type TransportMethodName
} from '../transport/capabilities';
import {
  buildProviderMethodCatalog,
  providerMethodCatalogEntry,
  type ProviderUpstreamMethod
} from '../transport/providerMethodCatalog';
import {
  BUILTIN_TRANSPORT_PROVIDERS,
  normalizeTransportProviderId
} from '../transport/providerRegistry';
import type {
  ProviderMethodCatalogState,
  ProviderMethodPolicyState,
  ProviderMethodWorkItemSummary
} from './types';

const providerMethodWorkItemSchema = z.object({
  providerId: z.string().trim().min(1),
  upstreamMethod: z.string().trim().min(1),
  whatsAppAccountId: z.string().trim().min(1).optional()
}).strict();

const providerMethodPolicyPatchSchema = z.object({
  providerId: z.string().trim().min(1),
  methodName: z.string().trim().min(1),
  enabled: z.boolean().optional(),
  preferenceOrder: z.number().int().min(0).nullable().optional(),
  fallbackOrder: z.number().int().min(0).nullable().optional(),
  config: z.unknown().optional()
}).strict();

export class OperatorConsoleProviderMethodService {
  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly repoRoot: string = process.cwd()
  ) {}

  async catalog(): Promise<ProviderMethodCatalogState> {
    const catalog = buildProviderMethodCatalog(this.repoRoot);
    const workItems = await this.db.providerMethodWorkItem.findMany({
      orderBy: [{ status: 'asc' }, { updatedAt: 'desc' }]
    });
    const workItemsByMethod = new Map(workItems.map((item) => [`${item.providerId}:${item.upstreamMethod}`, workItemView(item)]));
    return {
      ...catalog,
      providers: catalog.providers.map((provider) => ({
        ...provider,
        methods: provider.methods.map((method) => {
          const workItem = workItemsByMethod.get(`${method.providerId}:${method.upstreamMethod}`);
          return {
            ...method,
            ...(workItem ? { workItem } : {})
          };
        })
      })),
      workItems: workItems.map(workItemView)
    };
  }

  async createWorkItem(rawInput: unknown): Promise<{ workItem: ProviderMethodWorkItemSummary; catalogEntry: ProviderUpstreamMethod }> {
    const input = providerMethodWorkItemSchema.parse(rawInput ?? {});
    const providerId = normalizeTransportProviderId(input.providerId, input.providerId);
    const entry = providerMethodCatalogEntry(this.repoRoot, providerId, input.upstreamMethod);
    if (!entry) {
      throw httpError(404, `Unknown upstream method ${providerId}.${input.upstreamMethod}.`);
    }
    if (entry.coverageStatus === 'WIRED' || entry.coverageStatus === 'NOT_APPLICABLE') {
      throw httpError(409, `${providerId}.${input.upstreamMethod} is ${entry.coverageStatus.toLowerCase()} and does not need a wiring work item.`);
    }
    if (input.whatsAppAccountId) {
      await this.assertAccountExists(input.whatsAppAccountId);
    }
    const title = `Wire ${entry.providerLabel}.${entry.upstreamMethod}`;
    const description = workItemDescription(entry);
    const implementationJson = {
      selectedFromCatalog: true,
      providerLabel: entry.providerLabel,
      platformMethods: entry.platformMethods,
      coverageReason: entry.coverageReason
    } satisfies Prisma.InputJsonObject;
    const workItem = await this.db.providerMethodWorkItem.upsert({
      where: {
        providerId_upstreamMethod: {
          providerId,
          upstreamMethod: entry.upstreamMethod
        }
      },
      create: {
        ...(input.whatsAppAccountId ? { whatsAppAccountId: input.whatsAppAccountId } : {}),
        providerId,
        upstreamMethod: entry.upstreamMethod,
        platformMethodName: entry.platformMethods[0] ?? null,
        coverageStatus: entry.coverageStatus,
        status: 'APPROVED',
        title,
        description,
        sourceRef: entry.sourceRef,
        signature: entry.signature,
        category: entry.category,
        risk: entry.risk,
        implementationJson
      },
      update: {
        ...(input.whatsAppAccountId ? { whatsAppAccountId: input.whatsAppAccountId } : {}),
        coverageStatus: entry.coverageStatus,
        status: 'APPROVED',
        title,
        description,
        sourceRef: entry.sourceRef,
        signature: entry.signature,
        category: entry.category,
        risk: entry.risk,
        implementationJson,
        completedAt: null
      }
    });
    return { workItem: workItemView(workItem), catalogEntry: entry };
  }

  async policy(whatsAppAccountId: string): Promise<ProviderMethodPolicyState> {
    await this.assertAccountExists(whatsAppAccountId);
    const policies = await this.db.whatsAppProviderMethodPolicy.findMany({
      where: { whatsAppAccountId },
      orderBy: [{ providerId: 'asc' }, { methodName: 'asc' }]
    });
    return {
      whatsAppAccountId,
      policies: policies.flatMap((policy) => {
        if (
          !TRANSPORT_METHOD_NAME_SET.has(policy.methodName as TransportMethodName) ||
          !transportMethodPolicyConfigurable(policy.methodName as TransportMethodName)
        ) {
          return [];
        }
        return [{
          providerId: policy.providerId,
          methodName: policy.methodName,
          enabled: policy.enabled,
          preferenceOrder: policy.preferenceOrder,
          fallbackOrder: policy.fallbackOrder,
          config: policy.configJson
        }];
      }),
      ownership: fixedTransportMethodOwnership()
    };
  }

  async savePolicy(whatsAppAccountId: string, rawInput: unknown): Promise<ProviderMethodPolicyState> {
    await this.assertAccountExists(whatsAppAccountId);
    const input = providerMethodPolicyPatchSchema.parse(rawInput ?? {});
    const providerId = normalizeTransportProviderId(input.providerId, input.providerId);
    if (!BUILTIN_TRANSPORT_PROVIDERS.some((provider) => provider.id === providerId)) {
      throw httpError(400, `Unknown transport provider ${providerId}.`);
    }
    if (!TRANSPORT_METHOD_NAME_SET.has(input.methodName as TransportMethodName)) {
      throw httpError(400, `Unknown platform transport method ${input.methodName}.`);
    }
    const ownerProviderId = transportMethodOwnerProviderId(input.methodName as TransportMethodName);
    if (ownerProviderId) {
      throw httpError(409, `${input.methodName} is owned by ${ownerProviderId} and cannot be overridden by provider policy.`);
    }
    await this.db.whatsAppProviderMethodPolicy.upsert({
      where: {
        whatsAppAccountId_providerId_methodName: {
          whatsAppAccountId,
          providerId,
          methodName: input.methodName
        }
      },
      create: {
        whatsAppAccountId,
        providerId,
        methodName: input.methodName,
        enabled: input.enabled !== false,
        preferenceOrder: input.preferenceOrder ?? null,
        fallbackOrder: input.fallbackOrder ?? null,
        configJson: jsonObject(input.config)
      },
      update: {
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.preferenceOrder !== undefined ? { preferenceOrder: input.preferenceOrder } : {}),
        ...(input.fallbackOrder !== undefined ? { fallbackOrder: input.fallbackOrder } : {}),
        ...(input.config !== undefined ? { configJson: jsonObject(input.config) } : {})
      }
    });
    return this.policy(whatsAppAccountId);
  }

  private async assertAccountExists(whatsAppAccountId: string): Promise<void> {
    const account = await this.db.whatsAppAccount.findUnique({
      where: { id: whatsAppAccountId },
      select: {
        id: true,
        displayName: true,
        phoneNumber: true
      }
    });
    if (!account) {
      throw httpError(404, `Unknown WhatsApp account ${whatsAppAccountId}.`);
    }
  }
}

function workItemView(item: {
  id: string;
  whatsAppAccountId: string | null;
  providerId: string;
  upstreamMethod: string;
  platformMethodName: string | null;
  coverageStatus: string;
  status: string;
  title: string;
  description: string | null;
  sourceRef: string | null;
  signature: string | null;
  category: string | null;
  risk: string | null;
  selectedAt: Date;
  completedAt: Date | null;
  updatedAt: Date;
}): ProviderMethodWorkItemSummary {
  return {
    id: item.id,
    whatsAppAccountId: item.whatsAppAccountId,
    providerId: item.providerId,
    upstreamMethod: item.upstreamMethod,
    platformMethodName: item.platformMethodName,
    coverageStatus: item.coverageStatus as ProviderMethodWorkItemSummary['coverageStatus'],
    status: item.status as ProviderMethodWorkItemSummary['status'],
    title: item.title,
    description: item.description,
    sourceRef: item.sourceRef,
    signature: item.signature,
    category: item.category,
    risk: item.risk,
    selectedAt: item.selectedAt.toISOString(),
    completedAt: item.completedAt?.toISOString() ?? null,
    updatedAt: item.updatedAt.toISOString()
  };
}

function workItemDescription(entry: ProviderUpstreamMethod): string {
  const platform = entry.platformMethods.length
    ? ` Candidate platform mapping: ${entry.platformMethods.join(', ')}.`
    : ' No platform transport method is currently mapped.';
  return `${entry.providerLabel}.${entry.upstreamMethod} is ${entry.coverageStatus.toLowerCase()}. ${entry.coverageReason}${platform}`;
}

function jsonObject(value: unknown): Prisma.InputJsonValue {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Prisma.InputJsonObject;
  }
  return {};
}

function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  const error = new Error(message) as Error & { statusCode: number };
  error.statusCode = statusCode;
  return error;
}
