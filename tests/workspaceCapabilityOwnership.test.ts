import { describe, expect, it } from 'vitest';
import { validateWorkspaceOwners } from '../packages/plugin-sdk/src/workspace-capabilities';
import { pluginDeploymentConfig } from '../src/platform/pluginRuntime/runtime/pluginDeploymentConfig';
import type { AppConfig } from '../src/platform/config/runtimeConfig';

const claim = { capabilityId: 'gallery.media.upload.v1', commands: ['/gallery'], triggers: ['gallery.media-dump-hint.v1'] };
const owner = { pluginId: 'official.piwigo-gallery', commands: ['/gallery'], workspaceCapabilities: [claim] };
describe('Workspace activation', () => {
  it('rejects a second capability owner, trigger, or ordinary command handler', () => {
    expect(() => validateWorkspaceOwners([owner])).not.toThrow();
    for (const other of [
      { commands: [], workspaceCapabilities: [{ capabilityId: claim.capabilityId }] },
      { commands: ['/gallery upload'] },
      { commands: [], workspaceCapabilities: [{ capabilityId: 'another.capability', triggers: claim.triggers }] }
    ]) expect(() => validateWorkspaceOwners([owner, { ...other, pluginId: 'other.plugin' }])).toThrow(/duplicate/i);
  });
  it('exposes the machine credential only to the connection owner', () => {
    const config = { workspaceConnectorOidcClientSecret: 'fixture', WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE: '/fixture' } as AppConfig;
    expect(pluginDeploymentConfig(config, 'official.integration-manager')).toBe(config);
    expect(pluginDeploymentConfig(config, owner.pluginId)).toEqual({});
    const legacy = pluginDeploymentConfig(config, 'official.community-events', [{ pluginId: 'official.workspace-connector' }]);
    expect(legacy.workspaceConnectorOidcClientSecret).toBeTruthy();
    expect(JSON.stringify(legacy)).not.toContain('fixture');
  });
});
