import { describe, expect, it } from 'vitest';
import { declaredBuilderIds, showBuilderPanel, type BuilderPanelDescriptor } from './builderPanels';

const shown = (descriptors: BuilderPanelDescriptor[]) => {
  const seen = new Set<string>();
  return descriptors.map(descriptor => [descriptor.id, showBuilderPanel(seen, descriptor)]);
};
const control = (id: string, ui: BuilderPanelDescriptor['ui']): BuilderPanelDescriptor => ({ id, ui });

describe('builder panels on a plugin settings page', () => {
  it('shows send-group-history\'s declared history editor once and none for the controls sharing its builder', () => {
    // 12-01: each endpoint-less control rendered a second editor, which threw "Builder endpoint state is not configured
    // for plugin.official.send-group-history.formats" and blanked the whole settings page.
    const builderId = 'official.send-group-history.prepare-history.v1';
    expect(shown([
      control('plugin.official.send-group-history.enabled', { widget: 'builder', builderId,
        builderEndpoints: { state: '/api/v1/plugins/official.send-group-history/:scopeId/operations/sendGroupHistoryPreparationState' } }),
      control('plugin.official.send-group-history.formats', { widget: 'builder', builderId }),
      control('plugin.official.send-group-history.exemptGroupChatIds', { widget: 'builder', builderId }),
      control('plugin.official.send-group-history.historyDays', { widget: 'builder', builderId }),
      control('plugin.official.send-group-history.introText', { widget: 'builder', builderId })
    ])).toEqual([
      ['plugin.official.send-group-history.enabled', true],
      ['plugin.official.send-group-history.formats', false],
      ['plugin.official.send-group-history.exemptGroupChatIds', false],
      ['plugin.official.send-group-history.historyDays', false],
      ['plugin.official.send-group-history.introText', false]
    ]);
  });

  it('keeps every declared panel of one builder (onboarding 0.6.6: one console view per section)', () => {
    const builderId = 'generic.console-view.v1';
    expect(shown([
      control('plugin.official.onboarding.overview', { widget: 'builder', builderId, builderEndpoints: { view: '/a' } }),
      control('plugin.official.onboarding.members', { widget: 'builder', builderId, builderEndpoints: { view: '/b' } }),
      control('plugin.official.onboarding.news', { widget: 'builder', builderId, builderEndpoints: { view: '/c' } })
    ]).map(([, show]) => show)).toEqual([true, true, true]);
  });

  it('hides endpoint-less controls of a declared builder even when they come before the declared panel', () => {
    const builderId = 'official.send-group-history.prepare-history.v1';
    const descriptors = [
      control('formats', { widget: 'builder', builderId }),
      control('enabled', { widget: 'builder', builderId, builderEndpoints: { state: '/s' } }),
      control('introText', { widget: 'builder', builderId })
    ];
    const seen = new Set<string>();
    const declared = declaredBuilderIds(descriptors);
    expect(descriptors.map(descriptor => showBuilderPanel(seen, descriptor, declared))).toEqual([false, true, false]);
  });

  it('drops the repeats of a config-path builder and always shows controls without a builder', () => {
    expect(shown([
      control('a', { widget: 'builder', builderId: 'config-path.v1' }),
      control('b', { widget: 'builder', builderId: 'config-path.v1' }),
      control('c', { widget: 'toggle' }),
      control('d', { widget: 'toggle' })
    ])).toEqual([['a', true], ['b', false], ['c', true], ['d', true]]);
  });
});
