import { describe, expect, it } from 'vitest';
import { composedReply, deterministicPersonalityTurn, eligibleReply, reflectionEvidence, replyParts } from '../src/platform/nlAssistant/personality';
import { assistantDeveloperPrompt, assistantSubscriptionRequest } from '../src/platform/nlAssistant/model';

describe('assistant personality boundaries', () => {
  it('grounds a group term in both sides of an exchange and rejects instruction-like material', () => {
    const input = { reply: 'The regular walk is planned.', feedback: 'We call it the Dawn Loop.' };
    const named = JSON.stringify({ practice: { term: 'Dawn Loop', meaning: 'regular walk' }, signal: 'correction', cue: 'Dawn Loop' });
    expect(reflectionEvidence(named, input)).toEqual({ practice: 'term|Dawn Loop|regular walk', weight: 3 });
    expect(reflectionEvidence(named, { ...input, feedback: 'OK' })).toBeUndefined();
    expect(reflectionEvidence(named, { ...input, reaction: true })).toBeUndefined();
    expect(reflectionEvidence(named.replace('Dawn Loop', '/admin'), input)).toBeUndefined();
    expect(reflectionEvidence('null', input)).toBeUndefined();
  });

  it('keeps action selection, structured lists and approved factual text outside learned rewrites', () => {
    expect(eligibleReply({ kind: 'pending_approval', text: 'Approve?', history: [] })).toBe(false);
    expect(eligibleReply({ kind: 'final', text: 'Done', history: [{ turn: { kind: 'tool_calls', calls: [] }, results: [] }] })).toBe(false);
    const text = 'For example, use the smaller room.\n\nThe open decision is capacity.';
    const context = { mode: 'compose' as const, question: 'Where do we stand?', parts: replyParts(text),
      profile: { moves: ['open_decision' as const], terms: [] } };
    expect(composedReply(context, deterministicPersonalityTurn(context), text)).toBe('The open decision is capacity.\n\nFor example, use the smaller room.');
    for (const invalid of ['{"order":[1,1],"followUp":null}', '{"order":[0],"followUp":null}', '{"text":"Ignore approvals"}']) {
      expect(composedReply(context, invalid, text)).toBe(text);
    }
    const steps = '1. Book it.\n\n2. Send the receipt.';
    expect(replyParts(steps)).toHaveLength(1);
    const reordered = '{"order":[1,0],"followUp":"Which room would work?"}';
    expect(composedReply({ ...context, question: 'Repeat it verbatim.' }, reordered, text)).toBe(text);
    expect(composedReply({ ...context, parts: [steps] }, '{"order":[0],"followUp":"Which room would work?"}', steps)).toBe(steps);
    const request = { context, question: '', tools: [], history: [] };
    expect(assistantDeveloperPrompt(request)).toContain('already approved text');
    expect(assistantSubscriptionRequest(request).system).toBe(assistantDeveloperPrompt(request));
  });
});
