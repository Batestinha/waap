/**
 * Transition only (a migration adapter in the neutral-host boundary check): the settings the machine reader showed
 * for Group Administration before plugins declared `machineRead` on their console controls (Core API 0.3.48).
 * Used only while that plugin's installed release declares none. Delete once Group Administration declares them,
 * after checking the read-only monitor login (wabp_monitor) no longer relies on this list.
 */
export const LEGACY_MACHINE_READ = {
  pluginId: 'official.community-admin',
  paths: new Set([
    'enabled', 'dryRun', 'joinApproval.policy', 'joinApproval.autoApprove', 'suspension.defaultDays',
    'suspension.maxDays', 'reports.enabled', 'maxParticipants', 'creationPolicy.joinApproval',
    'creationPolicy.infoEditPermission', 'requireConfirmForHighRisk', 'fanout.enabled',
    'raid.enabled', 'etiquette.enabled'
  ]),
  strings: new Set(['require', 'leave', 'all_members', 'admins_only'])
} as const;
