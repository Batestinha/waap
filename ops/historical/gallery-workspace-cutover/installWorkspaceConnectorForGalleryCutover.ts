import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  PluginInstallationStatus,
  PluginRuntimeActivationState,
  PrismaClient
} from '@prisma/client';
import { z } from 'zod';
import { PluginPackageSourceService } from '../platform/pluginRuntime/manager/pluginPackageSource';
import {
  loadPluginRegistryIndex,
  selectCompatibleRegistryVersion
} from '../platform/pluginRuntime/manager/pluginRegistryIndex';
import { readPluginPackageManifest } from '../platform/pluginRuntime/manager/pluginPackageManifest';
import {
  WORKSPACE_CONNECTOR_PLUGIN_ID,
  workspaceConnectorManifest
} from '../plugins/official/workspace-connector/manifest';

const REGISTRY_URL = 'file:///app/src/plugins/official-catalog/index.json';
const INSTALL_AUDIT_ACTION = 'workspace-connector.gallery-v2.prerequisite-installed';
const targetVersion = workspaceConnectorManifest.version;
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const idSchema = z.string().trim().min(1).max(512);
const modeSchema = z.enum(['plan', 'apply', 'check']);

const { values } = parseArgs({
  options: {
    mode: { type: 'string' },
    'expected-plan-sha256': { type: 'string' },
    'installation-plan-sha256': { type: 'string' }
  },
  strict: true,
  allowPositionals: false
});
const mode = modeSchema.parse(values.mode);
const expectedPlanSha256 = values['expected-plan-sha256'];
const installationPlanSha256 = values['installation-plan-sha256'];
if (mode === 'apply' && !sha256Schema.safeParse(expectedPlanSha256).success) {
  throw new Error('--expected-plan-sha256 is required for apply');
}
if (mode === 'check' && !sha256Schema.safeParse(installationPlanSha256).success) {
  throw new Error('--installation-plan-sha256 is required for check');
}

const accountId = idSchema.parse(process.env.WHATSAPP_ACCOUNT_ID);
const runtimeBindingId = idSchema.parse(process.env.RUNTIME_BINDING_ID);
const installDir = path.resolve(idSchema.parse(process.env.PLUGIN_INSTALL_DIR));
const pluginDatabaseDir = path.resolve(idSchema.parse(process.env.PLUGIN_DATABASE_DIR));
const prisma = new PrismaClient();

interface InstallationPlan {
  schemaVersion: 1;
  operation: 'install-workspace-connector-gallery-v2-prerequisite';
  whatsAppAccountId: string;
  runtimeBindingId: string;
  plugin: {
    pluginId: string;
    version: string;
    registryUrl: string;
    registryName: string;
    sourceKind: 'directory';
    sourceUri: string;
    packageChecksumSha256: string;
    trustLevel: 'VERIFIED';
  };
  existingInstallation: null | {
    version: string;
    checksumSha256: string | null;
    trustLevel: string;
    sourceKind: string;
  };
}

async function main(): Promise<void> {
  try {
    await requireStoppedRuntime();
    if (mode === 'check') {
      const installation = await assertInstalled(installationPlanSha256!);
      writeReceipt({
        schemaVersion: 1,
        kind: 'workspace-connector-gallery-v2-prerequisite-check',
        installationPlanSha256,
        installation
      });
      return;
    }

    const plan = await buildPlan();
    const planSha256 = digest(plan);
    if (mode === 'plan') {
      writeReceipt({ mode, planSha256, plan });
      return;
    }
    if (planSha256 !== expectedPlanSha256) {
      throw new Error('Workspace connector installation plan changed after approval');
    }
    if (plan.existingInstallation?.version === targetVersion &&
        plan.existingInstallation.checksumSha256 === plan.plugin.packageChecksumSha256 &&
        plan.existingInstallation.trustLevel === 'VERIFIED' &&
        plan.existingInstallation.sourceKind === 'DIRECTORY') {
      throw new Error(`Workspace connector ${targetVersion} already matches the reviewed package; use check with its installation receipt`);
    }

    process.env.REDIS_URL ??= 'redis://127.0.0.1:1';
    process.env.SECRET_ENCRYPTION_KEY ??= 'gallery-cutover-lifecycle-only-00000000000000000000000000000000';
    const [auditModule, managerModule, activationModule] = await Promise.all([
      import('../platform/audit/auditLog'),
      import('../platform/pluginRuntime/manager/pluginManager'),
      import('../platform/pluginRuntime/runtime/pluginRuntimeActivationSession')
    ]);
    const audit = new auditModule.PrismaAuditLogger(prisma);
    const manager = new managerModule.PluginManager(prisma, [], audit, {
      installDir,
      pluginDatabaseDir,
      registryIndexPaths: [REGISTRY_URL],
      allowSideload: false,
      allowLocalDev: false,
      allowUnverifiedLoad: false,
      whatsAppAccountId: accountId,
      runtimeBindingId,
      requestRuntimeActivation: activationModule.createPluginRuntimeActivationRequester({ db: prisma })
    });
    const result = await manager.install(WORKSPACE_CONNECTOR_PLUGIN_ID, targetVersion);
    const installation = await assertExactInstallation(plan.plugin.packageChecksumSha256);
    await audit.record({
      action: INSTALL_AUDIT_ACTION,
      targetJson: {
        whatsAppAccountId: accountId,
        runtimeBindingId,
        pluginId: WORKSPACE_CONNECTOR_PLUGIN_ID,
        version: targetVersion
      },
      metadataJson: {
        schemaVersion: 1,
        installationPlanSha256: planSha256,
        packageChecksumSha256: plan.plugin.packageChecksumSha256
      }
    });
    writeReceipt({
      schemaVersion: 1,
      kind: 'workspace-connector-gallery-v2-prerequisite-installation',
      planSha256,
      result,
      installation
    });
  } finally {
    await prisma.$disconnect();
  }
}

void main();

async function buildPlan(): Promise<InstallationPlan> {
  const registry = await loadPluginRegistryIndex(REGISTRY_URL);
  const selection = selectCompatibleRegistryVersion([registry], WORKSPACE_CONNECTOR_PLUGIN_ID, targetVersion);
  if (!selection || !selection.compatible) {
    throw new Error(`The official registry does not contain compatible ${WORKSPACE_CONNECTOR_PLUGIN_ID}@${targetVersion}`);
  }
  if (selection.plugin.trust !== 'official' || selection.version.source.kind !== 'directory') {
    throw new Error('The workspace connector prerequisite must come from the official directory registry source');
  }
  const sourcePath = selection.version.source.uri.startsWith('file://')
    ? fileURLToPath(selection.version.source.uri)
    : path.resolve(selection.version.source.uri);
  const packageManifest = await readPluginPackageManifest(sourcePath);
  if (packageManifest.pluginId !== WORKSPACE_CONNECTOR_PLUGIN_ID || packageManifest.version !== targetVersion) {
    throw new Error('Workspace connector registry metadata and package manifest differ');
  }
  const packageSource = new PluginPackageSourceService({
    installDir,
    policy: { allowLocalDev: false, allowUnverifiedLoad: false, trustedPublicKeys: [] }
  });
  const packageChecksumSha256 = await packageSource.checksumPath(sourcePath);
  const existing = await prisma.pluginInstallation.findFirst({
    where: { pluginId: WORKSPACE_CONNECTOR_PLUGIN_ID, status: PluginInstallationStatus.INSTALLED },
    orderBy: [{ installedAt: 'desc' }, { id: 'desc' }],
    select: { version: true, checksumSha256: true, trustLevel: true, sourceKind: true }
  });
  return {
    schemaVersion: 1,
    operation: 'install-workspace-connector-gallery-v2-prerequisite',
    whatsAppAccountId: accountId,
    runtimeBindingId,
    plugin: {
      pluginId: WORKSPACE_CONNECTOR_PLUGIN_ID,
      version: targetVersion,
      registryUrl: REGISTRY_URL,
      registryName: registry.registryName,
      sourceKind: 'directory',
      sourceUri: selection.version.source.uri,
      packageChecksumSha256,
      trustLevel: 'VERIFIED'
    },
    existingInstallation: existing
  };
}

async function requireStoppedRuntime(): Promise<void> {
  const freshnessCutoff = new Date(Date.now() - 120_000);
  const live = await prisma.pluginRuntimeActivation.findMany({
    where: {
      OR: [{ runtimeBindingId }, { whatsAppAccountId: accountId }],
      state: { in: [
        PluginRuntimeActivationState.LOADING,
        PluginRuntimeActivationState.ACTIVE,
        PluginRuntimeActivationState.DRAINING
      ] },
      heartbeatAt: { gte: freshnessCutoff }
    },
    select: { consumerKey: true }
  });
  if (live.length > 0) {
    throw new Error(`Stop account runtimes and workers before installing the cutover prerequisite: ${live.map((row) => row.consumerKey).join(', ')}`);
  }
}

async function assertInstalled(planSha256: string) {
  const audit = await prisma.auditLog.findFirst({
    where: { action: INSTALL_AUDIT_ACTION },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { metadataJson: true }
  });
  const metadata = z.object({
    schemaVersion: z.literal(1),
    installationPlanSha256: sha256Schema,
    packageChecksumSha256: sha256Schema
  }).passthrough().parse(audit?.metadataJson);
  if (metadata.installationPlanSha256 !== planSha256) {
    throw new Error('The requested workspace connector installation audit was not found');
  }
  return assertExactInstallation(metadata.packageChecksumSha256);
}

async function assertExactInstallation(packageChecksumSha256: string) {
  const installation = await prisma.pluginInstallation.findFirst({
    where: {
      pluginId: WORKSPACE_CONNECTOR_PLUGIN_ID,
      version: targetVersion,
      status: PluginInstallationStatus.INSTALLED
    },
    orderBy: [{ installedAt: 'desc' }, { id: 'desc' }],
    select: {
      id: true,
      pluginId: true,
      version: true,
      checksumSha256: true,
      trustLevel: true,
      sourceKind: true,
      sourceUri: true,
      installedPath: true
    }
  });
  if (!installation || installation.checksumSha256 !== packageChecksumSha256 ||
      installation.trustLevel !== 'VERIFIED' || installation.sourceKind !== 'DIRECTORY') {
    throw new Error(`Workspace connector ${targetVersion} does not match the reviewed official package`);
  }
  return installation;
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function writeReceipt(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}
