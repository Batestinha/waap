import type { scopedHumour } from './personalityHumour';
import { isMove, learnedProfile, type PracticeSummary } from './personality';
import type { AssistantReplyStyle } from './replyStyle';
import { conversationExpressions, groupExpression } from './personalityExpressions';

export const personalityHistoryGroupLimit = 120;

const signals = [
  { practice: 'conversation|informal', label: 'Conversational wording', style: { tone: 'conversational' },
    cue: /(?:^|[.!?]\s+)(?:olá(?: a tod[oa]s)?|boas|malta|pessoal|bora|hey|hi folks|hiya)(?![\p{L}\p{M}])/iu },
  { practice: 'conversation|warm', label: 'Warm wording', style: { warmth: 'warm' },
    cue: /\b(?:obrigad[oa]s?|brigad[oa]s?|valeu|abraço|até já|até logo|thanks|thank you|well done|take care)\b/iu },
  { practice: 'conversation|upbeat', label: 'Upbeat encouragement', style: { enthusiasm: 'upbeat' },
    cue: /\b(?:boa|força|parabéns|vamos lá|bora|well done|let.s go|nice work|hurrah)[!！]+/iu },
  { practice: 'conversation|emoji', label: 'Occasional emoji', style: { emoji: 'sparingly' },
    cue: /\p{Extended_Pictographic}/u },
  { practice: 'conversation|lists', label: 'Lists for grouped information', style: { lists: 'often' },
    cue: /^\s*(?:[-•] |\d+[.)] ).+\n\s*(?:[-•] |\d+[.)] )/mu }
] as const satisfies ReadonlyArray<{ practice: string; label: string; style: AssistantReplyStyle; cue: RegExp }>;

const stickerReplies = 'conversation|stickers_as_replies';
const standaloneStickers = 'conversation|standalone_stickers';

export function conversationStickerPractice(quoted: boolean): string {
  return quoted ? stickerReplies : standaloneStickers;
}

const briefReply = 'conversation|brief_replies';
export function isNewVoicePractice(practice: string): boolean {
  return practice.startsWith('expression|') || practice === briefReply;
}
export function conversationPractices(text: string, quoted = false): string[] {
  const prose = text.trim().normalize('NFKC');
  if (/^[!/>]/u.test(prose) || !/\p{L}/u.test(prose)) return [];
  const brief = quoted && prose.length <= 60 && !prose.includes('\n') && prose.split(/\s+/u).length <= 6;
  return [...signals.filter(signal => prose.length >= 3 && signal.cue.test(prose)).map(signal => signal.practice),
    ...conversationExpressions(prose), ...(brief ? [briefReply] : [])];
}

export function conversationPracticeLabel(practice: string): string | undefined {
  const expression = groupExpression(practice);
  if (expression) return `“${expression.wording}” · ${expression.use}`;
  if (practice === briefReply) return 'Brief replies to other messages';
  if (practice === stickerReplies) return 'Stickers used as replies';
  if (practice === standaloneStickers) return 'Stickers used on their own';
  return signals.find(signal => signal.practice === practice)?.label;
}

export function conversationCueOffset(practice: string, text: string): number {
  const rule = signals.find(signal => signal.practice === practice);
  if (rule) return Math.max(0, text.search(rule.cue));
  const expression = groupExpression(practice);
  return expression ? Math.max(0, text.toLowerCase().indexOf(expression.wording)) : 0;
}

export function conversationPracticeEstablished(practice: PracticeSummary): boolean {
  return practice.people >= 3 && practice.days >= 3 && practice.span >= 2 && practice.score >= 8;
}

export function learnedScopeVoice(scopeName: string, summary: PracticeSummary[], humour?: ReturnType<typeof scopedHumour>) {
  const feedback = learnedProfile(summary);
  const recurring = summary.filter(conversationPracticeEstablished);
  const expressions = recurring.flatMap(p => {
    const expression = groupExpression(p.practice);
    return expression ? [{ ...expression, members: p.people, days: p.days }] : [];
  });
  const habits = summary.flatMap(p => {
    const label = p.practice.startsWith('conversation|') && recurring.includes(p) ? conversationPracticeLabel(p.practice)
      : isMove(p.practice) && feedback.moves.includes(p.practice) ? p.practice : undefined;
    return label ? [{ habit: label, members: p.people, days: p.days }] : [];
  });
  return { ...(humour && { humour }), scopeName: scopeName.slice(0, 120), habits, vocabulary: feedback.terms,
    expressions: expressions.filter((item, index) => expressions.slice(0, index).filter(other => other.use === item.use).length < 2) };
}
export type LearnedScopeVoice = ReturnType<typeof learnedScopeVoice>;

export function learnedConversationStyle(summary: PracticeSummary[]): AssistantReplyStyle | undefined {
  const established = new Set(summary.filter(conversationPracticeEstablished).map(item => item.practice));
  const style: AssistantReplyStyle = Object.assign({}, ...signals.filter(signal => established.has(signal.practice)).map(signal => signal.style));
  const quoted = established.has(stickerReplies), standalone = established.has(standaloneStickers);
  if (quoted || standalone) style.stickerUse = quoted && standalone ? 'both' : quoted ? 'replies' : 'standalone';
  if (Object.keys(style).length) return style;
}
