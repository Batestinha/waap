import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabase,
  type PluginDatabaseRegistry
} from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import {
  parsePollAssistantConfig,
  pollAssistantConfigSchema
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/config';
import {
  POLL_ASSISTANT_PLUGIN_ID,
  pollAssistantDatabases
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/database';
import {
  pollBallotSchema,
  pollDefinitionSchema,
  type PollBallot,
  type PollDefinition,
  type PollElector
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/domain';
import { calculatePollResult } from '../../../../.cache/official-plugin-tests/poll-assistant/src/resultCalculator';
import {
  claimNextPollDelivery,
  claimPollDeliveryById,
  claimPollRoundPublication,
  claimPollRoundFinalization,
  capturePollElectorate,
  cancelPoll,
  completePollRoundFinalization,
  createPoll,
  createPollResultInputSha256,
  getPollAggregate,
  getPollDelivery,
  getPollRetentionAnchor,
  getPollRoundSnapshotByWhatsAppMessageId,
  getPollResult,
  listPollBallots,
  listPollCleanupCandidateIds,
  listRecoverablePollDeliveryIds,
  listRecoverablePollRounds,
  markPollCleanupReview,
  markPollDeliveryUncertain,
  markPollDeliverySent,
  markPollRoundPublished,
  PollActiveLimitReachedError,
  PollTieResultDeliveryPendingError,
  pollsDatabase,
  purgePollBallotData,
  reconcileUncertainPollDelivery,
  recordPollVoteEvent,
  startPollRoundPublicationAttempt,
  replacePollBallotsFromAuthoritativeReadback,
  requestPollRoundClose,
  resolvePollTie
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/store';

const CREATED_AT = '2026-08-10T09:00:00.000Z';
const CLOSES_AT = '2026-08-10T10:00:00.000Z';
const COMPUTED_AT = '2026-08-10T10:01:00.000Z';

describe('official.poll-assistant v1 domain and calculators', () => {
  it('accepts only canonical strict definitions and validates purpose-specific invariants', () => {
    expect(pollDefinitionSchema.parse(decideDefinition())).toMatchObject({
      schemaVersion: 1,
      purpose: 'decide',
      closing: { kind: 'deadline' },
      quorum: { kind: 'percentage' },
      tiePolicy: { kind: 'authorized_choice' }
    });

    expect(() => pollDefinitionSchema.parse({
      ...decideDefinition(),
      schemaVersion: '0.1'
    })).toThrow();
    expect(() => pollDefinitionSchema.parse({
      ...decideDefinition(),
      unknown: true
    })).toThrow();
    expect(() => pollDefinitionSchema.parse({
      ...decideDefinition(),
      tiePolicy: { kind: 'status_quo' }
    })).toThrow(/status_quo/i);
    expect(() => pollDefinitionSchema.parse({
      ...countDefinition(),
      options: [
        { id: 'one', label: 'One', ordinal: 1, numericValue: -1 },
        { id: 'two', label: 'Two', ordinal: 2, numericValue: 2 }
      ]
    })).toThrow(/non-negative/i);
    expect(() => pollDefinitionSchema.parse({
      ...measureDefinition(),
      closing: { kind: 'manual', closesAt: CLOSES_AT }
    })).toThrow();
    expect(() => pollDefinitionSchema.parse({
      ...measureDefinition(),
      quorum: { kind: 'absolute', minimumResponses: 0 }
    })).toThrow();
    expect(() => pollDefinitionSchema.parse({
      ...decideDefinition(),
      options: [
        { id: 'option-a', label: '2) Same', ordinal: 1 },
        { id: 'option-b', label: 'Same', ordinal: 2 }
      ]
    })).toThrow(/rendered.*unique/i);
  });

  it('parses a strict configuration with greenfield close and quorum defaults', () => {
    expect(parsePollAssistantConfig({})).toEqual({
      pinActivePolls: false,
      editPublicationOnClose: false,
      messages: expect.objectContaining({ activationEnabled: false, templateVersion: 2, publication: '{{mention target "eligibleVoters" "Eligible voters"}}\n{{default}}' }),
      allowCreation: true,
      allowMemberCreation: true,
      timezone: 'UTC',
      defaultClosingMode: 'deadline',
      defaultDeadlineMinutes: 1440,
      defaultActivationTimeoutMinutes: 120,
      maxDeadlineMinutes: 44640,
      defaultQuorumMode: 'none',
      defaultAbsoluteQuorumResponses: 1,
      defaultPercentageQuorumBasisPoints: 5000,
      maxActivePollsPerChat: 20,
      maxPrivateElectorateSize: 250,
      ballotRetentionDays: 90,
      assistantExposeProvisionalResults: false,
      automationWorkingHours: {
        enabled: true,
        windows: [
          { days: [0, 1, 2, 3, 4], start: '12:00', end: '23:00' },
          { days: [5, 6], start: '12:00', end: '01:00' }
        ]
      },
      creationPresets: []
    });
    expect(() => pollAssistantConfigSchema.parse({ legacyDeadline: 60 })).toThrow();
    expect(parsePollAssistantConfig({
      defaultClosingMode: 'manual',
      defaultQuorumMode: 'absolute',
      defaultAbsoluteQuorumResponses: 3
    })).toMatchObject({
      defaultClosingMode: 'manual',
      defaultQuorumMode: 'absolute',
      defaultAbsoluteQuorumResponses: 3
    });
    expect(() => parsePollAssistantConfig({ timezone: 'Not/AZone' })).toThrow(/IANA/i);
    expect(() => parsePollAssistantConfig({
      defaultAbsoluteQuorumResponses: 100_001
    })).toThrow();
    expect(() => parsePollAssistantConfig({
      defaultDeadlineMinutes: 120,
      maxDeadlineMinutes: 60
    })).toThrow(/cannot exceed/i);
    expect(parsePollAssistantConfig({
      assistantExposeProvisionalResults: true,
      creationPresets: [{
        id: 'committee',
        label: 'Committee decision',
        isDefault: true,
        purpose: { mode: 'fixed', value: 'decide' },
        decideRule: { mode: 'fixed', kind: 'approval', seats: 1 },
        closing: { mode: 'fixed', kind: 'duration', durationMinutes: 120 },
        quorum: { mode: 'fixed', kind: 'percentage', minimumTurnoutBasisPoints: 6_000 },
        tiePolicy: { mode: 'fixed', kind: 'no_decision' }
      }]
    })).toMatchObject({
      assistantExposeProvisionalResults: true,
      creationPresets: [{
        id: 'committee',
        enabled: true,
        isDefault: true,
        purpose: { mode: 'fixed', value: 'decide' },
        decideRule: { mode: 'fixed', kind: 'approval' },
        closing: { mode: 'fixed', kind: 'duration', durationMinutes: 120 },
        quorum: { mode: 'fixed', kind: 'percentage', minimumTurnoutBasisPoints: 6_000 }
      }]
    });
    expect(() => parsePollAssistantConfig({
      creationPresets: [
        { id: 'same', label: 'One', isDefault: true },
        { id: 'same', label: 'Two' }
      ]
    })).toThrow(/Duplicate creation preset/i);
    expect(() => parsePollAssistantConfig({
      creationPresets: [{
        id: 'unsafe-status-quo',
        label: 'Unsafe status quo',
        tiePolicy: { mode: 'fixed', kind: 'status_quo' }
      }]
    })).toThrow(/approve\/reject/i);
  });

  it('uses exact integer quorum math and applies the predeclared tie policy', () => {
    const definition = decideDefinition();
    const result = calculatePollResult({
      definition,
      roundId: 'round-1',
      electorateIdentityIds: ['identity-4', 'identity-1', 'identity-3', 'identity-2'],
      ballots: [
        ballot('identity-2', ['option-b'], 'vote-2'),
        ballot('identity-1', ['option-a'], 'vote-1')
      ],
      cutoffAt: CLOSES_AT,
      computedAt: COMPUTED_AT
    });

    expect(result).toMatchObject({
      eligibleCount: 4,
      responseCount: 2,
      turnoutBasisPoints: 5000,
      quorumMet: true,
      outcome: {
        status: 'tie',
        certainOptionIds: [],
        tiedOptionIds: ['option-a', 'option-b'],
        remainingSeats: 1
      }
    });

    const belowAbsoluteQuorum = calculatePollResult({
      definition: pollDefinitionSchema.parse({
        ...definition,
        quorum: { kind: 'absolute', minimumResponses: 3 }
      }),
      roundId: 'round-1',
      electorateIdentityIds: ['identity-1', 'identity-2', 'identity-3', 'identity-4'],
      ballots: [
        ballot('identity-1', ['option-a'], 'vote-1'),
        ballot('identity-2', ['option-b'], 'vote-2')
      ],
      cutoffAt: CLOSES_AT,
      computedAt: COMPUTED_AT
    });
    expect(belowAbsoluteQuorum.outcome).toEqual({ status: 'quorum_not_met' });
  });

  it('defaults first-response activation to 120 minutes and rejects actor-only electorates', () => {
    const firstResponse = pollDefinitionSchema.parse({
      ...decideDefinition(),
      closing: {
        kind: 'deadline',
        deadline: {
          mode: 'after_first_non_creator_response',
          durationMinutes: 60
        }
      }
    });
    expect(firstResponse.closing).toMatchObject({
      deadline: { activationTimeoutMinutes: 120 }
    });
    expect(() => pollDefinitionSchema.parse({
      ...firstResponse,
      electorate: { kind: 'actor' },
      ballotDelivery: 'private'
    })).toThrow(/cannot wait for a non-creator response/i);
  });

  it('calculates ordered-scale median and modes independent of input order', () => {
    const definition = measureDefinition();
    const ballots = [
      ballot('identity-1', ['low'], 'vote-1'),
      ballot('identity-2', ['mid'], 'vote-2'),
      ballot('identity-3', ['high'], 'vote-3'),
      ballot('identity-4', ['high'], 'vote-4')
    ];
    const input = {
      definition,
      roundId: 'round-1',
      electorateIdentityIds: ['identity-1', 'identity-2', 'identity-3', 'identity-4'],
      ballots,
      cutoffAt: CLOSES_AT,
      computedAt: COMPUTED_AT
    };
    const result = calculatePollResult(input);
    const reordered = calculatePollResult({
      ...input,
      electorateIdentityIds: [...input.electorateIdentityIds].reverse(),
      ballots: [...ballots].reverse()
    });

    expect(result).toEqual(reordered);
    expect(result.outcome).toEqual({
      status: 'measured',
      analysis: {
        kind: 'ordered_scale',
        medianOptionIds: ['mid', 'high'],
        modeOptionIds: ['high']
      }
    });
  });

  it('sums count choices and uses reject as the declared status quo', () => {
    const countResult = calculatePollResult({
      definition: countDefinition(),
      roundId: 'round-1',
      electorateIdentityIds: ['identity-1', 'identity-2'],
      ballots: [
        ballot('identity-1', ['one'], 'vote-1'),
        ballot('identity-2', ['three'], 'vote-2')
      ],
      cutoffAt: CLOSES_AT,
      computedAt: COMPUTED_AT
    });
    expect(countResult.outcome).toEqual({ status: 'counted', total: 4, unit: 'crashpads' });

    const approveReject = pollDefinitionSchema.parse({
      ...definitionBase('approve-poll'),
      purpose: 'decide',
      options: [
        { id: 'approve', label: 'Approve', ordinal: 1 },
        { id: 'reject', label: 'Reject', ordinal: 2 }
      ],
      rule: {
        kind: 'approve_reject',
        approveOptionId: 'approve',
        rejectOptionId: 'reject',
        minimumApprovalBasisPoints: 5001
      },
      tiePolicy: { kind: 'status_quo' }
    });
    const statusQuoResult = calculatePollResult({
      definition: approveReject,
      roundId: 'round-1',
      electorateIdentityIds: ['identity-1', 'identity-2'],
      ballots: [
        ballot('identity-1', ['approve'], 'vote-1'),
        ballot('identity-2', ['reject'], 'vote-2')
      ],
      cutoffAt: CLOSES_AT,
      computedAt: COMPUTED_AT
    });
    expect(statusQuoResult.outcome).toEqual({
      status: 'selected',
      selectedOptionIds: ['reject']
    });
  });
});

describe('official.poll-assistant account-scoped store', () => {
  const roots: string[] = [];
  const registries: PluginDatabaseRegistry[] = [];

  afterEach(async () => {
    registries.splice(0).forEach((registry) => registry.closeAll());
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('migrates the complete greenfield model and atomically creates a poll aggregate', async () => {
    const db = await openDatabase(roots, registries);
    const definition = decideDefinition();
    const aggregate = createPoll(db, createInput(definition));

    expect(aggregate.poll).toMatchObject({
      id: 'poll-1',
      creatorIdentityId: 'identity-creator',
      status: 'active',
      definition
    });
    expect(aggregate.rounds).toEqual([
      expect.objectContaining({
        id: 'round-1',
        status: 'publish_pending',
        allowMultipleAnswers: false,
        closesAt: CLOSES_AT
      })
    ]);
    expect(aggregate.electorate).toEqual([]);
    expect(db.all<{ name: string }>(
      `SELECT name FROM sqlite_master
        WHERE type = 'table' AND name LIKE 'poll_%'
        ORDER BY name ASC`
    ).map((row) => row.name)).toEqual([
      'poll_automation_actions',
      'poll_ballots',
      'poll_deliveries',
      'poll_electorate',
      'poll_lifecycle_actions',
      'poll_lifecycle_snapshots',
      'poll_membership_transitions',
      'poll_message_lifecycle',
      'poll_options',
      'poll_outcome_configurations',
      'poll_outcome_handoffs',
      'poll_private_issuances',
      'poll_random_draw_audits',
      'poll_readbacks',
      'poll_resolutions',
      'poll_results',
      'poll_round_options',
      'poll_rounds',
      'poll_vote_events',
      'poll_workflow_operations',
      'polls'
    ]);
    expect(pollAssistantDatabases).toEqual([{
      name: 'polls',
      engine: 'sqlite',
      scope: 'account',
      migrations: 'migrations/polls'
    }]);

    expect(createPoll(db, createInput(definition))).toEqual(aggregate);
    expect(listRecoverablePollRounds(db, { now: CREATED_AT })).toEqual([
      expect.objectContaining({
        kind: 'publication',
        round: expect.objectContaining({ id: 'round-1', status: 'publish_pending' })
      })
    ]);

    expect(() => createPoll(db, {
      ...createInput(pollDefinitionSchema.parse({ ...definition, id: 'poll-limit' })),
      roundId: 'round-limit',
      publishIdempotencyKey: 'publish-poll-limit',
      maxActivePollsPerChat: 1
    })).toThrow(PollActiveLimitReachedError);
    expect(getPollAggregate(db, 'poll-limit')).toBeUndefined();

    expect(() => createPoll(db, createInput(pollDefinitionSchema.parse({
      ...definition,
      id: 'poll-2'
    })))).toThrow();
    expect(getPollAggregate(db, 'poll-2')).toBeUndefined();
  });

  it('deduplicates immutable vote events and materializes only the latest stable-identity ballot', async () => {
    const db = await openDatabase(roots, registries);
    createPoll(db, createInput(decideDefinition()));
    expect(publishPoll(
      db,
      'false_group-1@g.us_STANZA_actor@s.whatsapp.net'
    )).toBe(true);
    expect(getPollRoundSnapshotByWhatsAppMessageId(
      db,
      'false_group-1@g.us_STANZA'
    )).toMatchObject({
      round: { id: 'round-1', publicationAttempt: 1 },
      options: [
        { optionId: 'option-a', ordinal: 1, wireLabel: '1) Option A' },
        { optionId: 'option-b', ordinal: 2, wireLabel: '2) Option B' }
      ]
    });

    expect(recordPollVoteEvent(db, {
      ballot: ballot('identity-1', ['option-b'], 'vote-new', '2026-08-10T09:10:00.000Z'),
      receivedAt: '2026-08-10T09:10:01.000Z'
    })).toBe('materialized');
    expect(recordPollVoteEvent(db, {
      ballot: ballot('identity-1', ['option-a'], 'vote-old', '2026-08-10T09:09:00.000Z'),
      receivedAt: '2026-08-10T09:10:02.000Z'
    })).toBe('stale');
    expect(recordPollVoteEvent(db, {
      ballot: ballot('identity-1', ['option-b'], 'vote-new', '2026-08-10T09:10:00.000Z'),
      receivedAt: '2026-08-10T09:10:03.000Z'
    })).toBe('duplicate');
    expect(recordPollVoteEvent(db, {
      ballot: ballot('identity-1', [], 'vote-clear', '2026-08-10T09:11:00.000Z'),
      receivedAt: '2026-08-10T09:11:01.000Z'
    })).toBe('materialized');

    expect(listPollBallots(db, 'round-1')).toEqual([
      expect.objectContaining({
        voterIdentityId: 'identity-1',
        voterWid: 'identity-1@s.whatsapp.net',
        selectedOptionIds: [],
        source: { kind: 'transport_event', waMessageId: 'vote-clear' }
      })
    ]);
    expect(db.get<{ count: number }>(
      'SELECT COUNT(*) AS count FROM poll_vote_events WHERE round_id = ?',
      'round-1'
    )?.count).toBe(3);
  });

  it('orders exact-time revisions by first durable receipt and preserves same-source replay order', async () => {
    const db = await openDatabase(roots, registries);
    createPoll(db, createInput(decideDefinition()));
    expect(publishPoll(db)).toBe(true);
    const interactedAt = '2026-08-10T09:10:00.000Z';

    expect(recordPollVoteEvent(db, {
      ballot: ballot('identity-1', ['option-a'], 'vote-z-selected', interactedAt),
      receivedAt: '2026-08-10T09:10:01.000Z'
    })).toBe('materialized');
    expect(recordPollVoteEvent(db, {
      ballot: ballot('identity-1', [], 'vote-a-withdrawn', interactedAt),
      receivedAt: '2026-08-10T09:10:02.000Z'
    })).toBe('materialized');
    expect(listPollBallots(db, 'round-1')).toEqual(expect.arrayContaining([
      expect.objectContaining({
        voterIdentityId: 'identity-1',
        selectedOptionIds: [],
        source: { kind: 'transport_event', waMessageId: 'vote-a-withdrawn' }
      })
    ]));

    expect(recordPollVoteEvent(db, {
      ballot: ballot('identity-2', [], 'vote-enriched', interactedAt),
      receivedAt: '2026-08-10T09:10:03.000Z'
    })).toBe('materialized');
    expect(recordPollVoteEvent(db, {
      ballot: ballot('identity-2', ['option-b'], 'vote-enriched', '2026-08-10T09:11:00.000Z'),
      receivedAt: '2026-08-10T09:11:01.000Z'
    })).toBe('materialized');
    expect(db.get<{
      interacted_at: string;
      received_at: string;
      selected_option_ids_json: string;
    }>(
      `SELECT interacted_at, received_at, selected_option_ids_json
         FROM poll_vote_events
        WHERE round_id = ? AND source_wa_message_id = ?`,
      'round-1',
      'vote-enriched'
    )).toEqual({
      interacted_at: interactedAt,
      received_at: '2026-08-10T09:10:03.000Z',
      selected_option_ids_json: '["option-b"]'
    });
    expect(listPollBallots(db, 'round-1')).toEqual(expect.arrayContaining([
      expect.objectContaining({
        voterIdentityId: 'identity-2',
        selectedOptionIds: ['option-b'],
        interactedAt,
        source: { kind: 'transport_event', waMessageId: 'vote-enriched' }
      })
    ]));
  });

  it('refuses cancellation while a publication send may be in flight', async () => {
    const db = await openDatabase(roots, registries);
    createPoll(db, createInput(decideDefinition()));
    expect(claimPollRoundPublication(db, {
      roundId: 'round-1',
      claimToken: 'publication-in-flight',
      now: CREATED_AT,
      leaseExpiresAt: '2026-08-10T09:05:00.000Z'
    })).toBeDefined();
    capturePollElectorate(db, {
      roundId: 'round-1',
      claimToken: 'publication-in-flight',
      electorate: electorateFixture(),
      capturedAt: CREATED_AT
    });
    startPollRoundPublicationAttempt(db, {
      roundId: 'round-1',
      claimToken: 'publication-in-flight',
      startedAt: '2026-08-10T09:01:00.000Z'
    });
    expect(cancelPoll(db, {
      pollId: 'poll-1',
      cancelledByIdentityId: 'identity-admin',
      cancelledByWid: 'admin@s.whatsapp.net',
      delivery: delivery('cancel-in-flight', 'cancelled'),
      cancelledAt: '2026-08-10T09:01:00.000Z'
    })).toBe(false);
    expect(markPollRoundPublished(db, {
      roundId: 'round-1',
      claimToken: 'publication-in-flight',
      pollWaMessageId: 'wa-poll-1',
      acceptedAt: '2026-08-10T09:02:00.000Z'
    })).toBe(true);
    expect(cancelPoll(db, {
      pollId: 'poll-1',
      cancelledByIdentityId: 'identity-admin',
      cancelledByWid: 'admin@s.whatsapp.net',
      delivery: delivery('cancel-after-bind', 'cancelled'),
      cancelledAt: '2026-08-10T09:03:00.000Z'
    })).toBe(true);
    expect(getPollAggregate(db, 'poll-1')).toMatchObject({
      poll: { status: 'cancelled', cancelledByIdentityId: 'identity-admin' },
      rounds: [{ status: 'cancelled' }]
    });
  });

  it('gives an exact close cutoff precedence over cancellation and finalizer timing', async () => {
    const db = await openDatabase(roots, registries);
    createPoll(db, createInput(decideDefinition()));
    publishPoll(db);

    expect(cancelPoll(db, {
      pollId: 'poll-1',
      cancelledByIdentityId: 'identity-admin',
      cancelledByWid: 'admin@s.whatsapp.net',
      delivery: delivery('cancel-at-cutoff', 'cancelled'),
      cancelledAt: CLOSES_AT
    })).toBe(false);
    expect(getPollAggregate(db, 'poll-1')).toMatchObject({
      poll: { status: 'active' },
      rounds: [{ status: 'open' }]
    });

    expect(claimPollRoundFinalization(db, {
      roundId: 'round-1',
      claimToken: 'finalizer-wins',
      now: COMPUTED_AT,
      leaseExpiresAt: '2026-08-10T10:06:00.000Z'
    })).toBeDefined();
    expect(cancelPoll(db, {
      pollId: 'poll-1',
      cancelledByIdentityId: 'identity-admin',
      cancelledByWid: 'admin@s.whatsapp.net',
      delivery: delivery('cancel-during-finalize', 'cancelled'),
      cancelledAt: COMPUTED_AT
    })).toBe(false);
  });

  it('fences finalization, commits an immutable tie result with delivery, and resolves it atomically', async () => {
    const db = await openDatabase(roots, registries);
    const definition = decideDefinition();
    createPoll(db, createInput(definition));
    publishPoll(db);
    recordPollVoteEvent(db, {
      ballot: ballot('identity-1', ['option-a'], 'vote-1'),
      receivedAt: '2026-08-10T09:05:01.000Z'
    });
    recordPollVoteEvent(db, {
      ballot: ballot('identity-2', ['option-b'], 'vote-2'),
      receivedAt: '2026-08-10T09:06:01.000Z'
    });

    const claim = claimPollRoundFinalization(db, {
      roundId: 'round-1',
      claimToken: 'claim-1',
      now: COMPUTED_AT,
      leaseExpiresAt: '2026-08-10T10:05:00.000Z'
    });
    expect(claim?.round).toMatchObject({ status: 'finalizing', finalizationAttempt: 1 });
    expect(claimPollRoundFinalization(db, {
      roundId: 'round-1',
      claimToken: 'claim-2',
      now: '2026-08-10T10:02:00.000Z',
      leaseExpiresAt: '2026-08-10T10:06:00.000Z'
    })).toBeUndefined();

    expect(() => replacePollBallotsFromAuthoritativeReadback(db, {
      roundId: 'round-1',
      claimToken: 'claim-1',
      readbackId: 'readback-invalid',
      ballots: [{
        voterIdentityId: 'identity-1',
        voterWid: '111@s.whatsapp.net',
        selectedOptionIds: ['option-a']
      } as never],
      readAt: COMPUTED_AT
    })).toThrow();
    const ballots = replacePollBallotsFromAuthoritativeReadback(db, {
      roundId: 'round-1',
      claimToken: 'claim-1',
      readbackId: 'readback-1',
      ballots: [
        {
          voterIdentityId: 'identity-2',
          voterWid: '222@s.whatsapp.net',
          selectedOptionIds: ['option-b'],
          interactedAt: '2026-08-10T09:06:00.000Z'
        },
        {
          voterIdentityId: 'identity-1',
          voterWid: '111@s.whatsapp.net',
          selectedOptionIds: ['option-a'],
          interactedAt: '2026-08-10T09:05:00.000Z'
        }
      ],
      readAt: COMPUTED_AT
    });
    expect(recordPollVoteEvent(db, {
      ballot: ballot('identity-1', ['option-b'], 'vote-late', '2026-08-10T10:01:30.000Z'),
      receivedAt: '2026-08-10T10:01:31.000Z'
    })).toBe('audit_only');
    expect(listPollBallots(db, 'round-1')).toEqual(ballots);
    const result = calculatePollResult({
      definition,
      roundId: 'round-1',
      electorateIdentityIds: ['identity-1', 'identity-2'],
      ballots,
      cutoffAt: CLOSES_AT,
      computedAt: COMPUTED_AT
    });
    const inputSha256 = createPollResultInputSha256({
      definition,
      electorateIdentityIds: ['identity-1', 'identity-2'],
      ballots,
      cutoffAt: CLOSES_AT
    });
    expect(completePollRoundFinalization(db, {
      roundId: 'round-1',
      claimToken: 'claim-1',
      result,
      inputSha256,
      readbackSource: 'transport_readback',
      delivery: {
        ...delivery('poll-result:round-1', 'tie'),
        deliveryBatchKey: 'poll-result:round-1',
        deliverySequence: 0
      },
      additionalDeliveries: [{
        ...delivery('poll-result:round-1:page:2', 'result'),
        deliveryBatchKey: 'poll-result:round-1',
        deliverySequence: 1,
        notBefore: '2026-08-10T10:04:05.100Z'
      }],
      completedAt: '2026-08-10T10:02:00.000Z'
    })).toBe('completed');
    expect(getPollResult(db, 'round-1')).toEqual(result);
    expect(getPollAggregate(db, 'poll-1')).toMatchObject({
      poll: { status: 'tie_pending' },
      rounds: [{ status: 'tie_pending' }]
    });

    expect(() => resolvePollTie(db, {
      roundId: 'round-1',
      selectedOptionIds: ['option-a'],
      resolverIdentityId: 'identity-admin',
      resolverWid: 'admin@s.whatsapp.net',
      reason: 'Declared chair decision',
      delivery: delivery('resolution-delivery', 'result'),
      resolvedAt: '2026-08-10T10:03:00.000Z'
    })).toThrow(PollTieResultDeliveryPendingError);
    expect(getPollDelivery(db, 'resolution-delivery')).toBeUndefined();

    const deliveryClaim = claimNextPollDelivery(db, {
      claimToken: 'delivery-claim-1',
      now: '2026-08-10T10:04:00.000Z',
      leaseExpiresAt: '2026-08-10T10:06:00.000Z'
    });
    expect(deliveryClaim?.delivery).toMatchObject({
      id: 'poll-result:round-1',
      status: 'sending',
      attempt: 1
    });
    expect(markPollDeliveryUncertain(db, {
      deliveryId: 'poll-result:round-1',
      claimToken: 'delivery-claim-1',
      error: 'transport acknowledgement lost',
      updatedAt: '2026-08-10T10:04:01.000Z'
    })).toBe(true);
    expect(listRecoverablePollDeliveryIds(db, {
      now: '2026-08-10T10:04:02.000Z'
    })).toEqual(['poll-result:round-1']);
    expect(reconcileUncertainPollDelivery(db, {
      deliveryId: 'poll-result:round-1',
      resolution: 'retry',
      reconciledAt: '2026-08-10T10:04:03.000Z'
    })).toBe(true);
    const retryClaim = claimPollDeliveryById(db, {
      deliveryId: 'poll-result:round-1',
      claimToken: 'delivery-claim-2',
      now: '2026-08-10T10:04:04.000Z',
      leaseExpiresAt: '2026-08-10T10:06:00.000Z'
    });
    expect(retryClaim?.delivery.attempt).toBe(2);
    expect(markPollDeliverySent(db, {
      deliveryId: 'poll-result:round-1',
      claimToken: 'delivery-claim-2',
      messageId: 'wa-result-1',
      sentAt: '2026-08-10T10:04:05.000Z'
    })).toBe(true);

    expect(() => resolvePollTie(db, {
      roundId: 'round-1',
      selectedOptionIds: ['option-a'],
      resolverIdentityId: 'identity-admin',
      resolverWid: 'admin@s.whatsapp.net',
      delivery: delivery('premature-resolution', 'result'),
      resolvedAt: '2026-08-10T10:04:05.050Z'
    })).toThrow(PollTieResultDeliveryPendingError);
    expect(claimPollDeliveryById(db, {
      deliveryId: 'poll-result:round-1:page:2',
      claimToken: 'delivery-page-too-early',
      now: '2026-08-10T10:04:05.050Z',
      leaseExpiresAt: '2026-08-10T10:06:00.000Z'
    })).toBeUndefined();
    const pageClaim = claimPollDeliveryById(db, {
      deliveryId: 'poll-result:round-1:page:2',
      claimToken: 'delivery-page-2',
      now: '2026-08-10T10:04:05.100Z',
      leaseExpiresAt: '2026-08-10T10:06:00.000Z'
    });
    expect(pageClaim?.delivery).toMatchObject({
      deliveryBatchKey: 'poll-result:round-1',
      deliverySequence: 1
    });
    expect(markPollDeliverySent(db, {
      deliveryId: 'poll-result:round-1:page:2',
      claimToken: 'delivery-page-2',
      messageId: 'wa-result-page-2',
      sentAt: '2026-08-10T10:04:05.200Z'
    })).toBe(true);

    expect(() => resolvePollTie(db, {
      roundId: 'round-1',
      selectedOptionIds: ['unknown'],
      resolverIdentityId: 'identity-admin',
      resolverWid: 'admin@s.whatsapp.net',
      delivery: delivery('bad-resolution', 'result'),
      resolvedAt: '2026-08-10T10:04:05.250Z'
    })).toThrow(/only tied options/i);
    expect(getPollDelivery(db, 'bad-resolution')).toBeUndefined();

    resolvePollTie(db, {
      roundId: 'round-1',
      selectedOptionIds: ['option-a'],
      resolverIdentityId: 'identity-admin',
      resolverWid: 'admin@s.whatsapp.net',
      reason: 'Declared chair decision',
      delivery: delivery('resolution-delivery', 'result'),
      resolvedAt: '2026-08-10T10:04:05.500Z'
    });
    expect(getPollAggregate(db, 'poll-1')).toMatchObject({
      poll: { status: 'resolved' },
      rounds: [{ status: 'finalized' }]
    });
    expect(db.get<{ selected: string }>(
      `SELECT selected_option_ids_json AS selected
         FROM poll_resolutions WHERE round_id = ?`,
      'round-1'
    )?.selected).toBe('["option-a"]');
    expect(claimPollDeliveryById(db, {
      deliveryId: 'resolution-delivery',
      claimToken: 'delivery-claim-3',
      now: '2026-08-10T10:04:06.000Z',
      leaseExpiresAt: '2026-08-10T10:06:00.000Z'
    })).toBeDefined();
    expect(markPollDeliverySent(db, {
      deliveryId: 'resolution-delivery',
      claimToken: 'delivery-claim-3',
      messageId: 'wa-result-2',
      sentAt: '2026-08-10T10:04:07.000Z'
    })).toBe(true);
    expect(getPollRetentionAnchor(db, 'poll-1')).toBe('2026-08-10T10:04:07.000Z');
    expect(listPollCleanupCandidateIds(db, {
      terminalBefore: '2026-08-10T10:04:06.999Z'
    })).toEqual([]);
    expect(listPollCleanupCandidateIds(db, {
      terminalBefore: '2026-08-10T10:05:00.000Z'
    })).toEqual(['poll-1']);
    expect(markPollCleanupReview(db, {
      pollId: 'poll-1',
      nextReviewAt: '2026-08-10T10:10:00.000Z'
    })).toBe(true);
    expect(listPollCleanupCandidateIds(db, {
      terminalBefore: '2026-08-10T10:09:59.999Z'
    })).toEqual([]);
    expect(listPollCleanupCandidateIds(db, {
      terminalBefore: '2026-08-10T10:10:00.000Z'
    })).toEqual(['poll-1']);
    expect(purgePollBallotData(db, {
      pollId: 'poll-1',
      terminalBefore: '2026-08-10T10:05:00.000Z',
      purgedAt: '2026-08-10T10:05:01.000Z'
    })).toBe(true);
    expect(listPollBallots(db, 'round-1')).toEqual([]);
    expect(db.get<{ count: number }>(
      'SELECT COUNT(*) AS count FROM poll_readbacks WHERE round_id = ?',
      'round-1'
    )?.count).toBe(0);
    expect(getPollResult(db, 'round-1')).toEqual(result);
    expect(getPollDelivery(db, 'poll-result:round-1')).toMatchObject({
      status: 'sent',
      messageId: 'wa-result-1'
    });
  });

  it('keeps manual rounds ineligible for finalization until an explicit close request', async () => {
    const db = await openDatabase(roots, registries);
    const definition = pollDefinitionSchema.parse({
      ...decideDefinition(),
      closing: { kind: 'manual' }
    });
    createPoll(db, createInput(definition));
    publishPoll(db);
    expect(claimPollRoundFinalization(db, {
      roundId: 'round-1',
      claimToken: 'claim-early',
      now: COMPUTED_AT,
      leaseExpiresAt: '2026-08-10T10:05:00.000Z'
    })).toBeUndefined();
    expect(requestPollRoundClose(db, {
      roundId: 'round-1',
      requestedAt: COMPUTED_AT
    })).toBe(true);
    expect(claimPollRoundFinalization(db, {
      roundId: 'round-1',
      claimToken: 'claim-manual',
      now: COMPUTED_AT,
      leaseExpiresAt: '2026-08-10T10:05:00.000Z'
    })?.claimToken).toBe('claim-manual');
  });

  it('anchors duration deadlines to publication and permits an idempotent early close', async () => {
    const db = await openDatabase(roots, registries);
    const definition = pollDefinitionSchema.parse({
      ...decideDefinition(),
      closing: {
        kind: 'deadline',
        deadline: { mode: 'after_publish', durationMinutes: 60 }
      }
    });
    expect(createPoll(db, createInput(definition)).rounds[0]?.closesAt).toBeUndefined();
    expect(claimPollRoundPublication(db, {
      roundId: 'round-1',
      claimToken: 'publication-delayed',
      now: '2026-08-10T09:30:00.000Z',
      leaseExpiresAt: '2026-08-10T09:35:00.000Z'
    })).toBeDefined();
    capturePollElectorate(db, {
      roundId: 'round-1',
      claimToken: 'publication-delayed',
      electorate: electorateFixture(),
      capturedAt: '2026-08-10T09:30:00.000Z'
    });
    startPollRoundPublicationAttempt(db, {
      roundId: 'round-1',
      claimToken: 'publication-delayed',
      startedAt: '2026-08-10T09:44:00.000Z'
    });
    expect(markPollRoundPublished(db, {
      roundId: 'round-1',
      claimToken: 'publication-delayed',
      pollWaMessageId: 'wa-poll-delayed',
      acceptedAt: '2026-08-10T09:45:00.000Z'
    })).toBe(true);
    expect(getPollAggregate(db, 'poll-1')?.rounds[0]?.closesAt)
      .toBe('2026-08-10T10:45:00.000Z');
    expect(requestPollRoundClose(db, {
      roundId: 'round-1',
      requestedAt: '2026-08-10T10:00:00.000Z'
    })).toBe(true);
    expect(requestPollRoundClose(db, {
      roundId: 'round-1',
      requestedAt: '2026-08-10T10:15:00.000Z'
    })).toBe(true);
    expect(getPollAggregate(db, 'poll-1')?.rounds[0]?.closesAt)
      .toBe('2026-08-10T10:00:00.000Z');
    expect(claimPollRoundFinalization(db, {
      roundId: 'round-1',
      claimToken: 'claim-early-deadline',
      now: '2026-08-10T10:00:00.000Z',
      leaseExpiresAt: '2026-08-10T10:05:00.000Z'
    })?.claimToken).toBe('claim-early-deadline');
  });

  it('advances cleanup recovery beyond one hundred deferred terminal polls', async () => {
    const db = await openDatabase(roots, registries);
    const definitionJson = JSON.stringify(decideDefinition());
    db.transaction(() => {
      for (let index = 0; index < 101; index += 1) {
        const suffix = String(index).padStart(3, '0');
        const pollId = `cleanup-poll-${suffix}`;
        const roundId = `cleanup-round-${suffix}`;
        db.run(
          `INSERT INTO polls (
             id, scope_id, chat_id, creator_identity_id, creator_wid, creator_label,
             purpose, definition_json, status, created_at, updated_at, resolved_at
           ) VALUES (?, 'scope-1', 'group-1@g.us', 'identity-creator',
             'creator@s.whatsapp.net', 'Creator', 'decide', ?, 'resolved', ?, ?, ?)`,
          pollId,
          definitionJson,
          CREATED_AT,
          '2026-08-10T10:00:00.000Z',
          '2026-08-10T10:00:00.000Z'
        );
        db.run(
          `INSERT INTO poll_rounds (
             id, poll_id, round_number, status, question, allow_multiple_answers,
             publish_idempotency_key, publication_outcome, created_at, updated_at
           ) VALUES (?, ?, 1, 'finalized', 'Question?', 0, ?, 'accepted', ?, ?)`,
          roundId,
          pollId,
          `cleanup-publish-${suffix}`,
          CREATED_AT,
          '2026-08-10T10:00:00.000Z'
        );
        db.run(
          `INSERT INTO poll_deliveries (
             id, poll_id, round_id, kind, delivery_key, chat_id, text,
             idempotency_key, status, message_id, created_at, updated_at, sent_at
           ) VALUES (?, ?, ?, 'result', ?, 'group-1@g.us', 'Result', ?,
             'sent', ?, ?, ?, ?)`,
          `cleanup-delivery-${suffix}`,
          pollId,
          roundId,
          `cleanup-delivery-key-${suffix}`,
          `cleanup-idempotency-${suffix}`,
          `wa-result-${suffix}`,
          '2026-08-10T10:00:00.000Z',
          '2026-08-10T10:00:00.000Z',
          '2026-08-10T10:00:00.000Z'
        );
      }
    });

    const firstBatch = listPollCleanupCandidateIds(db, {
      terminalBefore: '2026-08-10T10:01:00.000Z',
      limit: 100
    });
    expect(firstBatch).toHaveLength(100);
    for (const pollId of firstBatch) {
      expect(markPollCleanupReview(db, {
        pollId,
        nextReviewAt: '2026-08-10T10:06:00.000Z'
      })).toBe(true);
    }
    expect(listPollCleanupCandidateIds(db, {
      terminalBefore: '2026-08-10T10:01:00.000Z',
      limit: 100
    })).toEqual(['cleanup-poll-100']);
  });
});

function definitionBase(id = 'poll-1') {
  return {
    schemaVersion: 1 as const,
    id,
    question: 'Which option?',
    closing: {
      kind: 'deadline' as const,
      deadline: { mode: 'at' as const, closesAt: CLOSES_AT }
    },
    quorum: { kind: 'percentage' as const, minimumTurnoutBasisPoints: 5000 },
    electorate: { kind: 'members_at_publication' as const }
  };
}

function decideDefinition(): PollDefinition {
  return pollDefinitionSchema.parse({
    ...definitionBase(),
    purpose: 'decide',
    options: [
      { id: 'option-a', label: 'Option A', ordinal: 1 },
      { id: 'option-b', label: 'Option B', ordinal: 2 }
    ],
    rule: { kind: 'plurality' },
    tiePolicy: { kind: 'authorized_choice' }
  });
}

function measureDefinition(): PollDefinition {
  return pollDefinitionSchema.parse({
    ...definitionBase('measure-poll'),
    purpose: 'measure',
    options: [
      { id: 'low', label: 'Low', ordinal: 1 },
      { id: 'mid', label: 'Medium', ordinal: 2 },
      { id: 'high', label: 'High', ordinal: 3 }
    ],
    rule: { kind: 'ordered_scale' }
  });
}

function countDefinition(): PollDefinition {
  return pollDefinitionSchema.parse({
    ...definitionBase('count-poll'),
    purpose: 'count',
    options: [
      { id: 'one', label: '1', ordinal: 1, numericValue: 1 },
      { id: 'three', label: '3', ordinal: 2, numericValue: 3 }
    ],
    rule: { kind: 'sum', unit: 'crashpads' }
  });
}

function ballot(
  voterIdentityId: string,
  selectedOptionIds: string[],
  sourceWaMessageId: string,
  interactedAt = '2026-08-10T09:05:00.000Z'
): PollBallot {
  return pollBallotSchema.parse({
    roundId: 'round-1',
    voterIdentityId,
    voterWid: `${voterIdentityId}@s.whatsapp.net`,
    selectedOptionIds,
    source: { kind: 'transport_event', waMessageId: sourceWaMessageId },
    interactedAt
  });
}

function createInput(definition: PollDefinition) {
  return {
    definition,
    scopeId: 'scope-1',
    chatId: 'group-1@g.us',
    groupId: 'group-stable-1',
    creatorIdentityId: 'identity-creator',
    creatorWid: 'creator@s.whatsapp.net',
    creatorLabel: 'Creator',
    roundId: 'round-1',
    publishIdempotencyKey: 'publish-poll-1-round-1',
    maxActivePollsPerChat: 20,
    createdAt: CREATED_AT
  };
}

function electorateFixture(): PollElector[] {
  return [
    { voterIdentityId: 'identity-2', voterWid: '222@s.whatsapp.net', displayLabel: 'Two' },
    { voterIdentityId: 'identity-1', voterWid: '111@s.whatsapp.net', displayLabel: 'One' }
  ];
}

function publishPoll(
  db: PluginDatabase,
  pollWaMessageId = 'wa-poll-1',
  publishedAt = CREATED_AT
): boolean {
  const claimToken = 'publication-claim-1';
  const leaseExpiresAt = new Date(Date.parse(publishedAt) + 5 * 60_000).toISOString();
  const claim = claimPollRoundPublication(db, {
    roundId: 'round-1',
    claimToken,
    now: publishedAt,
    leaseExpiresAt
  });
  if (!claim) {
    return false;
  }
  capturePollElectorate(db, {
    roundId: 'round-1',
    claimToken,
    electorate: electorateFixture(),
    capturedAt: publishedAt
  });
  startPollRoundPublicationAttempt(db, {
    roundId: 'round-1',
    claimToken,
    startedAt: publishedAt
  });
  return markPollRoundPublished(db, {
    roundId: 'round-1',
    claimToken,
    pollWaMessageId,
    acceptedAt: publishedAt
  });
}

function delivery(id: string, kind: 'result' | 'tie' | 'cancelled' | 'failure') {
  return {
    id,
    kind,
    deliveryKey: `poll-1:round-1:${id}`,
    chatId: 'group-1@g.us',
    text: `Localized ${kind}`,
    idempotencyKey: `send:${id}`
  };
}

async function openDatabase(
  roots: string[],
  registries: PluginDatabaseRegistry[]
): Promise<PluginDatabase> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'poll-assistant-'));
  roots.push(rootDir);
  const options = {
    rootDir,
    whatsAppAccountId: 'account-1',
    pluginId: POLL_ASSISTANT_PLUGIN_ID,
    declarations: pollAssistantDatabases
  };
  await migratePluginDatabases({
    ...options,
    packageDir: path.resolve('.cache/official-plugin-tests/poll-assistant/src')
  });
  const registry = createPluginDatabaseRegistry(options);
  registries.push(registry);
  return pollsDatabase(registry);
}
