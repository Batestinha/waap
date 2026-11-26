import type { PracticeSummary } from './personality';
import type { AssistantReplyStyle } from './replyStyle';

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

export function conversationPractices(text: string): string[] {
  const prose = text.trim().normalize('NFKC');
  if (prose.length < 3 || /^[!/>]/u.test(prose) || !/\p{L}/u.test(prose)) return [];
  return signals.filter(signal => signal.cue.test(prose)).map(signal => signal.practice);
}

export function conversationPracticeLabel(practice: string): string | undefined {
  if (practice === stickerReplies) return 'Stickers used as replies';
  if (practice === standaloneStickers) return 'Stickers used on their own';
  return signals.find(signal => signal.practice === practice)?.label;
}

export function conversationPracticeEstablished(practice: PracticeSummary): boolean {
  return practice.people >= 3 && practice.days >= 3 && practice.span >= 2 && practice.score >= 8;
}

export function learnedConversationStyle(summary: PracticeSummary[]): AssistantReplyStyle | undefined {
  const established = new Set(summary.filter(conversationPracticeEstablished).map(item => item.practice));
  const style: AssistantReplyStyle = Object.assign({}, ...signals.filter(signal => established.has(signal.practice)).map(signal => signal.style));
  const quoted = established.has(stickerReplies), standalone = established.has(standaloneStickers);
  if (quoted || standalone) style.stickerUse = quoted && standalone ? 'both' : quoted ? 'replies' : 'standalone';
  if (Object.keys(style).length) return style;
}
