import type { PrismaClient } from '@prisma/client';
import type { ConsoleToolContext, ConsoleToolTarget } from '../../../packages/plugin-sdk/src/operator-console-tools';
import { pluginPackageManifestSchema } from '../pluginRuntime/manager/pluginPackageManifest';

type Runtime = { runtimeBindingId: string; whatsAppAccountId: string };
type Db = Pick<PrismaClient, 'pluginInstallation' | 'groupRegistry' | 'unitChat' | 'whatsAppAccountContact' | 'waChat' | 'waIdentity' | 'identityAccessRecord'>;

function deny(message: string): never { throw Object.assign(new Error(message), { statusCode: 403 }); }

/** Bind a tool invocation to the installed package, its own panel endpoint, and the actual account and target. */
export async function resolvePluginToolInvocation(db: Db, runtime: Runtime, pluginId: string, operation: string,
  fields: Record<string, unknown>, enabled: (profileId: string) => Promise<boolean>) {
  const { consoleTool: toolId, target, targetId, ...payload } = fields;
  const profileId = payload.scopeId;
  if (typeof toolId !== 'string' || typeof targetId !== 'string' || !targetId || typeof profileId !== 'string') deny('Incomplete tool target.');
  const installation = await db.pluginInstallation.findFirst({ where: { pluginId, status: 'INSTALLED' },
    orderBy: { installedAt: 'desc' }, select: { packageManifestJson: true } });
  const result = pluginPackageManifestSchema.safeParse(installation?.packageManifestJson);
  if (!result.success) deny('Tool package unavailable.');
  const metadata = result.data.operatorConsole;
  const tool = metadata.tools?.find(row => row.id === toolId && row.targets.includes(target as ConsoleToolTarget));
  if (!tool || !await enabled(profileId)) deny('This tool is unavailable for the selected target.');
  const prefix = `/api/v1/plugins/${pluginId}/:scopeId/operations/${operation}`;
  if (!metadata.panels.some(panel => tool.panelIds.includes(panel.id) && Object.values(panel.builderEndpoints).some(url => url.split('?')[0] === prefix))) deny('Operation unavailable in this tool.');
  let domainId = profileId;
  if (target === 'group' || target === 'community') {
    const group = await db.groupRegistry.findUnique({ where: { runtimeBindingId_chatId: { runtimeBindingId: runtime.runtimeBindingId, chatId: targetId } },
      select: { communityMetadata: { select: { isCommunity: true } }, enrollmentStatus: true, standsAside: true, chatProfiles: { orderBy: [{ directlyAttached: 'desc' }, { id: 'asc' }], take: 1, select: { botProfileId: true } } } });
    if (!group || Boolean(group.communityMetadata?.isCommunity) !== (target === 'community') || group.enrollmentStatus !== 'ENROLLED' || group.standsAside || group.chatProfiles[0]?.botProfileId !== profileId) deny('The chat is outside this profile.');
    domainId = (await db.unitChat.findUnique({ where: { chatId: targetId }, select: { unitId: true } }))?.unitId ?? profileId;
  } else if (target === 'person') {
    const known = await db.waChat.findUnique({ where: { runtimeBindingId_chatId: { runtimeBindingId: runtime.runtimeBindingId, chatId: targetId } }, select: { context: true } });
    const contact = known?.context === 'PRIVATE' || await db.whatsAppAccountContact.findFirst({ where: { whatsAppAccountId: runtime.whatsAppAccountId, wid: targetId, active: true }, select: { id: true } })
      || await db.identityAccessRecord.findFirst({ where: { runtimeBindingId: runtime.runtimeBindingId, active: true, identity: { OR: [{ wid: targetId }, { aliases: { some: { wid: targetId } } }] } }, select: { id: true } });
    if (!contact) deny('This person is outside the account directory.');
    domainId = profileId;
  } else if (target === 'account' && targetId !== runtime.whatsAppAccountId || target === 'profile' && targetId !== profileId ||
      target === 'installation' && targetId !== 'installation') deny('Target does not match the selected context.');
  const toolContext: ConsoleToolContext = { target: target as ConsoleToolTarget, targetId, profileId, domainId };
  return { payload: { ...payload, scopeId: domainId }, toolContext };
}
