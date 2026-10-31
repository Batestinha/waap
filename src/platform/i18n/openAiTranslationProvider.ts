import type {
  TranslationProvider,
  TranslationProviderInput,
  TranslationProviderResult
} from './languagePackTranslation';

export const DEFAULT_OPENAI_TRANSLATION_MODEL = 'gpt-5.5';

interface OpenAiTranslationProviderOptions {
  apiKey: string;
  model?: string | undefined;
  endpoint?: string | undefined;
  fetchFn?: typeof fetch | undefined;
}

export class OpenAiTranslationProvider implements TranslationProvider {
  readonly name = 'openai';
  readonly model: string;
  private readonly endpoint: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: OpenAiTranslationProviderOptions) {
    this.model = options.model ?? DEFAULT_OPENAI_TRANSLATION_MODEL;
    this.endpoint = options.endpoint ?? 'https://api.openai.com/v1/responses';
    this.fetchFn = options.fetchFn ?? fetch;
    if (!options.apiKey.trim()) {
      throw new Error('OpenAI translation provider requires an API key.');
    }
    this.apiKey = options.apiKey;
  }

  private readonly apiKey: string;

  async translateBatch(input: TranslationProviderInput): Promise<TranslationProviderResult[]> {
    if (input.entries.length === 0) {
      return [];
    }

    const response = await this.fetchFn(this.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: this.model,
        input: [
          {
            role: 'developer',
            content: [
              'Translate WhatsApp bot language-pack strings.',
              'Preserve every placeholder token exactly, for example {scopeId}.',
              'Preserve every slash command token exactly, for example /language install.',
              'Preserve the number of newline characters in each source string.',
              'Keep IDs, enum values, role names, WIDs, and code-like tokens unchanged.',
              ...(/^pt(?:[-_]|$)/i.test(input.targetLocale) ? [
                'In Portuguese, address an individual recipient using informal tu, with second-person singular verb forms, te/ti/contigo and teu/tua/teus/tuas.',
                'Prefer natural implied tu where appropriate: Escolhe, Responde, Podes, Tens. Do not address the recipient as você or o senhor/a senhora, or use seu/sua for the recipient.',
                'Keep third-person references to other people or things and plural meanings accurate. Follow the requested regional variety; pt-PT uses European Portuguese vocabulary and grammar.'
              ] : []),
              'Return a warning for any entry that cannot be safely translated.'
            ].join(' ')
          },
          {
            role: 'user',
            content: JSON.stringify({
              sourceLocale: input.sourceLocale,
              targetLocale: input.targetLocale,
              entries: input.entries.map((entry) => ({
                namespace: entry.namespace,
                key: entry.key,
                source: entry.source,
                placeholders: entry.placeholders,
                slashCommands: entry.slashCommands
              }))
            })
          }
        ],
        text: {
          format: {
            type: 'json_schema',
            name: 'language_pack_translations',
            strict: true,
            schema: translationResponseSchema
          }
        }
      })
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`OpenAI translation request failed with ${response.status}: ${body}`);
    }

    const body = await response.json() as unknown;
    return parseTranslationResponseText(extractOutputText(body));
  }
}

const translationResponseSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['translations'],
  properties: {
    translations: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['namespace', 'key', 'translated', 'warnings'],
        properties: {
          namespace: { type: 'string' },
          key: { type: 'string' },
          translated: { type: 'string' },
          warnings: {
            type: 'array',
            items: { type: 'string' }
          }
        }
      }
    }
  }
};

function extractOutputText(body: unknown): string {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const record = body as Record<string, unknown>;
    if (typeof record.output_text === 'string') {
      return record.output_text;
    }
    if (Array.isArray(record.output)) {
      for (const outputItem of record.output) {
        const text = extractTextFromOutputItem(outputItem);
        if (text) {
          return text;
        }
      }
    }
  }
  throw new Error('OpenAI translation response did not include text output.');
}

function extractTextFromOutputItem(outputItem: unknown): string | undefined {
  if (!outputItem || typeof outputItem !== 'object' || Array.isArray(outputItem)) {
    return undefined;
  }
  const item = outputItem as Record<string, unknown>;
  if (!Array.isArray(item.content)) {
    return undefined;
  }
  for (const contentItem of item.content) {
    if (!contentItem || typeof contentItem !== 'object' || Array.isArray(contentItem)) {
      continue;
    }
    const content = contentItem as Record<string, unknown>;
    if ((content.type === 'output_text' || content.type === 'text') && typeof content.text === 'string') {
      return content.text;
    }
  }
  return undefined;
}

function parseTranslationResponseText(text: string): TranslationProviderResult[] {
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('OpenAI translation response was not an object.');
  }
  const translations = (parsed as Record<string, unknown>).translations;
  if (!Array.isArray(translations)) {
    throw new Error('OpenAI translation response did not include translations.');
  }

  return translations.map((rawTranslation) => {
    if (!rawTranslation || typeof rawTranslation !== 'object' || Array.isArray(rawTranslation)) {
      throw new Error('OpenAI translation response included an invalid translation entry.');
    }
    const translation = rawTranslation as Record<string, unknown>;
    if (
      typeof translation.namespace !== 'string' ||
      typeof translation.key !== 'string' ||
      typeof translation.translated !== 'string'
    ) {
      throw new Error('OpenAI translation response included an incomplete translation entry.');
    }
    return {
      namespace: translation.namespace,
      key: translation.key,
      translated: translation.translated,
      warnings: Array.isArray(translation.warnings)
        ? translation.warnings.filter((warning): warning is string => typeof warning === 'string')
        : []
    };
  });
}
