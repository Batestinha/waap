import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabaseRegistry
} from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import {
  eventsDatabase
} from '../../../../.cache/official-plugin-tests/community-events/src/store';
import {
  eventsDatabases,
  EVENTS_PLUGIN_ID
} from '../../../../.cache/official-plugin-tests/community-events/src/manifest';
import {
  bindEventSuggestionCreatorIdentity,
  claimEventSuggestionConversion,
  completeEventSuggestionConversion,
  getEventSuggestionConversion,
  listEventSuggestionConversions,
  markEventSuggestionDisappeared,
  markEventSuggestionFlowStarted,
  markEventSuggestionRejectOutcomeUnknown,
  observeEventSuggestionConversion,
  releaseEventSuggestionConversionClaim,
  releaseExpiredEventSuggestionConversionClaims
} from '../../../../.cache/official-plugin-tests/community-events/src/suggestionConversionStore';

describe('official.community-events suggestion conversion store', () => {
  let rootDir: string;
  let registry: PluginDatabaseRegistry;

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-event-suggestions-'));
    const options = {
      rootDir,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    };
    await migratePluginDatabases({
      ...options,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    });
    registry = createPluginDatabaseRegistry(options);
  });

  afterEach(async () => {
    registry.closeAll();
    await rm(rootDir, { recursive: true, force: true });
  });

  it('deduplicates solely by scoped provider identifiers', () => {
    const db = eventsDatabase(registry);
    const key = {
      scopeId: 'scope-1',
      communityJid: 'Community@G.US',
      suggestedGroupJid: 'Suggested@G.US',
      suggestionCreatorJid: 'Creator@LID'
    };

    const first = observeEventSuggestionConversion(db, {
      ...key,
      observedAt: '2026-08-05T10:00:00.000Z'
    });
    const duplicate = observeEventSuggestionConversion(db, {
      ...key,
      observedAt: '2026-08-05T10:01:00.000Z'
    });

    expect(first).toMatchObject({
      scopeId: 'scope-1',
      communityJid: 'community@g.us',
      suggestedGroupJid: 'suggested@g.us',
      suggestionCreatorJid: 'creator@lid',
      status: 'observed',
      firstSeenAt: '2026-08-05T10:00:00.000Z'
    });
    expect(duplicate).toEqual(first);
    expect(duplicate).not.toHaveProperty('title');

    const otherCreator = observeEventSuggestionConversion(db, {
      ...key,
      suggestionCreatorJid: 'OtherCreator@LID',
      observedAt: '2026-08-05T10:02:00.000Z'
    });
    expect(otherCreator).toMatchObject({
      suggestedGroupJid: 'suggested@g.us',
      suggestionCreatorJid: 'othercreator@lid',
      firstSeenAt: '2026-08-05T10:02:00.000Z'
    });
    expect(listEventSuggestionConversions(db, 'scope-1')).toHaveLength(2);
  });

  it('serializes claims and releases expired leases', () => {
    const db = eventsDatabase(registry);
    const key = suggestionKey();
    observeEventSuggestionConversion(db, key);

    const claim = claimEventSuggestionConversion(db, {
      ...key,
      now: '2026-08-05T10:00:00.000Z',
      leaseExpiresAt: '2026-08-05T10:02:00.000Z'
    });
    expect(claim?.attemptCount).toBe(1);
    expect(claimEventSuggestionConversion(db, {
      ...key,
      now: '2026-08-05T10:01:00.000Z'
    })).toBeUndefined();

    expect(releaseExpiredEventSuggestionConversionClaims(
      db,
      '2026-08-05T10:02:00.000Z'
    )).toBe(1);
    expect(claimEventSuggestionConversion(db, {
      ...key,
      now: '2026-08-05T10:02:00.001Z'
    })?.attemptCount).toBe(2);
  });

  it('persists a started blank flow until rejection is confirmed', () => {
    const db = eventsDatabase(registry);
    const key = suggestionKey();
    observeEventSuggestionConversion(db, key);
    const firstClaim = claimEventSuggestionConversion(db, key)!;
    bindEventSuggestionCreatorIdentity(db, {
      ...key,
      leaseId: firstClaim.leaseId!,
      creatorIdentityId: 'identity-1'
    });
    markEventSuggestionFlowStarted(db, {
      ...key,
      leaseId: firstClaim.leaseId!,
      flowSessionId: 'flow-1'
    });
    markEventSuggestionRejectOutcomeUnknown(db, {
      ...key,
      leaseId: firstClaim.leaseId!,
      reason: 'connection closed after write'
    });

    const retryClaim = claimEventSuggestionConversion(db, key)!;
    const completed = completeEventSuggestionConversion(db, {
      ...key,
      leaseId: retryClaim.leaseId!,
      rejectedAt: '2026-08-05T10:05:00.000Z'
    });
    expect(completed).toMatchObject({
      creatorIdentityId: 'identity-1',
      status: 'completed',
      flowSessionId: 'flow-1',
      rejectedAt: '2026-08-05T10:05:00.000Z'
    });
    expect(completed.leaseId).toBeUndefined();
    expect(completed.lastError).toBeUndefined();
  });

  it('marks an unconverted suggestion as disappeared without starting a flow', () => {
    const db = eventsDatabase(registry);
    const key = suggestionKey();
    observeEventSuggestionConversion(db, key);
    expect(markEventSuggestionDisappeared(db, key)).toBe(true);
    const disappeared = getEventSuggestionConversion(db, key);
    expect(disappeared).toMatchObject({ status: 'disappeared' });
    expect(disappeared).not.toHaveProperty('flowSessionId');
  });

  it('releases a failed preflight claim without changing conversion state', () => {
    const db = eventsDatabase(registry);
    const key = suggestionKey();
    observeEventSuggestionConversion(db, key);
    const claim = claimEventSuggestionConversion(db, key)!;
    expect(releaseEventSuggestionConversionClaim(db, {
      ...key,
      leaseId: claim.leaseId!,
      error: 'creator is not currently eligible'
    })).toBe(true);
    const released = getEventSuggestionConversion(db, key);
    expect(released).toMatchObject({
      status: 'observed',
      lastError: 'creator is not currently eligible',
      attemptCount: 1
    });
    expect(released).not.toHaveProperty('leaseId');
  });
});

function suggestionKey() {
  return {
    scopeId: 'scope-1',
    communityJid: 'community@g.us',
    suggestedGroupJid: 'suggested@g.us',
    suggestionCreatorJid: 'creator@lid'
  };
}
