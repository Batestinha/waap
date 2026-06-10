import {
  DecisionPollStatus,
  PollSelectionRule,
  Prisma,
  type DecisionPoll,
  type DecisionPollMessage,
  type PrismaClient
} from '@prisma/client';
import { prisma } from '../../db/prisma';
import type { AuditLogger } from '../../audit/auditLog';
import { PrismaAuditLogger } from '../../audit/auditLog';
import type { PollVoteUpdate, TransportAdapter } from '../../wa/transportTypes';
import { enqueueJob, type BotJobQueue } from '../../jobs/queue';
import { UserLabelService, userRef } from '../../identity/userLabel';
import { resolveActorAliases } from '../../identity/messageActor';

const DEFAULT_MAX_OPTIONS_PER_POLL = 12;
const CONTINUATION_POLL_TITLE = '⬇️';
export const DECISION_POLL_RECONCILE_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 240_000];
const DECISION_POLL_MESSAGE_KIND_POLL = 'poll';
const DECISION_POLL_MESSAGE_KIND_TEXT = 'text';

export type DecisionPollOptionInput = string | {
  id: string;
  label: string;
};

export interface DecisionPollOption {
  id: string;
  label: string;
  number: number;
}

export interface DecisionPollPromptInput {
  purpose: string;
  subjectType?: string | undefined;
  subjectId?: string | undefined;
  question: string;
  options: DecisionPollOptionInput[];
  recipientWids: string[];
  eligibleVoterWids?: string[] | undefined;
  selectionRule?: PollSelectionRule | undefined;
  minSelections?: number | undefined;
  maxSelections?: number | undefined;
  maxOptionsPerPoll?: number | undefined;
  expiresAt?: Date | undefined;
}

export interface DecisionPollPromptResult {
  decisionPollId: string;
  messageIds: string[];
}

export interface DecisionPollLock {
  decisionPollId: string;
  purpose: string;
  subjectType?: string | undefined;
  subjectId?: string | undefined;
  voterWid: string;
  selectedOptions: DecisionPollOption[];
  selectionRule: PollSelectionRule;
}

export type DecisionPollObservationResult =
  | { handled: false }
  | { handled: true; locked: false; reason: 'already_closed' | 'expired' | 'ineligible_voter' | 'invalid_selection' | 'lost_race' }
  | { handled: true; locked: true; lock: DecisionPollLock };

type DecisionPollWithMessages = DecisionPoll & {
  messages: DecisionPollMessage[];
};

type DecisionPollMessageWithPoll = DecisionPollMessage & {
  decisionPoll: DecisionPoll;
};

interface NormalizedDecisionPollPromptInput {
  purpose: string;
  subjectType?: string | undefined;
  subjectId?: string | undefined;
  question: string;
  options: DecisionPollOption[];
  recipientWids: string[];
  eligibleVoterWids: string[];
  selectionRule: PollSelectionRule;
  minSelections: number;
  maxSelections: number;
  maxOptionsPerPoll: number;
  expiresAt?: Date | undefined;
}

export class DecisionPollManager {
  private readonly userLabels: UserLabelService;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly audit: AuditLogger = new PrismaAuditLogger(db),
    private readonly queue?: BotJobQueue | undefined
  ) {
    this.userLabels = new UserLabelService(db);
  }

  async prompt(input: DecisionPollPromptInput, transport: TransportAdapter): Promise<DecisionPollPromptResult> {
    const normalized = normalizePromptInput(input);
    const decisionPoll = await this.db.decisionPoll.create({
      data: {
        purpose: normalized.purpose,
        question: normalized.question,
        optionsJson: normalized.options as unknown as Prisma.InputJsonValue,
        eligibleVoterWidsJson: normalized.eligibleVoterWids as unknown as Prisma.InputJsonValue,
        selectionRule: normalized.selectionRule,
        minSelections: normalized.minSelections,
        maxSelections: normalized.maxSelections,
        ...(normalized.subjectType ? { subjectType: normalized.subjectType } : {}),
        ...(normalized.subjectId ? { subjectId: normalized.subjectId } : {}),
        ...(normalized.expiresAt ? { expiresAt: normalized.expiresAt } : {})
      }
    });

    const messageIds: string[] = [];
    const pollMessageIds: string[] = [];
    const optionChunks = chunkOptions(normalized.options, normalized.maxOptionsPerPoll);
    const pollContent = await transport.validatePollContent(normalized.question, normalized.options.map(renderPollOption));
    const promptRequiresText = !pollContent.titleFits;
    const entriesRequireText = !pollContent.optionsFit;
    for (const recipientWid of normalized.recipientWids) {
      const useTextEntries = entriesRequireText;
      if (promptRequiresText || useTextEntries) {
        const sent = await transport.sendText(recipientWid, normalized.question);
        if (sent.messageId) {
          messageIds.push(sent.messageId);
          await this.db.decisionPollMessage.create({
            data: {
              decisionPollId: decisionPoll.id,
              chatId: recipientWid,
              pollWaMsgId: sent.messageId,
              messageKind: DECISION_POLL_MESSAGE_KIND_TEXT
            }
          });
        }
      }
      if (useTextEntries) {
        const sent = await transport.sendText(recipientWid, renderNumberedEntries(normalized.options));
        if (sent.messageId) {
          messageIds.push(sent.messageId);
          await this.db.decisionPollMessage.create({
            data: {
              decisionPollId: decisionPoll.id,
              chatId: recipientWid,
              pollWaMsgId: sent.messageId,
              messageKind: DECISION_POLL_MESSAGE_KIND_TEXT
            }
          });
        }
        continue;
      }
      for (const [index, options] of optionChunks.entries()) {
        const sent = await transport.sendPoll(
          recipientWid,
          index === 0 && !promptRequiresText ? normalized.question : CONTINUATION_POLL_TITLE,
          options.map(renderPollOption),
          { allowMultipleAnswers: normalized.selectionRule === PollSelectionRule.MULTIPLE }
        );
        if (!sent.messageId) {
          continue;
        }
        messageIds.push(sent.messageId);
        pollMessageIds.push(sent.messageId);
        await this.db.decisionPollMessage.create({
          data: {
            decisionPollId: decisionPoll.id,
            chatId: recipientWid,
            pollWaMsgId: sent.messageId,
            messageKind: DECISION_POLL_MESSAGE_KIND_POLL
          }
        });
      }
    }
    if (pollMessageIds.length > 0) {
      await scheduleDecisionPollReconciliationJobs(this.queue, decisionPoll.id, normalized.expiresAt);
    }

    await this.audit.record({
      action: 'decision_poll.created',
      targetJson: {
        decisionPollId: decisionPoll.id,
        purpose: normalized.purpose,
        subjectId: normalized.subjectId
      },
      metadataJson: {
        selectionRule: normalized.selectionRule,
        minSelections: normalized.minSelections,
        maxSelections: normalized.maxSelections,
        maxOptionsPerPoll: normalized.maxOptionsPerPoll,
        messageIds
      }
    });

    return { decisionPollId: decisionPoll.id, messageIds };
  }

  async observeVote(
    vote: PollVoteUpdate,
    transport?: TransportAdapter,
    source = 'event'
  ): Promise<DecisionPollObservationResult> {
    const message = await this.db.decisionPollMessage.findUnique({
      where: { pollWaMsgId: vote.pollWaMsgId },
      include: { decisionPoll: true }
    }) as DecisionPollMessageWithPoll | null;
    if (!message) {
      return { handled: false };
    }
    const context = message.chatId.endsWith('@g.us') ? 'group' : 'private';
    const voter = await resolveActorAliases({
      wid: vote.voterWid,
      chatId: message.chatId,
      context,
      fromMe: vote.fromMe,
      transport
    });
    return this.consumeSelectionForVoterAliases({
      decisionPoll: message.decisionPoll,
      message,
      voterWids: voter.aliases,
      selectedOptions: resolveSelectedOptions(message.decisionPoll, vote),
      rawSelection: {
        ids: vote.selectedOptionIds,
        names: vote.selectedOptionNames,
        numbers: vote.selectedOptionNumbers
      },
      source,
      transport
    });
  }

  async lockBySubject(input: {
    purpose: string;
    subjectId: string;
    voterWid: string;
    voterWids?: string[] | undefined;
    optionIds: string[];
    transport?: TransportAdapter | undefined;
    source?: string | undefined;
  }): Promise<DecisionPollObservationResult> {
    const decisionPoll = await this.db.decisionPoll.findFirst({
      where: {
        purpose: input.purpose,
        subjectId: input.subjectId,
        status: DecisionPollStatus.OPEN
      },
      orderBy: { createdAt: 'asc' },
      include: { messages: true }
    }) as DecisionPollWithMessages | null;
    if (!decisionPoll) {
      return { handled: false };
    }

    const options = readOptions(decisionPoll);
    const selectedOptions = input.optionIds.flatMap((optionId) => {
      const option = options.find((row) => row.id === optionId);
      return option ? [option] : [];
    });
    const message = decisionPoll.messages[0];
    return this.consumeSelectionForVoterAliases({
      decisionPoll,
      message,
      voterWids: unique([input.voterWid, ...(input.voterWids ?? [])]),
      selectedOptions,
      rawSelection: {
        ids: selectedOptions.map((option) => option.id),
        names: selectedOptions.map((option) => option.label),
        numbers: selectedOptions.map((option) => option.number)
      },
      source: input.source ?? 'command',
      transport: input.transport
    });
  }

  async reconcile(decisionPollId: string, transport: TransportAdapter): Promise<DecisionPollObservationResult[]> {
    const messages = await this.db.decisionPollMessage.findMany({
      where: {
        decisionPollId,
        messageKind: DECISION_POLL_MESSAGE_KIND_POLL
      },
      orderBy: { createdAt: 'asc' }
    });
    const results: DecisionPollObservationResult[] = [];
    for (const message of messages) {
      const votes = await transport.getPollVotes(message.pollWaMsgId);
      for (const vote of votes) {
        results.push(await this.observeVote(vote, transport, 'reconcile'));
      }
    }
    return results;
  }

  async observeQuotedReply(input: {
    quotedMessageId: string;
    voterWid: string;
    body: string;
    fromMe?: boolean | undefined;
    transport?: TransportAdapter | undefined;
  }): Promise<DecisionPollObservationResult> {
    const message = await this.db.decisionPollMessage.findUnique({
      where: { pollWaMsgId: input.quotedMessageId },
      include: { decisionPoll: true }
    }) as DecisionPollMessageWithPoll | null;
    if (!message) {
      return { handled: false };
    }
    const options = readOptions(message.decisionPoll);
    const selectedOptions = parseDecisionReply(input.body, options);
    return this.consumeSelectionForVoterAliases({
      decisionPoll: message.decisionPoll,
      message,
      voterWids: await this.resolveVoterWids(input),
      selectedOptions,
      rawSelection: {
        ids: selectedOptions.map((option) => option.id),
        names: selectedOptions.map((option) => option.label),
        numbers: selectedOptions.map((option) => option.number)
      },
      source: 'quoted_reply',
      transport: input.transport
    });
  }

  async observePlainReply(input: {
    chatId: string;
    voterWid: string;
    body: string;
    fromMe?: boolean | undefined;
    transport?: TransportAdapter | undefined;
  }): Promise<DecisionPollObservationResult> {
    if (!isDecisionReplyBody(input.body)) {
      return { handled: false };
    }

    const chatIds = await this.resolvePlainReplyChatIds(input);
    const messages = await this.db.decisionPollMessage.findMany({
      where: {
        chatId: { in: chatIds },
        decisionPoll: {
          status: DecisionPollStatus.OPEN,
          OR: [
            { expiresAt: null },
            { expiresAt: { gt: new Date() } }
          ]
        }
      },
      include: { decisionPoll: true },
      orderBy: { createdAt: 'desc' },
      take: 20
    }) as DecisionPollMessageWithPoll[];
    const seenDecisionPollIds = new Set<string>();
    for (const message of messages) {
      if (seenDecisionPollIds.has(message.decisionPoll.id)) {
        continue;
      }
      seenDecisionPollIds.add(message.decisionPoll.id);
      const selectedOptions = parseDecisionReply(input.body, readOptions(message.decisionPoll));
      return this.consumeSelectionForVoterAliases({
        decisionPoll: message.decisionPoll,
        message,
        voterWids: await this.resolveVoterWids(input),
        selectedOptions,
        rawSelection: {
          ids: selectedOptions.map((option) => option.id),
          names: selectedOptions.map((option) => option.label),
          numbers: selectedOptions.map((option) => option.number)
        },
        source: 'plain_reply',
        transport: input.transport
      });
    }

    return { handled: false };
  }

  private async resolvePlainReplyChatIds(input: {
    chatId: string;
    voterWid: string;
    fromMe?: boolean | undefined;
    transport?: TransportAdapter | undefined;
  }): Promise<string[]> {
    const actor = await resolveActorAliases({
      wid: input.voterWid,
      chatId: input.chatId,
      context: 'private',
      fromMe: input.fromMe,
      transport: input.transport
    });
    return unique([input.chatId, ...actor.aliases]);
  }

  private async resolveVoterWids(input: {
    voterWid: string;
    fromMe?: boolean | undefined;
    transport?: TransportAdapter | undefined;
  }): Promise<string[]> {
    const actor = await resolveActorAliases({
      wid: input.voterWid,
      fromMe: input.fromMe,
      transport: input.transport
    });
    return actor.aliases;
  }

  private consumeSelectionForVoterAliases(input: {
    decisionPoll: DecisionPoll;
    message?: DecisionPollMessage | undefined;
    voterWids: string[];
    selectedOptions: DecisionPollOption[];
    rawSelection: {
      ids: string[];
      names: string[];
      numbers: number[];
    };
    source: string;
    transport?: TransportAdapter | undefined;
  }): Promise<DecisionPollObservationResult> {
    const voterWid = input.voterWids.find((wid) => isEligibleVoter(input.decisionPoll, wid)) ?? input.voterWids[0] ?? '';
    return this.consumeSelection({
      ...input,
      voterWid
    });
  }

  private async consumeSelection(input: {
    decisionPoll: DecisionPoll;
    message?: DecisionPollMessage | undefined;
    voterWid: string;
    selectedOptions: DecisionPollOption[];
    rawSelection: {
      ids: string[];
      names: string[];
      numbers: number[];
    };
    source: string;
    transport?: TransportAdapter | undefined;
  }): Promise<DecisionPollObservationResult> {
    if (input.decisionPoll.status !== DecisionPollStatus.OPEN) {
      return { handled: true, locked: false, reason: 'already_closed' };
    }
    if (input.decisionPoll.expiresAt && input.decisionPoll.expiresAt < new Date()) {
      await this.db.decisionPoll.updateMany({
        where: { id: input.decisionPoll.id, status: DecisionPollStatus.OPEN },
        data: { status: DecisionPollStatus.EXPIRED }
      });
      return { handled: true, locked: false, reason: 'expired' };
    }
    if (!isEligibleVoter(input.decisionPoll, input.voterWid)) {
      return { handled: true, locked: false, reason: 'ineligible_voter' };
    }

    await this.recordVote(input);
    const selectedOptions = await this.aggregateSelectedOptions(input.decisionPoll.id, input.voterWid, readOptions(input.decisionPoll));
    if (!isSelectionValid(input.decisionPoll, selectedOptions.length)) {
      return { handled: true, locked: false, reason: 'invalid_selection' };
    }

    const selectedOptionIds = selectedOptions.map((option) => option.id);
    const selectedOptionLabels = selectedOptions.map((option) => option.label);
    const locked = await this.db.decisionPoll.updateMany({
      where: { id: input.decisionPoll.id, status: DecisionPollStatus.OPEN },
      data: {
        status: DecisionPollStatus.LOCKED,
        lockedByWid: input.voterWid,
        lockedAt: new Date(),
        lockedOptionIdsJson: selectedOptionIds as unknown as Prisma.InputJsonValue,
        lockedOptionLabelsJson: selectedOptionLabels as unknown as Prisma.InputJsonValue
      }
    });
    if (locked.count !== 1) {
      return { handled: true, locked: false, reason: 'lost_race' };
    }

    const persisted = await this.db.decisionPoll.findUnique({
      where: { id: input.decisionPoll.id },
      include: { messages: true }
    }) as DecisionPollWithMessages | null;
    const lock = buildLock(persisted ?? { ...input.decisionPoll, messages: input.message ? [input.message] : [] }, input.voterWid, selectedOptions);
    await this.announceLock(persisted?.messages ?? (input.message ? [input.message] : []), lock, input.transport, input.message);
    await this.audit.record({
      action: 'decision_poll.locked',
      targetJson: {
        decisionPollId: lock.decisionPollId,
        purpose: lock.purpose,
        subjectId: lock.subjectId
      },
      metadataJson: {
        voterWid: lock.voterWid,
        selectedOptionIds,
        selectedOptionLabels,
        selectionRule: lock.selectionRule
      }
    });
    return { handled: true, locked: true, lock };
  }

  private async recordVote(input: {
    decisionPoll: DecisionPoll;
    message?: DecisionPollMessage | undefined;
    voterWid: string;
    selectedOptions: DecisionPollOption[];
    rawSelection: {
      ids: string[];
      names: string[];
      numbers: number[];
    };
    source: string;
  }): Promise<void> {
    const data = {
      decisionPollId: input.decisionPoll.id,
      ...(input.message ? { decisionPollMessageId: input.message.id } : {}),
      voterWid: input.voterWid,
      selectedOptionIdsJson: input.selectedOptions.map((option) => option.id) as unknown as Prisma.InputJsonValue,
      selectedOptionNamesJson: input.selectedOptions.map((option) => option.label) as unknown as Prisma.InputJsonValue,
      selectedOptionNumbersJson: input.selectedOptions.map((option) => option.number) as unknown as Prisma.InputJsonValue,
      source: input.source
    };

    if (!input.message) {
      await this.db.decisionPollVote.create({ data });
      return;
    }

    await this.db.decisionPollVote.upsert({
      where: {
        decisionPollMessageId_voterWid: {
          decisionPollMessageId: input.message.id,
          voterWid: input.voterWid
        }
      },
      create: data,
      update: {
        selectedOptionIdsJson: data.selectedOptionIdsJson,
        selectedOptionNamesJson: data.selectedOptionNamesJson,
        selectedOptionNumbersJson: data.selectedOptionNumbersJson,
        source: input.source,
        observedAt: new Date()
      }
    });
  }

  private async aggregateSelectedOptions(
    decisionPollId: string,
    voterWid: string,
    options: DecisionPollOption[]
  ): Promise<DecisionPollOption[]> {
    const votes = await this.db.decisionPollVote.findMany({
      where: { decisionPollId, voterWid },
      orderBy: { observedAt: 'asc' }
    });
    const selected = new Map<string, DecisionPollOption>();
    for (const vote of votes) {
      const voteOptions = resolveSelectedOptionsFromRaw(options, {
        ids: readStringArray(vote.selectedOptionIdsJson),
        names: readStringArray(vote.selectedOptionNamesJson),
        numbers: readNumberArray(vote.selectedOptionNumbersJson)
      });
      for (const option of voteOptions) {
        selected.set(option.id, option);
      }
    }
    return [...selected.values()].sort((left, right) => left.number - right.number);
  }

  private async announceLock(
    messages: DecisionPollMessage[],
    lock: DecisionPollLock,
    transport?: TransportAdapter | undefined,
    lockedMessage?: DecisionPollMessage | undefined
  ): Promise<void> {
    if (!transport) {
      return;
    }
    const text = await this.userLabels.render(renderLockNotice(lock), transport);
    for (const message of firstMessageByChat(messages, lockedMessage)) {
      await transport.sendText(message.chatId, text, { quotedMessageId: message.pollWaMsgId });
    }
  }
}

function normalizePromptInput(input: DecisionPollPromptInput): NormalizedDecisionPollPromptInput {
  const purpose = input.purpose.trim();
  const question = input.question.trim();
  const recipientWids = unique(input.recipientWids);
  if (!purpose) {
    throw new Error('DecisionPoll purpose is required.');
  }
  if (!question) {
    throw new Error('DecisionPoll question is required.');
  }
  if (recipientWids.length === 0) {
    throw new Error('DecisionPoll requires at least one recipient.');
  }

  const options = normalizeOptions(input.options);
  const selectionRule = input.selectionRule ?? PollSelectionRule.SINGLE;
  const { minSelections, maxSelections } = normalizeSelectionConstraints({
    selectionRule,
    optionCount: options.length,
    minSelections: input.minSelections,
    maxSelections: input.maxSelections
  });
  const maxOptionsPerPoll = normalizeMaxOptionsPerPoll(input.maxOptionsPerPoll, options.length);

  return {
    purpose,
    question,
    options,
    recipientWids,
    eligibleVoterWids: unique(input.eligibleVoterWids ?? recipientWids),
    selectionRule,
    minSelections,
    maxSelections,
    maxOptionsPerPoll,
    ...(input.subjectType ? { subjectType: input.subjectType } : {}),
    ...(input.subjectId ? { subjectId: input.subjectId } : {}),
    ...(input.expiresAt ? { expiresAt: input.expiresAt } : {})
  };
}

function normalizeOptions(options: DecisionPollOptionInput[]): DecisionPollOption[] {
  if (options.length === 0) {
    throw new Error('DecisionPoll requires at least one option.');
  }
  const seen = new Set<string>();
  return options.map((option, index) => {
    const rawId = typeof option === 'string' ? `option-${index + 1}` : option.id;
    const rawLabel = typeof option === 'string' ? option : option.label;
    const id = rawId.trim();
    const label = rawLabel.trim();
    if (!id || !label) {
      throw new Error('DecisionPoll options require non-empty ids and labels.');
    }
    if (seen.has(id)) {
      throw new Error(`Duplicate DecisionPoll option id: ${id}`);
    }
    seen.add(id);
    return { id, label, number: index + 1 };
  });
}

function normalizeSelectionConstraints(input: {
  selectionRule: PollSelectionRule;
  optionCount: number;
  minSelections?: number | undefined;
  maxSelections?: number | undefined;
}): { minSelections: number; maxSelections: number } {
  if (input.selectionRule === PollSelectionRule.SINGLE) {
    if (input.minSelections !== undefined && input.minSelections !== 1) {
      throw new Error('Single-choice DecisionPoll prompts require minSelections=1.');
    }
    if (input.maxSelections !== undefined && input.maxSelections !== 1) {
      throw new Error('Single-choice DecisionPoll prompts require maxSelections=1.');
    }
    return { minSelections: 1, maxSelections: 1 };
  }

  const minSelections = input.minSelections ?? 1;
  const maxSelections = input.maxSelections ?? input.optionCount;
  if (!Number.isSafeInteger(minSelections) || minSelections < 1) {
    throw new Error('DecisionPoll minSelections must be a positive integer.');
  }
  if (!Number.isSafeInteger(maxSelections) || maxSelections < minSelections || maxSelections > input.optionCount) {
    throw new Error('DecisionPoll maxSelections must be between minSelections and the number of options.');
  }
  return { minSelections, maxSelections };
}

function normalizeMaxOptionsPerPoll(value: number | undefined, optionCount: number): number {
  const requested = value ?? DEFAULT_MAX_OPTIONS_PER_POLL;
  if (!Number.isSafeInteger(requested) || requested < 1) {
    throw new Error('DecisionPoll maxOptionsPerPoll must be a positive integer.');
  }
  return Math.min(requested, DEFAULT_MAX_OPTIONS_PER_POLL, optionCount);
}

function resolveSelectedOptions(decisionPoll: DecisionPoll, vote: PollVoteUpdate): DecisionPollOption[] {
  const options = readOptions(decisionPoll);
  return resolveSelectedOptionsFromRaw(options, {
    ids: vote.selectedOptionIds,
    names: vote.selectedOptionNames,
    numbers: vote.selectedOptionNumbers
  });
}

function isSelectionValid(decisionPoll: DecisionPoll, selectionCount: number): boolean {
  if (decisionPoll.selectionRule === PollSelectionRule.SINGLE) {
    return selectionCount === 1;
  }
  return selectionCount >= decisionPoll.minSelections && selectionCount <= (decisionPoll.maxSelections ?? selectionCount);
}

function isEligibleVoter(decisionPoll: DecisionPoll, voterWid: string): boolean {
  const eligible = decisionPoll.eligibleVoterWidsJson;
  if (!Array.isArray(eligible) || eligible.length === 0) {
    return true;
  }
  return eligible.includes(voterWid);
}

function readOptions(decisionPoll: Pick<DecisionPoll, 'optionsJson'>): DecisionPollOption[] {
  const raw = decisionPoll.optionsJson;
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.flatMap((option, index) => {
    if (!option || typeof option !== 'object') {
      return [];
    }
    const row = option as { id?: unknown; label?: unknown; number?: unknown };
    if (typeof row.id !== 'string' || typeof row.label !== 'string') {
      return [];
    }
    const number = typeof row.number === 'number' ? row.number : index + 1;
    return [{ id: row.id, label: row.label, number }];
  });
}

function resolveSelectedOptionsFromRaw(
  options: DecisionPollOption[],
  selection: {
    ids: string[];
    names: string[];
    numbers: number[];
  }
): DecisionPollOption[] {
  const selected = new Map<string, DecisionPollOption>();
  for (const optionNumber of selection.numbers) {
    const option = options[optionNumber - 1];
    if (option) {
      selected.set(option.id, option);
    }
  }
  for (const optionName of selection.names) {
    const normalized = stripPollOptionNumber(optionName).toLowerCase();
    const option = options.find((row) => row.label.toLowerCase() === normalized || renderPollOption(row).toLowerCase() === optionName.trim().toLowerCase());
    if (option) {
      selected.set(option.id, option);
    }
  }
  for (const optionId of selection.ids) {
    const option = options.find((row) => row.id === optionId);
    if (option) {
      selected.set(option.id, option);
    }
  }
  return [...selected.values()].sort((left, right) => left.number - right.number);
}

function parseDecisionReply(body: string, options: DecisionPollOption[]): DecisionPollOption[] {
  if (!isDecisionReplyBody(body)) {
    return [];
  }
  const numbers = body
    .match(/\d+/g)
    ?.map((value) => Number(value))
    .filter((value) => Number.isSafeInteger(value) && value > 0) ?? [];
  return resolveSelectedOptionsFromRaw(options, {
    ids: [],
    names: [],
    numbers
  });
}

function isDecisionReplyBody(body: string): boolean {
  const token = String.raw`\d+[).]?`;
  const separator = String.raw`(?:\s*(?:[,;:/|\\+&]|\band\b|\be\b|\by\b)\s*|\s+)`;
  return new RegExp(String.raw`^\s*${token}(?:${separator}${token})*\s*$`, 'i').test(body);
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.flatMap((row) => (typeof row === 'string' ? [row] : [])) : [];
}

function readNumberArray(value: unknown): number[] {
  return Array.isArray(value) ? value.flatMap((row) => (typeof row === 'number' ? [row] : [])) : [];
}

function buildLock(
  decisionPoll: Pick<DecisionPoll, 'id' | 'purpose' | 'subjectType' | 'subjectId' | 'selectionRule'>,
  voterWid: string,
  selectedOptions: DecisionPollOption[]
): DecisionPollLock {
  return {
    decisionPollId: decisionPoll.id,
    purpose: decisionPoll.purpose,
    voterWid,
    selectedOptions,
    selectionRule: decisionPoll.selectionRule,
    ...(decisionPoll.subjectType ? { subjectType: decisionPoll.subjectType } : {}),
    ...(decisionPoll.subjectId ? { subjectId: decisionPoll.subjectId } : {})
  };
}

function renderLockNotice(lock: DecisionPollLock) {
  const labels = lock.selectedOptions.map((option) => option.label).join(', ');
  return [userRef(lock.voterWid), ` chose '${labels}'.`];
}

function renderPollOption(option: DecisionPollOption): string {
  return `${option.number}) ${option.label}`;
}

function renderNumberedEntries(options: DecisionPollOption[]): string {
  return options.map(renderPollOption).join('\n');
}

function stripPollOptionNumber(name: string): string {
  return name.trim().replace(/^\d+[).:-]\s+/, '');
}

function chunkOptions(options: DecisionPollOption[], maxOptionsPerPoll: number): DecisionPollOption[][] {
  const chunks: DecisionPollOption[][] = [];
  for (let index = 0; index < options.length; index += maxOptionsPerPoll) {
    chunks.push(options.slice(index, index + maxOptionsPerPoll));
  }
  return chunks;
}

function firstMessageByChat(messages: DecisionPollMessage[], preferred?: DecisionPollMessage | undefined): DecisionPollMessage[] {
  const byChat = new Map<string, DecisionPollMessage>();
  if (preferred) {
    byChat.set(preferred.chatId, preferred);
  }
  for (const message of messages) {
    if (!byChat.has(message.chatId)) {
      byChat.set(message.chatId, message);
    }
  }
  return [...byChat.values()];
}

export async function scheduleDecisionPollReconciliationJobs(
  queue: BotJobQueue | undefined,
  decisionPollId: string,
  expiresAt?: Date | undefined
): Promise<void> {
  if (!queue) {
    return;
  }
  const now = Date.now();
  for (const [index, delay] of DECISION_POLL_RECONCILE_DELAYS_MS.entries()) {
    if (expiresAt && now + delay >= expiresAt.getTime()) {
      continue;
    }
    await enqueueJob(
      queue,
      'decisionPoll.reconcile',
      { decisionPollId },
      {
        delay,
        jobId: `decisionPoll.reconcile:${decisionPollId}:${index}`
      }
    );
  }
}

function unique(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}
