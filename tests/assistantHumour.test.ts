import { describe, expect, it } from 'vitest';
import { humourCard, humourSignals, scopedHumour } from '../src/platform/nlAssistant/personalityHumour';
import { learnedScopeVoice } from '../src/platform/nlAssistant/personalityConversation';
import { assistantSubscriptionRequest } from '../src/platform/nlAssistant/model';
import { parseAssistantConfig } from '../src/platform/nlAssistant/config';
import { buildAssistantContext } from '../src/platform/nlAssistant/context';

const keys = (...args: Parameters<typeof humourSignals>) => humourSignals(...args).map(s => s.practice);
const established = (practice: string) => ({ practice, people: 3, days: 4, score: 8, span: 5 });

describe('scope humour', () => {
  it.each([
    ['dry', 'Apenas um pequeno pormenor.'], ['sarcasm', 'Sim, claro, até parece.'],
    ['absurdity', 'A corda pediu férias.'], ['wordplay', 'O que diz uma parede à outra?'],
    ['teasing', 'Estou só a meter-me contigo!']
  ])('recognizes %s when another member laughs at the remark', (style, joke) => {
    expect(keys('😂', joke, undefined, true)).toEqual(expect.arrayContaining(['humour|style|' + style, 'humour|feedback|reaction']));
  });

  it('distinguishes joking, appreciation, and unrelated laughter or criticism', () => {
    expect(keys('ahahah')).toEqual([]);
    expect(keys('I like dry humour.')).toEqual([]);
    expect(keys('Essa foi seca 😂', 'Estamos a ter um dia incrível.')).toContain('humour|style|dry');
    expect(keys('😂', 'Chego às quatro.', undefined, true)).toEqual([]);
    expect(keys('😂', 'Férias para o plano.', 'Esqueci-me dos sapatos!', true, false)).toEqual([]);
    expect(keys('😂', 'Férias para o plano.', 'Esqueci-me dos sapatos!', true, true)).toContain('humour|timing|mishap');
    expect(keys('😂', 'Chego às quatro.', 'Vamos?', true, true)).toEqual([]);
    expect(keys('😂', 'Hospital outra vez 🙃', 'Como estás?', true, true)).toEqual([]);
    expect(keys('👍', 'Pardon the pun!', undefined, true)).toEqual([]);
    expect(keys('Adoro esse sarcasmo!', 'Que excelente ideia.')).toContain('humour|style|sarcasm');
    expect(keys('Not a good joke.', 'Pardon the pun!')).toEqual(['humour|boundary|serious']);
    expect(keys('Estou só a meter-me contigo!')).toEqual([]);
    expect(keys('😂', 'Just perfect.', 'Forgot my shoes!', true)).toContain('humour|timing|mishap');
    expect(keys('😂', 'Just perfect.', undefined, true)).toEqual([]);
    expect(keys('Good one!', 'A pun intended.')).not.toContain('humour|timing|comeback');
    expect(keys('Good one!', 'Pardon the pun. ' + 'Word '.repeat(20), 'Ready?')).not.toContain('humour|timing|comeback');
    expect(keys('Não expliques a piada.', 'A longer explanation.')).toEqual(['humour|timing|concise']);
    expect(keys('🤣', 'O clássico «pinguim de capacete»!', undefined, true)).toContain('humour|timing|callback');
    expect(keys('😂', 'O resgate foi uma piada seca.', undefined, true)).toEqual([]);
  });

  it('keeps a boundary from one member and matches a shared reference only in the present exchange', async () => {
    const reference = humourSignals('O clássico «pinguim de capacete»!')[0]!;
    const subject = humourSignals('Sem piadas sobre o estacionamento.')[0]!;
    expect(subject.label).toBe('o estacionamento');
    expect(humourCard(reference.practice, reference.label)?.label).toContain('pinguim de capacete');
    const summary = [established(reference.practice), established('humour|style|dry'), { practice: subject.practice, people: 1, days: 1, span: 0, score: 2 }];
    const neutral = learnedScopeVoice('Clube', summary, scopedHumour(summary, 'Olá!'));
    expect(neutral.humour).toMatchObject({ observations: [{ kind: 'style', name: 'Dry humour' }] });
    expect(scopedHumour(summary, 'Como funciona o estacionamento?')).toEqual({ keepSerious: true });
    expect(scopedHumour(summary, 'Olá!', 'Sem piadas, por favor.')).toEqual({ keepSerious: true });
    expect(scopedHumour(summary, 'Fala a sério.')).toEqual({ keepSerious: true });
    expect(scopedHumour(summary, 'Há um acidente.')).toEqual({ keepSerious: true });
    expect(scopedHumour([{ ...established(reference.practice), people: 1 }], 'Pinguim de capacete?')).toBeUndefined();
    const context = await buildAssistantContext({ scopeId: 'x', actorWid: 'a@c.us', assistantConfig: parseAssistantConfig({}),
      permission: { allowed: true, reasons: [] } });
    const request = (question: string) => assistantSubscriptionRequest({ question, tools: [], history: [],
      context: { ...context, learnedPersonality: learnedScopeVoice('Clube', summary, scopedHumour(summary, question)) } });
    expect(request('Conheces o pinguim de capacete?').system).toContain('short quip');
    expect(JSON.stringify(request('Olá!'))).not.toMatch(/pinguim|estacionamento|O clássico|humour\|/u);
    expect(request('E o estacionamento?').system).toContain('Keep this exchange serious');
  });
});
