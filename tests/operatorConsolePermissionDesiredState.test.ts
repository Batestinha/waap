import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const builderHost = readFileSync(
  path.resolve('src/platform/operatorConsole/client/src/builders/OperatorControlBuilderHost.tsx'),
  'utf8'
);

function sourceBetween(start: string, end: string): string {
  const startIndex = builderHost.indexOf(start);
  const endIndex = builderHost.indexOf(end, startIndex + start.length);
  expect(startIndex).toBeGreaterThanOrEqual(0);
  expect(endIndex).toBeGreaterThan(startIndex);
  return builderHost.slice(startIndex, endIndex);
}

describe('operator-console desired permission editors', () => {
  it('uses one canonical-identity desired-state mutation for every permission editor', () => {
    const selector = sourceBetween(
      'function DesiredPermissionSelector',
      'function EffectiveScopeMembershipToggle'
    );

    expect(selector.match(/runOperatorAction\('permission\.reconcileAllows'/g)).toHaveLength(1);
    expect(selector).toContain('identityIds: selection');
    expect(selector).toContain('...(previousAction ? { previousAction } : {})');
    expect(selector).toContain('saveInFlight.current');
    expect(selector).not.toContain("runOperatorAction('permission.allow'");
    expect(selector).not.toContain("runOperatorAction('permission.clearOverride'");
    expect(selector).not.toContain('targetWid');
    expect(selector).toContain('permissionAccessRows');
    expect(selector).toContain('checked={row.allowed}');
    expect(selector).toContain('Search all members');
    expect(selector).toContain('Without access');
    expect(selector).toContain('current members have access');

    expect(builderHost).toContain("'generic.operation-permissions.v1'");
    expect(builderHost.match(/<DesiredPermissionSelector/g)).toHaveLength(4);
    expect(builderHost).toContain('previousAction={previousAction}');
    expect(builderHost).toContain('previousPersistedAction.current');
    expect(builderHost).toContain('function eventAccountIdentityId');
    expect(builderHost).toContain('override.principalIdentityId');
    expect(builderHost).not.toContain('function eventAccountForWid');
    expect(builderHost).not.toContain('function eventAccountIdentityKey');
    expect(builderHost).not.toContain('eventAliasSplitDisplayNames');
    expect(builderHost).not.toContain('eventAccountAliasWids');
    expect(builderHost).not.toContain('preferredEventWid');
  });

  it('keeps effective-scope membership independent, confirmation-backed, and single-flight', () => {
    const toggle = sourceBetween(
      'function EffectiveScopeMembershipToggle',
      'function NlAssistantAccessPanel'
    );

    expect(toggle).toContain('confirmOpen.current');
    expect(toggle).toContain('saveInFlight.current');
    expect(toggle).toContain('modal.confirm');
    expect(toggle).toContain("okText: nextValue ? 'Enable access' : 'Disable access'");
    expect(toggle).toContain('Explicit user grants remain unchanged.');
    expect(builderHost.match(/<EffectiveScopeMembershipToggle/g)).toHaveLength(3);
    expect(builderHost).toContain('Allow active managed-scope members to use the assistant');
    expect(builderHost).toContain('Allow active managed-scope members to upload');
    expect(builderHost).not.toContain('Allow active managed-scope members to download');
    expect(builderHost).toContain('Allow active managed-scope members to create this event type');
    expect(builderHost).not.toContain('Allow current and future scope members');
  });

  it('persists each Piwigo managed-scope toggle as an idempotent sibling-safe path', () => {
    const gallery = sourceBetween(
      'function PiwigoGalleryAccessPanel',
      'function PiwigoPermissionSelector'
    );

    expect(gallery).toContain('accessDraftRef');
    expect(gallery).toContain('pendingAccessKeysRef');
    expect(gallery).toContain('...nextDraft');
    expect(gallery).toContain('changedConfigPaths: [`access.${key}`]');
    expect(gallery).toContain('pendingAccessKeysRef.current.delete(key)');
  });
});
