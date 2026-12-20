import { describe, expect, it } from 'vitest';
import type { ControlDescriptor } from '../packages/plugin-sdk/src/controls-types';
import type { PluginFeatureSettings } from '../packages/plugin-sdk/src/manifest';
import { pluginIntegrationSections, type IntegrationManifest } from '../src/platform/pluginRuntime/manager/pluginIntegrationSettings';

const gallery = 'official.piwigo-gallery';
const events = 'official.community-events';
const albums: PluginFeatureSettings = {
  id: 'gallery.event-albums', provider: events, consumer: gallery, settingsOwner: gallery,
  shared: true, defaultEnabled: true, controlIds: [`plugin.${gallery}.eventAlbumsEnabled`]
};
const announce: PluginFeatureSettings = {
  id: 'events.album-announcements', provider: gallery, consumer: events, settingsOwner: events,
  defaultEnabled: false, controlIds: [`plugin.${events}.albumAnnouncementsEnabled`]
};
const control = (feature: PluginFeatureSettings) => ({
  id: feature.controlIds[0], storage: { kind: 'plugin-profile-config', pluginId: feature.settingsOwner }
}) as ControlDescriptor;
const manifest = (name: string, pluginId: string, features: PluginFeatureSettings[]): IntegrationManifest => ({
  name, version: '1.0.0', integrations: features.map(feature => ({
    pluginId, feature, description: feature.id, versionRange: '^1.0.0'
  }))
});

describe('declared integration settings', () => {
  it('uses the same control from both menus and keeps an independent reverse feature in its consumer', () => {
    const manifests = new Map([
      [events, manifest('Community Events', gallery, [albums, announce])],
      [gallery, manifest('Piwigo Gallery', events, [albums])]
    ]);
    const controls = [control(albums), control(announce)];
    expect(pluginIntegrationSections({ pluginId: events, manifests, controls })).toMatchObject([{
      peer: gallery, controlIds: [...albums.controlIds, ...announce.controlIds]
    }]);
    expect(pluginIntegrationSections({ pluginId: gallery, manifests, controls })).toMatchObject([{
      peer: events, controlIds: albums.controlIds
    }]);
  });

  it('surfaces the saved preference when its peer is unavailable and requires matching declarations for sharing', () => {
    const manifests = new Map([[gallery, manifest('Piwigo Gallery', events, [albums])]]);
    const controls = [control(albums)];
    expect(pluginIntegrationSections({ pluginId: gallery, manifests, controls })).toMatchObject([{
      peer: events, controlIds: albums.controlIds, features: [{ status: 'missing' }]
    }]);
    manifests.set(events, manifest('Community Events', gallery, [{ ...albums, id: 'different-feature' }]));
    expect(pluginIntegrationSections({ pluginId: events, manifests, controls })).toEqual([]);
  });
});
