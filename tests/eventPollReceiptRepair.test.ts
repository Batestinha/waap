import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyLocalEventPollReceiptRepair,
  ensureIdempotentCentralReceipt,
  eventVoteSnapshotSha256,
  findReceiptOrderingConflicts,
  openRepairDatabase,
  participantLedgerSha256,
  projectReceiptOrderedVotes,
  repairPlanSha256,
  type CentralReceiptStore,
  type EventPollReceiptRepairPlan,
  type EventVoteSnapshot,
  type PollRevision
} from '../src/tools/repairEventPollReceiptHistory';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('historical event poll receipt repair', () => {
  it('projects Afonso\'s same-interaction withdrawal by first durable receipt and excludes post-cutoff revisions', () => {
    const revisions = [
      revision({
        sourceWaMsgId: 'false_group_3EB049E77C3AB7E2F9F23E_pedro',
        selectedOptionIds: ['ride'],
        selectedOptionNames: ['2) Ride'],
        selectedOptionNumbers: [2],
        interactedAt: '2026-08-27T20:26:25.000Z',
        receivedAt: '2026-08-27T20:26:25.885Z'
      }),
      revision({
        sourceWaMsgId: 'false_group_3EB0030F3897A870CB7DFA_pedro',
        selectedOptionIds: [],
        selectedOptionNames: [],
        selectedOptionNumbers: [],
        interactedAt: '2026-08-27T20:26:25.000Z',
        receivedAt: '2026-08-27T20:26:26.101Z'
      }),
      revision({
        sourceWaMsgId: 'false_group_post_cutoff',
        selectedOptionIds: ['going'],
        selectedOptionNames: ['1) Going'],
        selectedOptionNumbers: [1],
        interactedAt: '2026-08-27T23:00:00.001Z',
        receivedAt: '2026-08-27T23:00:00.002Z'
      })
    ];

    expect(projectReceiptOrderedVotes(revisions, '2026-08-27T23:00:00.000Z')).toEqual([
      expect.objectContaining({
        sourceWaMsgId: 'false_group_3EB0030F3897A870CB7DFA_pedro',
        selectedOptionIds: [],
        selectedOptionNames: [],
        selectedOptionNumbers: [],
        receivedAt: '2026-08-27T20:26:26.101Z'
      })
    ]);
    expect(findReceiptOrderingConflicts(revisions)).toEqual([
      expect.objectContaining({
        voterWid: '100000000000019@lid',
        legacySourceWinner: 'false_group_3EB049E77C3AB7E2F9F23E_pedro',
        receiptSourceWinner: 'false_group_3EB0030F3897A870CB7DFA_pedro'
      })
    ]);
  });

  it('applies the exact reviewed snapshot once and leaves participant evidence untouched on retries', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'event-poll-receipt-repair-'));
    temporaryDirectories.push(directory);
    const db = openRepairDatabase(path.join(directory, 'events.sqlite'));
    try {
      createRepairSchema(db);
      const beforeVotes = eventVotes(false);
      const afterVotes = eventVotes(true);
      const participants = participantRows();
      insertFixture(db, beforeVotes, participants);
      const conflicts = findReceiptOrderingConflicts([
        revision({
          sourceWaMsgId: 'vote-pedro-selected',
          selectedOptionIds: ['ride-hash'],
          selectedOptionNames: ['2) Ride'],
          selectedOptionNumbers: [2],
          interactedAt: '2026-08-27T20:26:25.000Z',
          receivedAt: '2026-08-27T20:26:25.885Z'
        }),
        revision({
          sourceWaMsgId: 'vote-pedro-withdrawn',
          selectedOptionIds: [],
          selectedOptionNames: [],
          selectedOptionNumbers: [],
          interactedAt: '2026-08-27T20:26:25.000Z',
          receivedAt: '2026-08-27T20:26:26.101Z'
        })
      ]);
      const plan: EventPollReceiptRepairPlan = {
        schemaVersion: 1,
        operation: 'repair-event-poll-receipt-history',
        repairId: 'event-poll-receipt:evt-2ad4bae7:generation-1:test:v1',
        eventId: 'evt-2ad4bae7',
        scopeId: 'scope-events',
        groupId: 'group-events',
        eventStatus: 'active',
        groupLifecycleStatus: 'poll_closed',
        pollWaMsgId: 'poll-attendance',
        pollGeneration: 1,
        cutoff: '2026-08-27T23:00:00.000Z',
        accountId: 'account@c.us',
        coverage: {
          voteHistoryStartedAt: '2026-08-27T08:38:01.145Z',
          voteReceiptHistoryStartedAt: '2026-08-27T08:38:01.145Z',
          validatedThrough: '2026-08-27T23:00:00.000Z'
        },
        beforeSnapshotSha256: eventVoteSnapshotSha256(beforeVotes),
        afterSnapshotSha256: eventVoteSnapshotSha256(afterVotes),
        attendanceBefore: 5,
        attendanceAfter: 4,
        participantLedgerSha256: participantLedgerSha256(participants),
        participantCount: participants.length,
        projectedVotes: afterVotes,
        orderingConflicts: conflicts
      };
      const planSha256 = repairPlanSha256(plan);
      const participantsBefore = db.prepare(
        'SELECT * FROM event_group_participants WHERE event_id = ? ORDER BY wid'
      ).all(plan.eventId);

      const first = applyLocalEventPollReceiptRepair({
        db,
        plan,
        expectedPlanSha256: planSha256,
        appliedAt: '2026-08-30T02:30:00.000Z'
      });
      const retry = applyLocalEventPollReceiptRepair({
        db,
        plan,
        expectedPlanSha256: planSha256,
        appliedAt: '2026-08-30T02:31:00.000Z'
      });

      expect(first.alreadyApplied).toBe(false);
      expect(retry.alreadyApplied).toBe(true);
      expect(retry.receipt).toEqual(first.receipt);
      expect(db.prepare('SELECT poll_close_cutoff_at FROM event_records WHERE id = ?').get(plan.eventId))
        .toEqual({ poll_close_cutoff_at: plan.cutoff });
      expect(db.prepare(
        `SELECT source_wa_msg_id, selected_option_numbers_json, interacted_at, received_at
           FROM event_votes WHERE event_id = ? AND voter_identity_id = 'identity-pedro'`
      ).get(plan.eventId)).toEqual({
        source_wa_msg_id: 'vote-pedro-withdrawn',
        selected_option_numbers_json: '[]',
        interacted_at: '2026-08-27T20:26:25.000Z',
        received_at: '2026-08-27T20:26:26.101Z'
      });
      expect(db.prepare('SELECT * FROM event_group_participants WHERE event_id = ? ORDER BY wid').all(plan.eventId))
        .toEqual(participantsBefore);
      expect(db.prepare(
        "SELECT count(*) AS count FROM event_logs WHERE action = 'events.historical_poll_receipt_repair'"
      ).get()).toEqual({ count: 1 });
    } finally {
      db.close();
    }
  });

  it('creates one immutable central receipt and accepts only exact retries', async () => {
    const records = new Map<string, Parameters<CentralReceiptStore['create']>[0]>();
    const store: CentralReceiptStore = {
      async find(id) {
        return records.get(id) ?? null;
      },
      async create(record) {
        if (records.has(record.id)) throw new Error('duplicate');
        records.set(record.id, record);
      }
    };
    const receipt = {
      id: 'repair:event-poll-receipt:test',
      action: 'events.historical_poll_receipt_repair',
      scopeId: 'scope-events',
      groupId: 'group-events',
      targetJson: { eventId: 'evt-2ad4bae7' },
      metadataJson: { planSha256: 'a'.repeat(64) }
    };

    await expect(ensureIdempotentCentralReceipt(store, receipt)).resolves.toEqual({ alreadyPresent: false });
    await expect(ensureIdempotentCentralReceipt(store, receipt)).resolves.toEqual({ alreadyPresent: true });
    await expect(ensureIdempotentCentralReceipt(store, {
      ...receipt,
      metadataJson: { planSha256: 'b'.repeat(64) }
    })).rejects.toThrow('conflicts with the expected immutable receipt');
    expect(records).toHaveLength(1);
  });
});

function revision(overrides: Partial<PollRevision>): PollRevision {
  return {
    accountId: 'account@c.us',
    canonicalMessageId: 'poll-attendance',
    revisionId: `${revision.nextId++}`,
    sourceWaMsgId: 'vote-source',
    voterWid: '100000000000019@lid',
    selectedOptions: [],
    selectedOptionIds: [],
    selectedOptionNames: [],
    selectedOptionNumbers: [],
    interactedAt: '2026-08-27T20:26:25.000Z',
    receivedAt: '2026-08-27T20:26:25.000Z',
    payloadCompleteness: 12,
    ...overrides
  };
}
revision.nextId = 1;

function eventVotes(withdrawPedro: boolean): EventVoteSnapshot[] {
  const voters = ['alice', 'bruno', 'carla', 'diana'].map((name, index): EventVoteSnapshot => ({
    voterIdentityId: `identity-${name}`,
    voterWid: `${name}@lid`,
    selectedOptionIds: ['going-hash'],
    selectedOptionNames: ['1) Going'],
    selectedOptionNumbers: [1],
    sourceWaMsgId: withdrawPedro ? `vote-${name}` : null,
    interactedAt: `2026-08-27T10:00:0${index}.000Z`,
    receivedAt: withdrawPedro ? `2026-08-27T10:00:0${index}.100Z` : null
  }));
  return [...voters, {
    voterIdentityId: 'identity-pedro',
    voterWid: '100000000000019@lid',
    selectedOptionIds: withdrawPedro ? [] : ['ride-hash'],
    selectedOptionNames: withdrawPedro ? [] : ['2) Ride'],
    selectedOptionNumbers: withdrawPedro ? [] : [2],
    sourceWaMsgId: withdrawPedro ? 'vote-pedro-withdrawn' : null,
    interactedAt: '2026-08-27T20:26:25.000Z',
    receivedAt: withdrawPedro ? '2026-08-27T20:26:26.101Z' : null
  }];
}

function participantRows() {
  return ['alice@lid', 'bruno@lid', 'carla@lid', 'diana@lid', '100000000000019@lid', 'creator@s.whatsapp.net']
    .map((wid, index) => ({
      event_id: 'evt-2ad4bae7',
      wid,
      identity_id: wid.startsWith('creator') ? 'identity-creator' : null,
      evidence_digest: wid.startsWith('creator') ? 'evidence' : null,
      status_code: 200,
      message: null,
      is_group_creator: 0,
      is_invite_v4_sent: 0,
      required_creator_membership_status: wid.startsWith('creator') ? 'membership_confirmed' : null,
      created_at: `2026-08-27T23:02:0${index}.000Z`
    }));
}

function createRepairSchema(db: ReturnType<typeof openRepairDatabase>): void {
  db.exec(`
    CREATE TABLE event_records (
      id TEXT PRIMARY KEY,
      scope_id TEXT NOT NULL,
      group_id TEXT,
      event_status TEXT NOT NULL,
      group_lifecycle_status TEXT NOT NULL,
      poll_wa_msg_id TEXT,
      poll_generation INTEGER NOT NULL,
      poll_options_json TEXT NOT NULL,
      response_classes_json TEXT NOT NULL,
      poll_close_cutoff_at TEXT
    );
    CREATE TABLE event_votes (
      event_id TEXT NOT NULL,
      voter_identity_id TEXT NOT NULL,
      voter_wid TEXT NOT NULL,
      selected_option_ids_json TEXT NOT NULL,
      selected_option_names_json TEXT NOT NULL,
      selected_option_numbers_json TEXT NOT NULL,
      interacted_at TEXT,
      updated_at TEXT NOT NULL,
      source_wa_msg_id TEXT,
      received_at TEXT,
      PRIMARY KEY (event_id, voter_identity_id)
    );
    CREATE TABLE event_group_participants (
      event_id TEXT NOT NULL,
      wid TEXT NOT NULL,
      identity_id TEXT,
      evidence_digest TEXT,
      status_code INTEGER,
      message TEXT,
      is_group_creator INTEGER NOT NULL DEFAULT 0,
      is_invite_v4_sent INTEGER NOT NULL DEFAULT 0,
      required_creator_membership_status TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (event_id, wid)
    );
    CREATE TABLE event_logs (
      id TEXT PRIMARY KEY,
      event_id TEXT,
      action TEXT NOT NULL,
      metadata_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
}

function insertFixture(
  db: ReturnType<typeof openRepairDatabase>,
  votes: EventVoteSnapshot[],
  participants: ReturnType<typeof participantRows>
): void {
  db.prepare(
    `INSERT INTO event_records (
       id, scope_id, group_id, event_status, group_lifecycle_status, poll_wa_msg_id,
       poll_generation, poll_options_json, response_classes_json, poll_close_cutoff_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
  ).run(
    'evt-2ad4bae7',
    'scope-events',
    'group-events',
    'active',
    'poll_closed',
    'poll-attendance',
    1,
    JSON.stringify([
      { id: 'going', label: 'Going', responseClassId: 'attending' },
      { id: 'ride', label: 'Ride', responseClassId: 'attending' }
    ]),
    JSON.stringify([{ id: 'attending', includeInAttendanceCount: true }])
  );
  const insertVote = db.prepare(
    `INSERT INTO event_votes (
       event_id, voter_identity_id, voter_wid, selected_option_ids_json,
       selected_option_names_json, selected_option_numbers_json, interacted_at,
       updated_at, source_wa_msg_id, received_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const vote of votes) {
    insertVote.run(
      'evt-2ad4bae7',
      vote.voterIdentityId,
      vote.voterWid,
      JSON.stringify(vote.selectedOptionIds),
      JSON.stringify(vote.selectedOptionNames),
      JSON.stringify(vote.selectedOptionNumbers),
      vote.interactedAt,
      '2026-08-27T23:00:08.963Z',
      vote.sourceWaMsgId,
      vote.receivedAt
    );
  }
  const insertParticipant = db.prepare(
    `INSERT INTO event_group_participants (
       event_id, wid, identity_id, evidence_digest, status_code, message,
       is_group_creator, is_invite_v4_sent, required_creator_membership_status, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const participant of participants) {
    insertParticipant.run(...Object.values(participant));
  }
}
