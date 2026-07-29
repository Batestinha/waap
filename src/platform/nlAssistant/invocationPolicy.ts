import type { AssistantContext } from './context';

export function memberInvocationPolicyLines(context: AssistantContext): string[] {
  const policy = context.assistant.invocationPolicy.group;
  if (policy.newThread === 'disabled') {
    return ['The assistant is not currently set up to respond to group mentions here.'];
  }
  if (policy.continuation === 'mention_and_quote_reply_required') {
    return [
      'To start a new assistant conversation here, mention me.',
      'To continue from one of my assistant replies, reply to that message and mention me in the same message. Plain replies without a mention are ignored.'
    ];
  }
  return ['To start a new assistant conversation here, mention me.'];
}
