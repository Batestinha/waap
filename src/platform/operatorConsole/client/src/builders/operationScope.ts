import { stringValue, type JsonRecord } from '../components/value';

/** The server resolves _target from a profile. Installation extensions have a separate, runtime-free route. */
export function operationScope(context: JsonRecord) {
  const installation = context.target === 'installation' && context.targetId === 'installation' && context.profileId === 'installation';
  const unitId = installation ? 'installation' : stringValue(context.unitId) || '_target';
  const profileId = stringValue(context.profileId);
  const target = stringValue(context.target);
  const targetId = stringValue(context.targetId);
  const query: Record<string, string> = {};
  if (!installation) {
    query.runtimeBindingId = stringValue(context.runtimeBindingId);
    if (unitId === '_target' || (target && targetId)) query.profileId = profileId;
  }
  if (target && targetId) {
    Object.assign(query, { target, targetId, consoleExtension: stringValue(context.consoleExtension ?? context.consoleTool) });
    if (context.contextKey) query.contextKey = stringValue(context.contextKey);
    if (context.memberWid) query.memberWid = stringValue(context.memberWid);
  }
  return { unitId, profileId, query };
}
