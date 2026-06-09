import type { CommandRouter } from '../../router/commandRouter';
import type { PollManager } from './pollManager';

function parsePollCreate(rawArgs: string): { question: string; options: string[]; closeMinutes?: number | undefined } | null {
  const closeMatch = rawArgs.match(/--closes=(\d+)/);
  const closeMinutes = closeMatch ? Number(closeMatch[1]) : undefined;
  const cleaned = rawArgs.replace(/--closes=\d+/, '').trim();
  const parts = cleaned
    .split('|')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 3) {
    return null;
  }
  const question = parts[0];
  if (!question) {
    return null;
  }
  return { question, options: parts.slice(1), closeMinutes };
}

export function registerPollCommands(router: CommandRouter, polls: PollManager): void {
  router.register('poll', 'create', {
    plane: 'group_operation',
    interaction: 'group_same_chat',
    requiredAccessPlane: 'group_member',
    featureId: 'polls.core',
    permission: 'poll.create',
    help: {
      family: 'Polls',
      familyOrder: 80,
      order: 10,
      usage: '/poll create Question | Option A | Option B [--closes=60]',
      description: 'Create a poll in the current managed group.'
    }
  }, async ({ message, command, transport, scopeId }) => {
    const parsed = parsePollCreate(command.rawArgs.replace(/^create\s*/, ''));
    if (!parsed) {
      return { handled: true, text: 'Usage: /poll create Question | Option A | Option B [--closes=60]' };
    }
    const pollId = await polls.createPoll(
      {
        actorWid: message.senderWid,
        chatId: message.chatId,
        scopeId,
        question: parsed.question,
        options: parsed.options,
        closesAt: parsed.closeMinutes ? new Date(Date.now() + parsed.closeMinutes * 60_000) : undefined
      },
      transport
    );
    return { handled: true, text: `Poll created: ${pollId}` };
  });

  router.register('poll', 'close', {
    plane: 'group_operation',
    interaction: 'group_same_chat',
    requiredAccessPlane: 'group_admin',
    featureId: 'polls.core',
    permission: 'poll.close',
    dangerous: true,
    help: {
      family: 'Polls',
      familyOrder: 80,
      order: 20,
      usage: '/poll close pollId',
      description: 'Close an active poll.'
    }
  }, async ({ command }) => {
    const pollId = command.args[0];
    if (!pollId) {
      return { handled: true, text: 'Usage: /poll close pollId' };
    }
    await polls.closePoll(pollId);
    return { handled: true, text: `Poll closed: ${pollId}` };
  });

  router.register('poll', 'results', {
    plane: 'group_operation',
    interaction: 'group_same_chat',
    requiredAccessPlane: 'group_member',
    featureId: 'polls.core',
    permission: 'poll.read_results',
    help: {
      family: 'Polls',
      familyOrder: 80,
      order: 30,
      usage: '/poll results pollId',
      description: 'Show recorded poll results.'
    }
  }, async ({ command }) => {
    const pollId = command.args[0];
    if (!pollId) {
      return { handled: true, text: 'Usage: /poll results pollId' };
    }
    const results = await polls.results(pollId);
    return { handled: true, text: Object.keys(results).length > 0 ? JSON.stringify(results, null, 2) : 'No vote results recorded yet. Manual result entry is a TODO fallback.' };
  });

  router.register('poll', 'cancel', {
    plane: 'group_operation',
    interaction: 'group_same_chat',
    requiredAccessPlane: 'group_admin',
    featureId: 'polls.core',
    permission: 'poll.cancel',
    dangerous: true,
    help: {
      family: 'Polls',
      familyOrder: 80,
      order: 40,
      usage: '/poll cancel pollId',
      description: 'Cancel a poll.'
    }
  }, async ({ command }) => {
    const pollId = command.args[0];
    if (!pollId) {
      return { handled: true, text: 'Usage: /poll cancel pollId' };
    }
    await polls.cancelPoll(pollId);
    return { handled: true, text: `Poll cancelled: ${pollId}` };
  });
}
