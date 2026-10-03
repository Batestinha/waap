import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { parsePollAssistantConfig, pollAssistantConfigSchema } from '../../../../.cache/official-plugin-tests/poll-assistant/src/config';
import { paginatePollText, pollTemplateDefinitions, pollTemplateSamples, renderPollTemplate, type PollTemplateKind } from '../../../../.cache/official-plugin-tests/poll-assistant/src/templates';

const portuguese = JSON.parse(readFileSync('.cache/official-plugin-tests/poll-assistant/locales/pt-PT/official.poll-assistant.json', 'utf8')) as Record<string, string>;
const t = (key: string, params?: Record<string, unknown>) => (portuguese[key] ?? key)
  .replace(/\{(\w+)\}/g, (token, name: string) => String(params?.[name] ?? token));

describe('editable poll templates', () => {
  it('renders the compact Portuguese publication and result defaults with distinct denominators', () => {
    expect(renderPollTemplate({ kind: 'publication', t, values: {
      deliveryNotice: '@all — sondagem publicada neste grupo.', question: 'Manhã ou tarde?', options: '1. Manhã\n2. Tarde',
      purpose: 'Decisão', rule: 'Maioria simples', closing: '12:22:57'
    } })).toBe('@all — sondagem publicada neste grupo.\n\nPergunta: Manhã ou tarde?\nOpções:\n1. Manhã\n2. Tarde\n\nFinalidade: Decisão\nRegra: Maioria simples\nEncerramento: 12:22:57');
    const row = renderPollTemplate({ kind: 'resultOption', t, values: { option: 'Tarde', count: 2, respondentPercent: 100, eligiblePercent: 50, voters: 'Ana, Rui' } });
    expect(row).toBe('Tarde: 2 resposta(s) (100% dos participantes) (Ana, Rui)');
    expect(renderPollTemplate({ kind: 'result', t, values: {
      question: 'Manhã ou tarde?', outcome: 'Selecionado: Tarde', responseCount: 2, eligibleCount: 4, turnoutPercent: 50, optionResults: row
    } })).toBe('Sondagem encerrada: «Manhã ou tarde?»\n\n*Selecionado: Tarde*\n\nRespostas: 2 de 4 eleitores elegíveis (50%)\n\nTarde: 2 resposta(s) (100% dos participantes) (Ana, Rui)');
    expect(renderPollTemplate({ kind: 'resultOption', t, overrides: { resultOption: '{option}: {eligiblePercent}% dos elegíveis' }, values: { option: 'Tarde', eligiblePercent: 50 } })).toBe('Tarde: 50% dos elegíveis');
  });

  it('validates syntax and variables on save while allowing safe runtime fallback for an older stored customization', () => {
    expect(() => pollAssistantConfigSchema.parse({ messages: { result: '{unknown}' } })).toThrow(/unknown (?:template variable|condition field)/i);
    expect(() => pollAssistantConfigSchema.parse({ messages: { publication: '{{#if question}}' } })).toThrow();
    const stored = { messages: { result: '{unknown}' } };
    const config = parsePollAssistantConfig(stored);
    const diagnostic = vi.fn();
    const rendered = renderPollTemplate({ kind: 'result', t, overrides: config.messages, values: pollTemplateSamples, diagnostic });
    expect(rendered).toContain('Sondagem encerrada:');
    expect(diagnostic).toHaveBeenCalledWith(expect.objectContaining({ kind: 'result', reason: expect.stringContaining('unknown') }));
    expect(stored.messages.result).toBe('{unknown}');
  });

  it('restores defaults for blank overrides, diagnoses empty output, and conditionally retains the post-vote action', () => {
    const baseline = renderPollTemplate({ kind: 'publication', t, values: pollTemplateSamples });
    expect(baseline).toContain(pollTemplateSamples.postVoteAction);
    expect(renderPollTemplate({ kind: 'publication', t, values: pollTemplateSamples, overrides: { publication: '  ' } })).toBe(baseline);
    const diagnostic = vi.fn();
    const values = { ...pollTemplateSamples, postVoteAction: undefined };
    const output = renderPollTemplate({ kind: 'publication', t, values, diagnostic, overrides: { publication: '{{#if postVoteAction}}{postVoteAction}{{/if}}' } });
    expect(output).toContain('Pergunta:');
    expect(output).not.toContain(pollTemplateSamples.postVoteAction);
    expect(diagnostic).toHaveBeenCalledWith({ kind: 'publication', reason: 'Template rendered empty' });
  });

  it('never treats values as template instructions or makes unavailable identity values visible', () => {
    expect(renderPollTemplate({ kind: 'resultOption', t, values: { option: '{voters}', count: 0, respondentPercent: 0, voterIdentityId: 'hidden-identity' } }))
      .toBe('{voters}: 0 resposta(s) (0% dos participantes)');
    expect(() => pollAssistantConfigSchema.parse({ messages: { result: '{voterIdentityId}' } })).toThrow(/unknown/i);
  });

  it('keeps every localized outcome valid and every code point across long pages', () => {
    const diagnostic = vi.fn();
    for (const kind of Object.keys(pollTemplateDefinitions) as PollTemplateKind[]) {
      expect(renderPollTemplate({ kind, t, values: pollTemplateSamples, diagnostic }).length).toBeGreaterThan(0);
    }
    expect(diagnostic).not.toHaveBeenCalled();
    const text = 'Título\n' + Array.from({ length: 900 }, (_, index) => `Pessoa ${index} 🌊`).join(', ');
    const pages = paginatePollText(text);
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.every((page) => [...page].length <= 3500)).toBe(true);
    expect(pages.join('')).toBe(text);
  });
});
