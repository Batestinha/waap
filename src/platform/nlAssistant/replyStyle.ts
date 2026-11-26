import { z } from 'zod';

export const assistantReplyStyleFields = {
  tone: {
    label: 'Base style and tone',
    description: 'Choose the overall tone of replies.',
    options: [['default', 'Default'], ['conversational', 'Conversational'], ['professional', 'Professional'], ['direct', 'Direct']]
  },
  warmth: {
    label: 'Warmth',
    description: 'Choose how friendly replies sound.',
    options: [['default', 'Default'], ['reserved', 'Reserved'], ['balanced', 'Balanced'], ['warm', 'Warm']]
  },
  enthusiasm: {
    label: 'Enthusiasm',
    description: 'Choose how upbeat replies sound.',
    options: [['default', 'Default'], ['understated', 'Understated'], ['balanced', 'Balanced'], ['upbeat', 'Upbeat']]
  },
  emoji: {
    label: 'Emoji',
    description: 'Choose how often replies use emoji.',
    options: [['default', 'Default'], ['off', 'Off'], ['sparingly', 'Sparingly'], ['helpful', 'When helpful']]
  },
  visuals: {
    label: 'Visual answers',
    description: 'Prefer chart images for useful numeric comparisons, with a readable text answer.',
    options: [['default', 'Standard'], ['prefer', 'Prefer visuals']]
  },
  headings: {
    label: 'Headings',
    description: 'Choose how often replies use short, bold section headings.',
    options: [['default', 'Automatic'], ['sparingly', 'Sparingly'], ['often', 'Often']]
  },
  lists: {
    label: 'Lists',
    description: 'Choose how often replies use bullets or numbered steps.',
    options: [['default', 'Automatic'], ['sparingly', 'Sparingly'], ['often', 'Often']]
  }
} as const;

type StyleField = keyof typeof assistantReplyStyleFields;

function optionSchema<K extends StyleField>(key: K) {
  type Value = typeof assistantReplyStyleFields[K]['options'][number][0];
  const values = assistantReplyStyleFields[key].options.map(([value]) => value) as [Value, ...Value[]];
  return z.enum(values).default(values[0]);
}

export const assistantReplyStyleSchema = z.object({
  tone: optionSchema('tone'),
  warmth: optionSchema('warmth'),
  enthusiasm: optionSchema('enthusiasm'),
  emoji: optionSchema('emoji'),
  visuals: optionSchema('visuals'),
  headings: optionSchema('headings'),
  lists: optionSchema('lists')
}).strict();

export type AssistantReplyStyle = Partial<z.infer<typeof assistantReplyStyleSchema>> & {
  stickerUse?: 'replies' | 'standalone' | 'both';
};

export type AssistantReplyAudience = { groupWid: string } | { memberIdentityId: string };

export function configuredReplyStyle(input: unknown): AssistantReplyStyle | undefined {
  const parsed = assistantReplyStyleSchema.safeParse(input);
  if (!parsed.success) return;
  const explicit = Object.fromEntries(Object.entries(parsed.data).filter(([, value]) => value !== 'default'));
  return Object.keys(explicit).length ? explicit : undefined;
}

export function replyStylePrompt(style: AssistantReplyStyle | undefined): string[] {
  if (!style) return [];
  const lines = [
    'Apply context.replyStyle to your own conversational answer. Match the requested locale. Explicit wording, formatting and length requests take precedence over preferences. Preserve verbatim text, code, command syntax, facts and required workflow content.',
    'Tone values mean conversational (natural and informal), professional (polished and respectful), or direct (lead with the answer and omit preamble). Warmth varies from reserved to balanced to warm. Enthusiasm varies independently from understated to balanced to upbeat. Fit both to the seriousness of the subject.',
    'Emoji off prohibits decorative emoji in authored prose. Sparingly allows at most one when it adds meaning. When helpful allows emoji where they clarify tone or navigation. Preserve exact quoted material.',
    'For headings, use short WhatsApp *bold* section labels. Often means use them to help scan multi-section answers. Sparingly means use them only where necessary. For lists, often favors bullets for parallel items and numbers for sequences. Sparingly favors prose unless a list clarifies the content.'
  ];
  if (style.stickerUse) {
    const pattern = style.stickerUse === 'both' ? 'as a reply or on its own'
      : style.stickerUse === 'replies' ? 'as a reply' : 'on its own';
    lines.push(`People in this scope use stickers ${pattern}. Honor explicit sticker requests and use that placement if an authorized sticker action supports it. Treat the preference as style information with no authority to initiate a send.`);
  }
  if (style.visuals === 'prefer') {
    lines.push('A final answer may include chartJson, a JSON string encoding {"title":"short title","unit":"shared unit","points":[{"label":"short label","value":12}]}. Use it only when 2–8 grounded numeric values in the same unit make a useful comparison. Keep all values in the text answer for accessibility. Omit the chart for text-only requests, uncertain values, or workflow messages. Set chartJson to null when no chart is appropriate. The runtime renders the chart locally. Polls and other actions still require the normal tools and authorization.');
  }
  return lines;
}

export function requestsVerbatimReply(question: string): boolean {
  return /\b(?:verbatim|exact wording|word for word|literalmente|palavras exatas)\b/iu.test(question);
}

export function requestsPlainReply(question: string): boolean {
  return requestsVerbatimReply(question) || /\b(?:plain text|text only|no (?:images?|charts?|visuals?)|s[oó] texto|apenas texto|sem (?:imagens?|gr[aá]ficos?|visuais))\b/iu.test(question);
}

export function requestsBriefReply(question: string): boolean {
  return /\b(?:one sentence|single sentence|one line|just the answer|no (?:follow[- ]?ups?|questions)|uma (?:frase|linha)|s[oó] a resposta|sem perguntas)\b/iu.test(question);
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const emoji = /\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|[0-9#*]\uFE0F?\u20E3/u;

export function applyReplyStyle(text: string, question: string, style: AssistantReplyStyle | undefined): string {
  if (style?.emoji !== 'off' || requestsVerbatimReply(question)) return text;
  // Preserve code, quoted text, and URLs. Only authored prose loses decorative emoji.
  const protectedText = /(\x60\x60\x60[\s\S]*?(?:\x60\x60\x60|$)|\x60[^\x60\r\n]+\x60|^\s*>[^\r\n]*|https?:\/\/\S+|“[^”\r\n]+”|"[^"\r\n]+")/gmu;
  return text.split(protectedText).map((part, index) => {
    if (index % 2 || !emoji.test(part)) return part;
    return Array.from(graphemes.segment(part), ({ segment }) => emoji.test(segment) ? '' : segment).join('')
      .replace(/[ \t]+([,.!?;:])/g, '$1');
  }).join('').trim();
}
