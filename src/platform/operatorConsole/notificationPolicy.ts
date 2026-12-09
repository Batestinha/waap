import { z } from 'zod';
import type { AuditEventRecord } from '../audit';
import type { OperatorConsoleNotificationDomain, OperatorConsoleNotificationSeverity } from './types';

export const NOTIFICATION_CATEGORIES = [
  { id: 'runtime-problems', label: 'Bot runtime problems', description: 'Unexpected stops and unavailable runtime bridges.', enabled: true },
  { id: 'whatsapp-problems', label: 'WhatsApp problems', description: 'Connection, provider and login problems that need attention.', enabled: true },
  { id: 'plugin-problems', label: 'Plugin problems', description: 'Plugin failures, incompatible packages and WABS or other source errors.', enabled: true },
  { id: 'system-problems', label: 'System and database problems', description: 'Service, database and operational failures.', enabled: true },
  { id: 'security-problems', label: 'Security problems', description: 'Security failures. Expected policy denials remain in routine activity.', enabled: true },
  { id: 'security-changes', label: 'Security changes', description: 'Changes to owners, permissions and plugin trust, grouped in five-minute windows.', enabled: true },
  { id: 'plugin-updates', label: 'Plugin updates', description: 'One notification per plugin and available version.', enabled: true },
  { id: 'telephony-problems', label: 'Numbers and SIM card', description: 'WhatsApp codes nobody here asked for, numbers that may lapse, low balances and the modem going missing.', enabled: true },
  { id: 'routine-activity', label: 'Routine activity', description: 'Successful console operations, settings changes and expected policy denials. Always retained in the audit history.', enabled: false }
] as const;
export type NotificationCategory = typeof NOTIFICATION_CATEGORIES[number]['id'];
export type NotificationPreferences = Record<NotificationCategory, boolean>;
export interface NotificationPreferencesResponse {
  categories: Array<{ id: NotificationCategory; label: string; description: string; enabled: boolean }>;
}
export const notificationPreferencesPatchSchema = z.object({
  categories: z.record(z.enum(NOTIFICATION_CATEGORIES.map((category) => category.id) as [NotificationCategory, ...NotificationCategory[]]), z.boolean())
}).strict();
export function notificationPreferences(value: unknown): NotificationPreferences {
  const saved = record(value);
  return Object.fromEntries(NOTIFICATION_CATEGORIES.map(({ id, enabled }) => [id, typeof saved[id] === 'boolean' ? saved[id] : enabled])) as NotificationPreferences;
}
export function categoryForDomain(domain: OperatorConsoleNotificationDomain): NotificationCategory {
  return domain === 'runtime' ? 'runtime-problems' : domain === 'whatsapp' ? 'whatsapp-problems'
    : domain === 'plugins' ? 'plugin-problems' : domain === 'security' ? 'security-problems' : 'system-problems';
}

const FAILURE_RULES: Record<string, { category: NotificationCategory; domain: OperatorConsoleNotificationDomain; title: string }> = {
  'operator_console.message.failed': {category:'whatsapp-problems',domain:'whatsapp',title:'Manual WhatsApp send needs attention'},
  'plugin.hook.failed': { category: 'plugin-problems', domain: 'plugins', title: 'Plugin action failed' },
  'plugin.externalAction.failed': { category: 'plugin-problems', domain: 'plugins', title: 'Plugin external action failed' },
  'assistant.failed': { category: 'plugin-problems', domain: 'plugins', title: 'Assistant action failed' },
  'operator_console.action.failed': { category: 'system-problems', domain: 'system', title: 'Console action failed' },
  'plugin.activation.failed': { category: 'plugin-problems', domain: 'plugins', title: 'Plugin activation failed' },
  'security.authentication.failed': { category: 'security-problems', domain: 'security', title: 'Authentication failed' }
};

/** Columbarium's warnings about the console's numbers, audited by TelephonyManagementService as `telephony.event.<kind>`. */
const TELEPHONY_TITLES: Record<string, string> = {
  'unsolicited-code': 'A code nobody here asked for',
  'retention-failed': 'A number may lapse: its carrier activity failed',
  'retention-unproven': 'Carrier activity ran but nothing proves it counted',
  'balance-low': 'A number\'s balance is low',
  'top-up-due': 'A number needs a top-up',
  'expiry-near': 'A number\'s validity ends soon',
  'modem-missing': 'The telephony modem is missing',
  'card-missing': 'The eSIM card does not answer',
  'profile-missing': 'A number\'s profile left the eSIM card',
  'retention-reminder': 'A number in a phone needs activity'
};

export function classifyNotificationAudit(event: AuditEventRecord): {
  category: NotificationCategory; domain: OperatorConsoleNotificationDomain; severity: OperatorConsoleNotificationSeverity;
  title: string; resourceId: string; targetLabel: string; problem: boolean;
  /** Set when the event carries its own text and page. */
  detail?: string | undefined; path?: string | undefined;
} | null {
  const target = record(event.targetJson);
  const metadata = record(event.metadataJson);
  const telephony = /^telephony\.event\.([a-z-]+)$/.exec(event.action);
  if (telephony) {
    // An event, not a problem: it stays until read, instead of resolving after a quiet quarter of an hour.
    return {
      category: 'telephony-problems', domain: 'whatsapp',
      severity: metadata.severity === 'critical' ? 'critical' : metadata.severity === 'info' ? 'info' : 'warning',
      title: TELEPHONY_TITLES[telephony[1]!] ?? 'Telephony needs attention',
      resourceId: typeof target.profileId === 'string' && target.profileId ? target.profileId : 'telephony',
      targetLabel: typeof target.label === 'string' && target.label ? target.label : 'Telephony',
      problem: false,
      ...(typeof metadata.message === 'string' && metadata.message ? { detail: metadata.message } : {}),
      path: '/operations/telephony'
    };
  }
  const resourceId = [target.runtimeBindingId, target.chatId, target.pluginId, metadata.pluginId, event.scopeId, event.groupId, target.targetWid, target.wid, target.id, target.controlId]
    .filter((value) => typeof value === 'string' && value).join(':') || 'platform';
  const targetLabel = [target.displayName, target.label, target.name, event.groupDisplayName, event.scopeName, target.pluginId, target.targetWid, target.wid]
    .find((value) => typeof value === 'string' && value) as string | undefined;
  const failure = FAILURE_RULES[event.action];
  if (failure) return { ...failure, severity: 'warning', resourceId, targetLabel: targetLabel ?? resourceId, problem: true };
  const securityChange = /^(owner|subowner|permission)\./.test(event.action) || /^plugin\.trust(?:\.|$)/.test(event.action);
  if (securityChange) return { category: 'security-changes', domain: 'security', severity: 'info', title: 'Access or trust changed', resourceId, targetLabel: targetLabel ?? resourceId, problem: false };
  // Explicitly recognized activity families are optional; unknown events stay audit-only.
  if (/^(operator_console|plugin)\./.test(event.action) || ['group.enrolled', 'group.unenrolled', 'group.deletedFromManagement', 'scope.created', 'assistant.tool.denied'].includes(event.action)) {
    return { category: 'routine-activity', domain: 'system', severity: 'info', title: 'Operator activity', resourceId, targetLabel: targetLabel ?? resourceId, problem: false };
  }
  return null;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
