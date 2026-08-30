import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { comparePollVoteRevisions } from '../platform/transport/pollVoteOrdering';

const REPAIR_ACTION = 'events.historical_poll_receipt_repair';
const RECEIPT_KIND = 'wabp-event-poll-receipt-repair';
const RECEIPT_SCHEMA_VERSION = 1;
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const requiredStringSchema = z.string().trim().min(1).max(1024);
const canonicalTimestampSchema = z.string().datetime({ offset: true }).transform((value) => {
  const canonical = new Date(value).toISOString();
  if (canonical !== value) {
    throw new Error(`Timestamp must use canonical UTC millisecond form: ${value}`);
  }
  return canonical;
});

interface EventRow {
  id: string;
  scope_id: string;
  group_id: string | null;
  event_status: string;
  group_lifecycle_status: string;
  poll_wa_msg_id: string | null;
  poll_generation: number;
  poll_options_json: string;
  response_classes_json: string;
  poll_close_cutoff_at: string | null;
}

interface EventVoteRow {
  event_id: string;
  voter_identity_id: string;
  voter_wid: string;
  selected_option_ids_json: string;
  selected_option_names_json: string;
  selected_option_numbers_json: string;
  source_wa_msg_id: string | null;
  interacted_at: string | null;
  received_at: string | null;
}

interface ParticipantRow {
  event_id: string;
  wid: string;
  identity_id: string | null;
  evidence_digest: string | null;
  status_code: number | null;
  message: string | null;
  is_group_creator: number;
  is_invite_v4_sent: number;
  required_creator_membership_status: string | null;
  created_at: string;
}

interface RawPollRevisionRow {
  accountId: string;
  canonicalMessageId: string;
  revisionId: string;
  sourceWaMsgId: string;
  voterWid: string;
  selectedOptions: unknown;
  selectedOptionIds: unknown;
  selectedOptionNames: unknown;
  selectedOptionNumbers: unknown;
  interactedAt: Date;
  receivedAt: Date;
  payloadCompleteness: number;
}

export interface PollRevision {
  accountId: string;
  canonicalMessageId: string;
  revisionId: string;
  sourceWaMsgId: string;
  voterWid: string;
  selectedOptions: Array<{ id?: string | undefined; name?: string | undefined; number?: number | undefined }>;
  selectedOptionIds: string[];
  selectedOptionNames: string[];
  selectedOptionNumbers: number[];
  interactedAt: string;
  receivedAt: string;
  payloadCompleteness: number;
}

export interface ProjectedPollVote {
  accountId: string;
  canonicalMessageId: string;
  sourceWaMsgId: string;
  voterWid: string;
  selectedOptionIds: string[];
  selectedOptionNames: string[];
  selectedOptionNumbers: number[];
  interactedAt: string;
  receivedAt: string;
}

export interface EventVoteSnapshot {
  voterIdentityId: string;
  voterWid: string;
  selectedOptionIds: string[];
  selectedOptionNames: string[];
  selectedOptionNumbers: number[];
  sourceWaMsgId: string | null;
  interactedAt: string | null;
  receivedAt: string | null;
}

export interface ReceiptOrderingConflict {
  accountId: string;
  canonicalMessageId: string;
  voterWid: string;
  interactedAt: string;
  legacySourceWinner: string;
  receiptSourceWinner: string;
  revisions: Array<{
    sourceWaMsgId: string;
    interactedAt: string;
    receivedAt: string;
    selectedOptionIds: string[];
    selectedOptionNames: string[];
    selectedOptionNumbers: number[];
  }>;
}

export interface EventPollReceiptRepairPlan {
  schemaVersion: 1;
  operation: 'repair-event-poll-receipt-history';
  repairId: string;
  eventId: string;
  scopeId: string;
  groupId: string | null;
  eventStatus: string;
  groupLifecycleStatus: string;
  pollWaMsgId: string;
  pollGeneration: number;
  cutoff: string;
  accountId: string;
  coverage: {
    voteHistoryStartedAt: string;
    voteReceiptHistoryStartedAt: string;
    validatedThrough: string;
  };
  beforeSnapshotSha256: string;
  afterSnapshotSha256: string;
  attendanceBefore: number;
  attendanceAfter: number;
  participantLedgerSha256: string;
  participantCount: number;
  projectedVotes: EventVoteSnapshot[];
  orderingConflicts: ReceiptOrderingConflict[];
}

export interface EventPollReceiptRepairReceipt {
  schemaVersion: 1;
  kind: typeof RECEIPT_KIND;
  repairId: string;
  planSha256: string;
  appliedAt: string;
  plan: EventPollReceiptRepairPlan;
}

interface PollCoverage {
  accountId: string;
  voteHistoryStartedAt: string;
  voteReceiptHistoryStartedAt: string;
}

interface CentralReceiptRecord {
  id: string;
  action: string;
  scopeId: string | null;
  groupId: string | null;
  targetJson: unknown;
  metadataJson: unknown;
}

export interface CentralReceiptStore {
  find(id: string): Promise<CentralReceiptRecord | null>;
  create(record: CentralReceiptRecord): Promise<void>;
}

export function projectReceiptOrderedVotes(
  revisions: readonly PollRevision[],
  cutoff?: string
): ProjectedPollVote[] {
  const cutoffTimestamp = cutoff === undefined ? undefined : Date.parse(cutoff);
  if (cutoff !== undefined && !Number.isFinite(cutoffTimestamp)) {
    throw new Error(`Invalid poll projection cutoff: ${cutoff}`);
  }
  const sources = canonicalPollSources(revisions).filter((source) => {
    if (cutoffTimestamp === undefined) return true;
    return Date.parse(source.interactedAt) <= cutoffTimestamp && Date.parse(source.receivedAt) <= cutoffTimestamp;
  });
  const currentByVoter = new Map<string, ProjectedPollVote>();
  for (const source of sources) {
    const key = `${source.accountId}\0${source.canonicalMessageId}\0${source.voterWid}`;
    const existing = currentByVoter.get(key);
    if (!existing || comparePollVoteRevisions(toOrdering(source), toOrdering(existing)) > 0) {
      currentByVoter.set(key, source);
    }
  }
  return [...currentByVoter.values()].sort(compareProjectedVotes);
}

export function findReceiptOrderingConflicts(
  revisions: readonly PollRevision[]
): ReceiptOrderingConflict[] {
  const grouped = new Map<string, ProjectedPollVote[]>();
  for (const source of canonicalPollSources(revisions)) {
    const key = [source.accountId, source.canonicalMessageId, source.voterWid, source.interactedAt].join('\0');
    const values = grouped.get(key) ?? [];
    values.push(source);
    grouped.set(key, values);
  }
  const conflicts: ReceiptOrderingConflict[] = [];
  for (const values of grouped.values()) {
    if (values.length < 2) continue;
    const byReceipt = [...values].sort((left, right) => comparePollVoteRevisions(toOrdering(left), toOrdering(right)));
    const byLegacySource = [...values].sort((left, right) => left.sourceWaMsgId.localeCompare(right.sourceWaMsgId));
    const receiptWinner = byReceipt.at(-1)!;
    const legacyWinner = byLegacySource.at(-1)!;
    if (ballotSha256(receiptWinner) === ballotSha256(legacyWinner)) continue;
    conflicts.push({
      accountId: receiptWinner.accountId,
      canonicalMessageId: receiptWinner.canonicalMessageId,
      voterWid: receiptWinner.voterWid,
      interactedAt: receiptWinner.interactedAt,
      legacySourceWinner: legacyWinner.sourceWaMsgId,
      receiptSourceWinner: receiptWinner.sourceWaMsgId,
      revisions: byReceipt.map((revision) => ({
        sourceWaMsgId: revision.sourceWaMsgId,
        interactedAt: revision.interactedAt,
        receivedAt: revision.receivedAt,
        selectedOptionIds: revision.selectedOptionIds,
        selectedOptionNames: revision.selectedOptionNames,
        selectedOptionNumbers: revision.selectedOptionNumbers
      }))
    });
  }
  return conflicts.sort((left, right) => canonicalJson(left).localeCompare(canonicalJson(right)));
}

export function eventVoteSnapshotSha256(votes: readonly EventVoteSnapshot[]): string {
  return sha256(canonicalEventVoteSnapshot(votes));
}

export function participantLedgerSha256(participants: readonly ParticipantRow[]): string {
  return sha256([...participants].sort((left, right) => left.wid.localeCompare(right.wid)));
}

export function eventAttendanceCount(event: EventRow, votes: readonly EventVoteSnapshot[]): number {
  const options = parseJsonArray<{
    id: string;
    label: string;
    responseClassId: string;
  }>(event.poll_options_json, 'event poll options');
  const responseClasses = parseJsonArray<{
    id: string;
    includeInAttendanceCount: boolean;
  }>(event.response_classes_json, 'event response classes');
  const includedClasses = new Set(
    responseClasses.filter((entry) => entry.includeInAttendanceCount === true).map((entry) => entry.id)
  );
  const includedOptions = new Set(
    options.filter((option) => includedClasses.has(option.responseClassId)).map((option) => option.id)
  );
  const attendingIdentities = new Set<string>();
  for (const vote of votes) {
    const selected = new Set<string>();
    for (const number of vote.selectedOptionNumbers) {
      const option = options[number - 1];
      if (option) selected.add(option.id);
    }
    for (const name of vote.selectedOptionNames) {
      const option = options.find((candidate) => candidate.label === name);
      if (option) selected.add(option.id);
    }
    for (const id of vote.selectedOptionIds) {
      const option = options.find((candidate) => candidate.id === id);
      if (option) selected.add(option.id);
      const index = Number(id);
      if (!option && Number.isSafeInteger(index) && index >= 0 && options[index]) {
        selected.add(options[index]!.id);
      }
    }
    if ([...selected].some((optionId) => includedOptions.has(optionId))) {
      attendingIdentities.add(vote.voterIdentityId);
    }
  }
  return attendingIdentities.size;
}

export function repairPlanSha256(plan: EventPollReceiptRepairPlan): string {
  return sha256(plan);
}

export function applyLocalEventPollReceiptRepair(input: {
  db: DatabaseSync;
  plan: EventPollReceiptRepairPlan;
  expectedPlanSha256: string;
  appliedAt: string;
}): { receipt: EventPollReceiptRepairReceipt; alreadyApplied: boolean } {
  const expectedPlanSha256 = sha256Schema.parse(input.expectedPlanSha256);
  const appliedAt = canonicalTimestampSchema.parse(input.appliedAt);
  const receiptId = localReceiptId(input.plan.repairId);
  const existing = readLocalReceipt(input.db, receiptId);
  if (existing) {
    if (existing.planSha256 !== expectedPlanSha256) {
      throw new Error('Existing local repair receipt does not match the reviewed plan.');
    }
    validateAppliedLocalState(input.db, existing);
    return { receipt: existing, alreadyApplied: true };
  }
  const actualPlanSha256 = repairPlanSha256(input.plan);
  if (actualPlanSha256 !== expectedPlanSha256) {
    throw new Error('Event poll receipt repair plan changed after review.');
  }
  const receipt: EventPollReceiptRepairReceipt = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    kind: RECEIPT_KIND,
    repairId: input.plan.repairId,
    planSha256: actualPlanSha256,
    appliedAt,
    plan: input.plan
  };
  input.db.exec('BEGIN IMMEDIATE;');
  try {
    const event = requireRepairableEvent(input.db, input.plan);
    const beforeVotes = readEventVoteSnapshot(input.db, input.plan.eventId);
    const participants = readParticipants(input.db, input.plan.eventId);
    if (eventVoteSnapshotSha256(beforeVotes) !== input.plan.beforeSnapshotSha256) {
      throw new Error('Stored event attendance changed after the repair plan was reviewed.');
    }
    if (participantLedgerSha256(participants) !== input.plan.participantLedgerSha256) {
      throw new Error('Event participant evidence changed after the repair plan was reviewed.');
    }
    if (eventAttendanceCount(event, beforeVotes) !== input.plan.attendanceBefore) {
      throw new Error('Stored event attendance count no longer matches the repair plan.');
    }
    const cutoffResult = input.db.prepare(
      `UPDATE event_records
          SET poll_close_cutoff_at = ?
        WHERE id = ?
          AND poll_wa_msg_id = ?
          AND poll_generation = ?
          AND (poll_close_cutoff_at IS NULL OR poll_close_cutoff_at = ?)`
    ).run(
      input.plan.cutoff,
      input.plan.eventId,
      input.plan.pollWaMsgId,
      input.plan.pollGeneration,
      input.plan.cutoff
    );
    if (cutoffResult.changes !== 1) {
      throw new Error('Unable to persist the recovered immutable event cutoff.');
    }
    input.db.prepare('DELETE FROM event_votes WHERE event_id = ?').run(input.plan.eventId);
    const insertVote = input.db.prepare(
      `INSERT INTO event_votes (
         event_id, voter_identity_id, voter_wid, selected_option_ids_json,
         selected_option_names_json, selected_option_numbers_json, source_wa_msg_id,
         interacted_at, received_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const vote of input.plan.projectedVotes) {
      insertVote.run(
        input.plan.eventId,
        vote.voterIdentityId,
        vote.voterWid,
        JSON.stringify(vote.selectedOptionIds),
        JSON.stringify(vote.selectedOptionNames),
        JSON.stringify(vote.selectedOptionNumbers),
        vote.sourceWaMsgId,
        vote.interactedAt,
        vote.receivedAt,
        appliedAt
      );
    }
    const afterVotes = readEventVoteSnapshot(input.db, input.plan.eventId);
    if (eventVoteSnapshotSha256(afterVotes) !== input.plan.afterSnapshotSha256) {
      throw new Error('Repaired event attendance does not match the reviewed projection.');
    }
    if (eventAttendanceCount(event, afterVotes) !== input.plan.attendanceAfter) {
      throw new Error('Repaired event attendance count does not match the reviewed projection.');
    }
    if (participantLedgerSha256(readParticipants(input.db, input.plan.eventId)) !== input.plan.participantLedgerSha256) {
      throw new Error('Event participant evidence changed during the repair transaction.');
    }
    input.db.prepare(
      'INSERT INTO event_logs (id, event_id, action, metadata_json, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(receiptId, input.plan.eventId, REPAIR_ACTION, canonicalJson(receipt), appliedAt);
    input.db.exec('COMMIT;');
  } catch (error) {
    input.db.exec('ROLLBACK;');
    throw error;
  }
  validateAppliedLocalState(input.db, receipt);
  return { receipt, alreadyApplied: false };
}

export async function ensureIdempotentCentralReceipt(
  store: CentralReceiptStore,
  expected: CentralReceiptRecord
): Promise<{ alreadyPresent: boolean }> {
  const existing = await store.find(expected.id);
  if (existing) {
    assertCentralReceiptMatches(existing, expected);
    return { alreadyPresent: true };
  }
  try {
    await store.create(expected);
    return { alreadyPresent: false };
  } catch (error) {
    const raced = await store.find(expected.id);
    if (!raced) throw error;
    assertCentralReceiptMatches(raced, expected);
    return { alreadyPresent: true };
  }
}

export function openRepairDatabase(filePath: string, readOnly = false): DatabaseSync {
  const db = new DatabaseSync(filePath, { readOnly });
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 10000;');
  return db;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      mode: { type: 'string' },
      'event-id': { type: 'string' },
      cutoff: { type: 'string' },
      'expected-plan-sha256': { type: 'string' },
      'plugin-database-file': { type: 'string' }
    },
    strict: true,
    allowPositionals: false
  });
  const mode = z.enum(['scan', 'plan', 'apply', 'check']).parse(values.mode);
  const prisma = new PrismaClient();
  let db: DatabaseSync | undefined;
  try {
    if (mode === 'scan') {
      const conflicts = findReceiptOrderingConflicts(await readPollRevisions(prisma));
      writeJson({
        schemaVersion: RECEIPT_SCHEMA_VERSION,
        kind: 'wabp-poll-receipt-conflict-scan',
        conflictCount: conflicts.length,
        scanSha256: sha256(conflicts),
        conflicts
      });
      return;
    }
    const eventId = requiredStringSchema.parse(values['event-id']);
    const cutoff = canonicalTimestampSchema.parse(values.cutoff);
    const databaseFile = values['plugin-database-file']
      ? path.resolve(values['plugin-database-file'])
      : discoverEventDatabase(requiredStringSchema.parse(process.env.PLUGIN_DATABASE_DIR), eventId);
    db = openRepairDatabase(databaseFile, mode === 'plan' || mode === 'check');
    const repairId = repairIdForEvent(db, eventId, cutoff);
    if (mode === 'check') {
      const receipt = requireLocalReceipt(db, localReceiptId(repairId));
      validateAppliedLocalState(db, receipt);
      await requireCentralReceipt(prisma, receipt);
      writeJson({ mode, verified: true, receipt });
      return;
    }
    if (mode === 'apply') {
      const expectedPlanSha256 = sha256Schema.parse(values['expected-plan-sha256']);
      const existing = readLocalReceipt(db, localReceiptId(repairId));
      if (existing) {
        if (existing.planSha256 !== expectedPlanSha256) {
          throw new Error('Existing repair receipt does not match --expected-plan-sha256.');
        }
        validateAppliedLocalState(db, existing);
        const central = await ensureCentralReceipt(prisma, existing);
        writeJson({ mode, alreadyApplied: true, central, receipt: existing });
        return;
      }
      const plan = await buildRepairPlan(prisma, db, eventId, cutoff);
      const result = applyLocalEventPollReceiptRepair({
        db,
        plan,
        expectedPlanSha256,
        appliedAt: new Date().toISOString()
      });
      const central = await ensureCentralReceipt(prisma, result.receipt);
      writeJson({ mode, alreadyApplied: result.alreadyApplied, central, receipt: result.receipt });
      return;
    }
    const plan = await buildRepairPlan(prisma, db, eventId, cutoff);
    writeJson({ mode, planSha256: repairPlanSha256(plan), plan });
  } finally {
    db?.close();
    await prisma.$disconnect();
  }
}

async function buildRepairPlan(
  prisma: PrismaClient,
  db: DatabaseSync,
  eventId: string,
  cutoff: string
): Promise<EventPollReceiptRepairPlan> {
  const event = requireEvent(db, eventId);
  if (!event.poll_wa_msg_id) throw new Error(`Event ${eventId} has no attendance poll.`);
  if (event.event_status !== 'active' || event.group_lifecycle_status !== 'poll_closed') {
    throw new Error(`Event ${eventId} is not in the expected active/poll_closed repair state.`);
  }
  if (event.poll_close_cutoff_at && canonicalTimestamp(event.poll_close_cutoff_at) !== cutoff) {
    throw new Error(`Event ${eventId} already has a different immutable cutoff.`);
  }
  const revisions = await readPollRevisions(prisma, event.poll_wa_msg_id);
  if (revisions.length === 0) throw new Error(`No durable vote history exists for ${event.poll_wa_msg_id}.`);
  const coverage = await readPollCoverage(prisma, event.poll_wa_msg_id, cutoff);
  const projected = projectReceiptOrderedVotes(revisions, cutoff);
  const projectedVotes: EventVoteSnapshot[] = [];
  const existingIdentityByWid = new Map(
    readEventVoteSnapshot(db, eventId).map((vote) => [vote.voterWid, vote.voterIdentityId])
  );
  for (const vote of projected) {
    const voterIdentityId = await resolveIdentityId(prisma, vote.voterWid);
    const existingIdentityId = existingIdentityByWid.get(vote.voterWid);
    if (existingIdentityId && existingIdentityId !== voterIdentityId) {
      throw new Error(`Authoritative identity drift detected for ${vote.voterWid}.`);
    }
    projectedVotes.push({
      voterIdentityId,
      voterWid: vote.voterWid,
      selectedOptionIds: vote.selectedOptionIds,
      selectedOptionNames: vote.selectedOptionNames,
      selectedOptionNumbers: vote.selectedOptionNumbers,
      sourceWaMsgId: vote.sourceWaMsgId,
      interactedAt: vote.interactedAt,
      receivedAt: vote.receivedAt
    });
  }
  const beforeVotes = readEventVoteSnapshot(db, eventId);
  const participants = readParticipants(db, eventId);
  const canonicalProjected = canonicalEventVoteSnapshot(projectedVotes);
  return {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    operation: 'repair-event-poll-receipt-history',
    repairId: repairIdFor(event, cutoff),
    eventId,
    scopeId: event.scope_id,
    groupId: event.group_id,
    eventStatus: event.event_status,
    groupLifecycleStatus: event.group_lifecycle_status,
    pollWaMsgId: event.poll_wa_msg_id,
    pollGeneration: event.poll_generation,
    cutoff,
    accountId: coverage.accountId,
    coverage: {
      voteHistoryStartedAt: coverage.voteHistoryStartedAt,
      voteReceiptHistoryStartedAt: coverage.voteReceiptHistoryStartedAt,
      validatedThrough: cutoff
    },
    beforeSnapshotSha256: eventVoteSnapshotSha256(beforeVotes),
    afterSnapshotSha256: eventVoteSnapshotSha256(canonicalProjected),
    attendanceBefore: eventAttendanceCount(event, beforeVotes),
    attendanceAfter: eventAttendanceCount(event, canonicalProjected),
    participantLedgerSha256: participantLedgerSha256(participants),
    participantCount: participants.length,
    projectedVotes: canonicalProjected,
    orderingConflicts: findReceiptOrderingConflicts(revisions)
  };
}

function canonicalPollSources(revisions: readonly PollRevision[]): ProjectedPollVote[] {
  const grouped = new Map<string, PollRevision[]>();
  for (const revision of revisions) {
    const key = [
      revision.accountId,
      revision.canonicalMessageId,
      revision.voterWid,
      revision.sourceWaMsgId
    ].join('\0');
    const values = grouped.get(key) ?? [];
    values.push(revision);
    grouped.set(key, values);
  }
  const sources: ProjectedPollVote[] = [];
  for (const revisionsForSource of grouped.values()) {
    const byReceipt = [...revisionsForSource].sort(compareRawRevisionsByReceipt);
    const first = byReceipt[0]!;
    const payload = [...revisionsForSource].sort((left, right) => {
      return right.payloadCompleteness - left.payloadCompleteness
        || Date.parse(right.receivedAt) - Date.parse(left.receivedAt)
        || compareRevisionIds(right.revisionId, left.revisionId);
    })[0]!;
    sources.push({
      accountId: first.accountId,
      canonicalMessageId: first.canonicalMessageId,
      sourceWaMsgId: first.sourceWaMsgId,
      voterWid: first.voterWid,
      selectedOptionIds: payload.selectedOptionIds,
      selectedOptionNames: payload.selectedOptionNames,
      selectedOptionNumbers: payload.selectedOptionNumbers,
      interactedAt: first.interactedAt,
      receivedAt: first.receivedAt
    });
  }
  return sources;
}

function compareRawRevisionsByReceipt(left: PollRevision, right: PollRevision): number {
  return Date.parse(left.receivedAt) - Date.parse(right.receivedAt)
    || compareRevisionIds(left.revisionId, right.revisionId);
}

function compareRevisionIds(left: string, right: string): number {
  const leftValue = BigInt(left);
  const rightValue = BigInt(right);
  return leftValue === rightValue ? 0 : leftValue < rightValue ? -1 : 1;
}

function compareProjectedVotes(left: ProjectedPollVote, right: ProjectedPollVote): number {
  return left.accountId.localeCompare(right.accountId)
    || left.canonicalMessageId.localeCompare(right.canonicalMessageId)
    || left.voterWid.localeCompare(right.voterWid);
}

function toOrdering(vote: ProjectedPollVote): {
  interactedAt: Date;
  receivedAt: Date;
  sourceWaMsgId: string;
} {
  return {
    interactedAt: new Date(vote.interactedAt),
    receivedAt: new Date(vote.receivedAt),
    sourceWaMsgId: vote.sourceWaMsgId
  };
}

function ballotSha256(vote: Pick<ProjectedPollVote,
  'selectedOptionIds' | 'selectedOptionNames' | 'selectedOptionNumbers'>): string {
  return sha256({
    selectedOptionIds: vote.selectedOptionIds,
    selectedOptionNames: vote.selectedOptionNames,
    selectedOptionNumbers: vote.selectedOptionNumbers
  });
}

function canonicalEventVoteSnapshot(votes: readonly EventVoteSnapshot[]): EventVoteSnapshot[] {
  return votes.map((vote) => ({
    voterIdentityId: requiredStringSchema.parse(vote.voterIdentityId),
    voterWid: requiredStringSchema.parse(vote.voterWid),
    selectedOptionIds: [...vote.selectedOptionIds],
    selectedOptionNames: [...vote.selectedOptionNames],
    selectedOptionNumbers: [...vote.selectedOptionNumbers],
    sourceWaMsgId: vote.sourceWaMsgId?.trim() || null,
    interactedAt: vote.interactedAt ? canonicalTimestamp(vote.interactedAt) : null,
    receivedAt: vote.receivedAt ? canonicalTimestamp(vote.receivedAt) : null
  })).sort((left, right) => left.voterIdentityId.localeCompare(right.voterIdentityId));
}

function readEventVoteSnapshot(db: DatabaseSync, eventId: string): EventVoteSnapshot[] {
  const rows = db.prepare(
    `SELECT event_id, voter_identity_id, voter_wid, selected_option_ids_json,
            selected_option_names_json, selected_option_numbers_json, source_wa_msg_id,
            interacted_at, received_at
       FROM event_votes
      WHERE event_id = ?
      ORDER BY voter_identity_id`
  ).all(eventId) as unknown as EventVoteRow[];
  return canonicalEventVoteSnapshot(rows.map((row) => ({
    voterIdentityId: row.voter_identity_id,
    voterWid: row.voter_wid,
    selectedOptionIds: parseJsonArray<string>(row.selected_option_ids_json, 'selected option IDs'),
    selectedOptionNames: parseJsonArray<string>(row.selected_option_names_json, 'selected option names'),
    selectedOptionNumbers: parseJsonArray<number>(row.selected_option_numbers_json, 'selected option numbers'),
    sourceWaMsgId: row.source_wa_msg_id,
    interactedAt: row.interacted_at,
    receivedAt: row.received_at
  })));
}

function readParticipants(db: DatabaseSync, eventId: string): ParticipantRow[] {
  return db.prepare(
    `SELECT event_id, wid, identity_id, evidence_digest, status_code, message,
            is_group_creator, is_invite_v4_sent, required_creator_membership_status, created_at
       FROM event_group_participants
      WHERE event_id = ?
      ORDER BY wid`
  ).all(eventId) as unknown as ParticipantRow[];
}

function requireEvent(db: DatabaseSync, eventId: string): EventRow {
  const row = db.prepare(
    `SELECT id, scope_id, group_id, event_status, group_lifecycle_status,
            poll_wa_msg_id, poll_generation, poll_options_json, response_classes_json,
            poll_close_cutoff_at
       FROM event_records
      WHERE id = ?`
  ).get(eventId) as unknown as EventRow | undefined;
  if (!row) throw new Error(`Event ${eventId} was not found in the selected plugin database.`);
  return row;
}

function requireRepairableEvent(db: DatabaseSync, plan: EventPollReceiptRepairPlan): EventRow {
  const event = requireEvent(db, plan.eventId);
  if (
    event.scope_id !== plan.scopeId
    || event.group_id !== plan.groupId
    || event.event_status !== plan.eventStatus
    || event.group_lifecycle_status !== plan.groupLifecycleStatus
    || event.poll_wa_msg_id !== plan.pollWaMsgId
    || event.poll_generation !== plan.pollGeneration
  ) {
    throw new Error('Event lifecycle or poll identity changed after the repair plan was reviewed.');
  }
  if (event.poll_close_cutoff_at && canonicalTimestamp(event.poll_close_cutoff_at) !== plan.cutoff) {
    throw new Error('Event immutable cutoff conflicts with the reviewed repair plan.');
  }
  return event;
}

function readLocalReceipt(db: DatabaseSync, id: string): EventPollReceiptRepairReceipt | undefined {
  const row = db.prepare(
    'SELECT action, metadata_json FROM event_logs WHERE id = ?'
  ).get(id) as unknown as { action: string; metadata_json: string } | undefined;
  if (!row) return undefined;
  if (row.action !== REPAIR_ACTION) throw new Error('Local repair receipt ID is occupied by another action.');
  return parseReceipt(JSON.parse(row.metadata_json) as unknown);
}

function requireLocalReceipt(db: DatabaseSync, id: string): EventPollReceiptRepairReceipt {
  const receipt = readLocalReceipt(db, id);
  if (!receipt) throw new Error(`Local event repair receipt ${id} does not exist.`);
  return receipt;
}

function parseReceipt(value: unknown): EventPollReceiptRepairReceipt {
  if (!isObject(value) || value.schemaVersion !== RECEIPT_SCHEMA_VERSION || value.kind !== RECEIPT_KIND) {
    throw new Error('Stored event repair receipt has an unsupported schema.');
  }
  const repairId = requiredStringSchema.parse(value.repairId);
  const planSha256 = sha256Schema.parse(value.planSha256);
  const appliedAt = canonicalTimestampSchema.parse(value.appliedAt);
  if (!isObject(value.plan)) throw new Error('Stored event repair receipt has no plan.');
  const plan = value.plan as unknown as EventPollReceiptRepairPlan;
  if (repairPlanSha256(plan) !== planSha256 || plan.repairId !== repairId) {
    throw new Error('Stored event repair receipt plan digest is invalid.');
  }
  return { schemaVersion: 1, kind: RECEIPT_KIND, repairId, planSha256, appliedAt, plan };
}

function validateAppliedLocalState(db: DatabaseSync, receipt: EventPollReceiptRepairReceipt): void {
  const event = requireRepairableEvent(db, receipt.plan);
  if (canonicalTimestamp(event.poll_close_cutoff_at ?? '') !== receipt.plan.cutoff) {
    throw new Error('Recovered immutable cutoff is missing from the repaired event.');
  }
  const votes = readEventVoteSnapshot(db, receipt.plan.eventId);
  if (eventVoteSnapshotSha256(votes) !== receipt.plan.afterSnapshotSha256) {
    throw new Error('Current event attendance no longer matches the repair receipt.');
  }
  if (eventAttendanceCount(event, votes) !== receipt.plan.attendanceAfter) {
    throw new Error('Current event attendance count no longer matches the repair receipt.');
  }
  const participants = readParticipants(db, receipt.plan.eventId);
  if (
    participants.length !== receipt.plan.participantCount
    || participantLedgerSha256(participants) !== receipt.plan.participantLedgerSha256
  ) {
    throw new Error('Event participant evidence no longer matches the repair receipt.');
  }
}

async function readPollRevisions(prisma: PrismaClient, pollWaMsgId?: string): Promise<PollRevision[]> {
  const select = Prisma.sql`
    SELECT account_id AS "accountId",
           canonical_message_id AS "canonicalMessageId",
           revision_id::text AS "revisionId",
           source_wa_msg_id AS "sourceWaMsgId",
           voter_wid AS "voterWid",
           selected_options_json AS "selectedOptions",
           selected_option_ids_json AS "selectedOptionIds",
           selected_option_names_json AS "selectedOptionNames",
           selected_option_numbers_json AS "selectedOptionNumbers",
           interacted_at AS "interactedAt",
           received_at AS "receivedAt",
           payload_completeness AS "payloadCompleteness"
      FROM whatsmeow.wabp_poll_vote_history`;
  const rows = pollWaMsgId
    ? await prisma.$queryRaw<RawPollRevisionRow[]>(Prisma.sql`${select} WHERE canonical_message_id = ${pollWaMsgId}`)
    : await prisma.$queryRaw<RawPollRevisionRow[]>(select);
  return rows.map(normalizePollRevision);
}

function normalizePollRevision(row: RawPollRevisionRow): PollRevision {
  return {
    accountId: requiredStringSchema.parse(row.accountId),
    canonicalMessageId: requiredStringSchema.parse(row.canonicalMessageId),
    revisionId: requiredStringSchema.parse(row.revisionId),
    sourceWaMsgId: requiredStringSchema.parse(row.sourceWaMsgId),
    voterWid: requiredStringSchema.parse(row.voterWid),
    selectedOptions: normalizeSelectedOptions(row.selectedOptions),
    selectedOptionIds: normalizeStringArray(row.selectedOptionIds, 'selected option IDs'),
    selectedOptionNames: normalizeStringArray(row.selectedOptionNames, 'selected option names'),
    selectedOptionNumbers: normalizeNumberArray(row.selectedOptionNumbers, 'selected option numbers'),
    interactedAt: canonicalTimestamp(row.interactedAt),
    receivedAt: canonicalTimestamp(row.receivedAt),
    payloadCompleteness: z.number().int().nonnegative().parse(row.payloadCompleteness)
  };
}

async function readPollCoverage(
  prisma: PrismaClient,
  pollWaMsgId: string,
  cutoff: string
): Promise<PollCoverage> {
  const rows = await prisma.$queryRaw<Array<{
    accountId: string;
    voteHistoryStartedAt: Date | null;
    voteReceiptHistoryStartedAt: Date | null;
  }>>(Prisma.sql`
    SELECT account_id AS "accountId",
           vote_history_started_at AS "voteHistoryStartedAt",
           vote_receipt_history_started_at AS "voteReceiptHistoryStartedAt"
      FROM whatsmeow.wabp_poll_creations
     WHERE canonical_message_id = ${pollWaMsgId}`);
  if (rows.length !== 1) throw new Error(`Expected exactly one durable poll creation for ${pollWaMsgId}.`);
  const row = rows[0]!;
  if (!row.voteHistoryStartedAt || !row.voteReceiptHistoryStartedAt) {
    throw new Error(`Poll ${pollWaMsgId} does not have complete durable receipt history.`);
  }
  const voteHistoryStartedAt = canonicalTimestamp(row.voteHistoryStartedAt);
  const voteReceiptHistoryStartedAt = canonicalTimestamp(row.voteReceiptHistoryStartedAt);
  if (Date.parse(voteHistoryStartedAt) > Date.parse(cutoff) || Date.parse(voteReceiptHistoryStartedAt) > Date.parse(cutoff)) {
    throw new Error(`Poll ${pollWaMsgId} receipt history does not cover the requested cutoff.`);
  }
  return {
    accountId: requiredStringSchema.parse(row.accountId),
    voteHistoryStartedAt,
    voteReceiptHistoryStartedAt
  };
}

async function resolveIdentityId(prisma: PrismaClient, wid: string): Promise<string> {
  const [direct, alias] = await Promise.all([
    prisma.waIdentity.findUnique({ where: { wid }, select: { id: true } }),
    prisma.waIdentityAlias.findUnique({ where: { wid }, select: { identityId: true } })
  ]);
  const identities = new Set([direct?.id, alias?.identityId].filter((value): value is string => Boolean(value)));
  if (identities.size !== 1) {
    throw new Error(`Expected exactly one authoritative identity for ${wid}; found ${identities.size}.`);
  }
  return [...identities][0]!;
}

async function ensureCentralReceipt(
  prisma: PrismaClient,
  receipt: EventPollReceiptRepairReceipt
): Promise<{ alreadyPresent: boolean }> {
  return ensureIdempotentCentralReceipt(prismaCentralReceiptStore(prisma), centralReceiptRecord(receipt));
}

async function requireCentralReceipt(prisma: PrismaClient, receipt: EventPollReceiptRepairReceipt): Promise<void> {
  const expected = centralReceiptRecord(receipt);
  const existing = await prismaCentralReceiptStore(prisma).find(expected.id);
  if (!existing) throw new Error(`Central repair receipt ${expected.id} does not exist.`);
  assertCentralReceiptMatches(existing, expected);
}

function prismaCentralReceiptStore(prisma: PrismaClient): CentralReceiptStore {
  return {
    async find(id) {
      return prisma.auditLog.findUnique({
        where: { id },
        select: { id: true, action: true, scopeId: true, groupId: true, targetJson: true, metadataJson: true }
      });
    },
    async create(record) {
      await prisma.auditLog.create({
        data: {
          id: record.id,
          action: record.action,
          ...(record.scopeId ? { scopeId: record.scopeId } : {}),
          ...(record.groupId ? { groupId: record.groupId } : {}),
          targetJson: record.targetJson as Prisma.InputJsonValue,
          metadataJson: record.metadataJson as Prisma.InputJsonValue
        }
      });
    }
  };
}

function centralReceiptRecord(receipt: EventPollReceiptRepairReceipt): CentralReceiptRecord {
  return {
    id: centralReceiptId(receipt.repairId),
    action: REPAIR_ACTION,
    scopeId: receipt.plan.scopeId,
    groupId: receipt.plan.groupId,
    targetJson: {
      eventId: receipt.plan.eventId,
      pollWaMsgId: receipt.plan.pollWaMsgId,
      pollGeneration: receipt.plan.pollGeneration
    },
    metadataJson: receipt
  };
}

function assertCentralReceiptMatches(actual: CentralReceiptRecord, expected: CentralReceiptRecord): void {
  if (canonicalJson(actual) !== canonicalJson(expected)) {
    throw new Error(`Central repair receipt ${expected.id} conflicts with the expected immutable receipt.`);
  }
}

function repairIdForEvent(db: DatabaseSync, eventId: string, cutoff: string): string {
  return repairIdFor(requireEvent(db, eventId), cutoff);
}

function repairIdFor(event: EventRow, cutoff: string): string {
  const cutoffDigest = sha256(cutoff).slice(0, 16);
  return `event-poll-receipt:${event.id}:generation-${event.poll_generation}:${cutoffDigest}:v1`;
}

function localReceiptId(repairId: string): string {
  return `repair:${repairId}`;
}

function centralReceiptId(repairId: string): string {
  return `repair:${repairId}`;
}

function discoverEventDatabase(rootDir: string, eventId: string): string {
  const root = path.resolve(rootDir);
  const candidates = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(root, entry.name, 'official.community-events', 'events.sqlite'))
    .filter(existsSync)
    .filter((candidate) => {
      const db = openRepairDatabase(candidate, true);
      try {
        return Boolean(db.prepare('SELECT 1 FROM event_records WHERE id = ?').get(eventId));
      } finally {
        db.close();
      }
    });
  if (candidates.length !== 1) {
    throw new Error(`Expected exactly one Community Events database for ${eventId}; found ${candidates.length}.`);
  }
  return candidates[0]!;
}

function normalizeSelectedOptions(value: unknown): PollRevision['selectedOptions'] {
  if (!Array.isArray(value)) throw new Error('Poll selected options must be an array.');
  return value.map((entry) => {
    if (!isObject(entry)) throw new Error('Poll selected option must be an object.');
    return {
      ...(typeof entry.id === 'string' ? { id: entry.id } : {}),
      ...(typeof entry.name === 'string' ? { name: entry.name } : {}),
      ...(typeof entry.number === 'number' ? { number: entry.number } : {})
    };
  });
}

function normalizeStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new Error(`Poll ${label} must be a string array.`);
  }
  return [...value] as string[];
}

function normalizeNumberArray(value: unknown, label: string): number[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'number' || !Number.isInteger(entry))) {
    throw new Error(`Poll ${label} must be an integer array.`);
  }
  return [...value] as number[];
}

function parseJsonArray<T>(value: string, label: string): T[] {
  const parsed = JSON.parse(value) as unknown;
  if (!Array.isArray(parsed)) throw new Error(`${label} must be a JSON array.`);
  return parsed as T[];
}

function canonicalTimestamp(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error(`Invalid timestamp: ${String(value)}`);
  return date.toISOString();
}

function sha256(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalValue(entry)])
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

if (require.main === module) {
  void main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
