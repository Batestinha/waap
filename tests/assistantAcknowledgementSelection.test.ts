import { describe, expect, it, vi } from 'vitest';
import { parseAssistantConfig } from '../src/platform/nlAssistant/config';
import { selectAcknowledgementText } from '../.cache/official-plugin-tests/legacy-assistant/acknowledgementSelection';
import { nlAssistantControls } from '../.cache/official-plugin-tests/legacy-assistant/controls';

describe('assistant acknowledgement variants', () => {
  it('keeps the single configured text and exposes editable additional templates', () => {
    const config = parseAssistantConfig({ acknowledgement: { text: 'Configured first text' } });
    expect(config.acknowledgement.texts).toEqual([]);
    expect(selectAcknowledgementText(config, 'single-scope', 'request-1')).toBe('Configured first text');
    expect(nlAssistantControls.find((control) => control.storage.kind === 'plugin-profile-config'
      && control.storage.path === 'acknowledgement.texts')).toMatchObject({
      schema: { type: 'array', max: 19, items: { type: 'string', max: 500 } },
      ui: { multiline: true, templateDialect: 'conditional-values-v2' }
    });
  });

  it('visits each text before repeating, avoids a cycle-boundary repeat, and keeps retries stable', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const config = parseAssistantConfig({ acknowledgement: { text: 'A', texts: ['B', 'C'] } });
      const firstCycle = [1, 2, 3].map((number) => selectAcknowledgementText(config, 'shuffle-scope', `request-${number}`));
      const secondCycle = [4, 5, 6].map((number) => selectAcknowledgementText(config, 'shuffle-scope', `request-${number}`));
      expect(new Set(firstCycle)).toEqual(new Set(['A', 'B', 'C']));
      expect(new Set(secondCycle)).toEqual(new Set(['A', 'B', 'C']));
      expect(secondCycle[0]).not.toBe(firstCycle[2]);
      expect(selectAcknowledgementText(config, 'shuffle-scope', 'request-1')).toBe(firstCycle[0]);
    } finally {
      random.mockRestore();
    }
  });

  it('rejects blank and malformed additional messages', () => {
    expect(() => parseAssistantConfig({ acknowledgement: { texts: ['  '] } })).toThrow();
    expect(() => parseAssistantConfig({ acknowledgement: { texts: ['{{#if unknown}}Hello{{/if}}'] } })).toThrow();
    expect(() => parseAssistantConfig({ acknowledgement: { texts: ['A', 'A'] } })).toThrow();
  });
});
