import { describe, expect, it } from 'vitest';
import { backward, forward, renameText } from '../src/platform/pluginRuntime/manager/pluginReidMigration';

const cases: Array<[string, string]> = [
  ['official.community-admin:group-admin', 'official.admin-assistant:group-admin'],
  ['plugin.community-admin.moderate', 'plugin.admin-assistant.moderate'],
  ['"plugin.send-group-history.send"', '"plugin.archive-courier.send"'],
  ['plugin.official.community-events.calendars', 'plugin.official.event-manager.calendars'],
  ['plugin:official.community-events:scope:start-time-agreement:evt-1:1:announcement', 'plugin:official.event-manager:scope:start-time-agreement:evt-1:1:announcement'],
  ['i18n.savedMessages::official.community-permanent-member-tag', 'i18n.savedMessages::official.sticky-member-tags'],
  ['{"official.workspace-calendar.title":"Agenda"}', '{"official.calendar.title":"Agenda"}']
];
const kept = [
  'official.community-admin.standings.v1', 'official.community-events.album-source.v1', 'official.community-subgroups.v1',
  'official.workspace-calendar.projection.v1', 'official.send-group-history.prepare-history.v1',
  'community-events:evt-1:cancellation-notice', 'official.community-events-legacy', 'official.integration-manager'
];

describe('plugin ID rename', () => {
  it.each(cases)('renames %s and back', (from, to) => {
    expect(renameText(from, forward)).toBe(to);
    expect(renameText(to, backward)).toBe(from);
  });
  it.each(kept)('keeps %s', (value) => { expect(renameText(value, forward)).toBe(value); });
});
