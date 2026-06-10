import { PollSelectionRule, PollStatus, Prisma, type PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';
import type { PollVoteUpdate, TransportAdapter } from '../../wa/transportTypes';
import { IdentityRepository } from '../ownerManager/identityRepository';
import type { AuditLogger } from '../../audit/auditLog';
import { PrismaAuditLogger } from '../../audit/auditLog';

export interface CreatePollInput {
  actorWid: string;
  chatId: string;
  scopeId?: string | undefined;
  question: string;
  options: string[];
  closesAt?: Date | undefined;
  selectionRule?: PollSelectionRule | undefined;
}

export class PollManager {
  private readonly identities: IdentityRepository;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly audit: AuditLogger = new PrismaAuditLogger(db)
  ) {
    this.identities = new IdentityRepository(db);
  }

  async createPoll(input: CreatePollInput, transport: TransportAdapter): Promise<string> {
    const actor = await this.identities.ensureIdentity(input.actorWid);
    const data: Prisma.PollRecordUncheckedCreateInput = {
      chatId: input.chatId,
      createdByIdentityId: actor.id,
      question: input.question,
      optionsJson: input.options as unknown as Prisma.InputJsonValue,
      selectionRule: input.selectionRule ?? PollSelectionRule.SINGLE,
      ...(input.scopeId ? { scopeId: input.scopeId } : {}),
      ...(input.closesAt ? { closesAt: input.closesAt } : {})
    };
    const poll = await this.db.pollRecord.create({
      data
    });

    const sent = await transport.sendPoll(input.chatId, input.question, input.options, {
      allowMultipleAnswers: input.selectionRule === PollSelectionRule.MULTIPLE
    });
    if (sent.messageId) {
      await this.db.pollRecord.update({
        where: { id: poll.id },
        data: { waMsgId: sent.messageId }
      });
    }

    await this.audit.record({
      actorIdentityId: actor.id,
      scopeId: input.scopeId,
      action: 'poll.created',
      targetJson: { pollId: poll.id, waMsgId: sent.messageId }
    });

    return poll.id;
  }

  async recordVote(vote: PollVoteUpdate): Promise<void> {
    await this.db.waPollVote.upsert({
      where: {
        pollWaMsgId_voterWid: {
          pollWaMsgId: vote.pollWaMsgId,
          voterWid: vote.voterWid
        }
      },
      create: {
        pollWaMsgId: vote.pollWaMsgId,
        voterWid: vote.voterWid,
        selectedOptionIdsJson: vote.selectedOptionIds
      },
      update: {
        selectedOptionIdsJson: vote.selectedOptionIds
      }
    });
  }

  async closePoll(pollId: string): Promise<void> {
    await this.db.pollRecord.update({
      where: { id: pollId },
      data: {
        status: PollStatus.CLOSED,
        resultJson: await this.computeResults(pollId)
      }
    });
  }

  async finalizePoll(pollId: string): Promise<{ pollId: string; chatId: string; results: Record<string, number> }> {
    const poll = await this.db.pollRecord.findUniqueOrThrow({ where: { id: pollId } });
    const results = await this.computeResults(pollId);
    await this.db.pollRecord.update({
      where: { id: pollId },
      data: {
        status: PollStatus.FINALIZED,
        resultJson: results
      }
    });
    await this.audit.record({
      actorIdentityId: poll.createdByIdentityId,
      scopeId: poll.scopeId ?? undefined,
      action: 'poll.finalized',
      targetJson: { pollId }
    });
    return { pollId, chatId: poll.chatId, results };
  }

  async cancelPoll(pollId: string): Promise<void> {
    await this.db.pollRecord.update({
      where: { id: pollId },
      data: { status: PollStatus.CANCELLED }
    });
  }

  async results(pollId: string): Promise<Record<string, number>> {
    return this.computeResults(pollId);
  }

  private async computeResults(pollId: string): Promise<Record<string, number>> {
    const poll = await this.db.pollRecord.findUniqueOrThrow({ where: { id: pollId } });
    if (!poll.waMsgId) {
      return {};
    }
    const votes = await this.db.waPollVote.findMany({
      where: { pollWaMsgId: poll.waMsgId }
    });
    const counts: Record<string, number> = {};
    for (const vote of votes) {
      const selections = Array.isArray(vote.selectedOptionIdsJson) ? vote.selectedOptionIdsJson : [];
      for (const selection of selections) {
        const key = String(selection);
        counts[key] = (counts[key] ?? 0) + 1;
      }
    }
    return counts;
  }
}
