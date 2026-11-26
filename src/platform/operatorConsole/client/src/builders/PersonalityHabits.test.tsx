import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ConsolePersonalityState } from '../../../types';
import { PersonalityHabits } from './PersonalityHabits';

const state: ConsolePersonalityState = {
  scope: { id: 's', name: 'Scope' }, bot: { identityId: 'b', label: 'Test bot' },
  mode: 'ACTIVE', expected: { id: 'p', generation: 1 }, groups: [], historyGroupIds: [], imports: [],
  conversationLearning: { scanned: 100 }, practices: [
    { key: 'humour|boundary|loss', kind: 'humour', label: 'Keep it serious around grief and loss', detail: 'A member asked for seriousness.', people: 1, days: 1, score: 2, established: true },
    { key: 'conversation|warm', kind: 'style', label: 'Warm wording', people: 4, days: 3, score: 10, established: true },
    { key: 'conversation|stickers_as_replies', kind: 'sticker', label: 'Stickers used as replies', people: 1, days: 1, score: 2, established: false }
  ]
};

describe('personality habit view', () => {
  beforeAll(() => vi.stubGlobal('React', React));
  afterAll(() => vi.unstubAllGlobals());

  it('shows both stages on entry and includes the details behind each habit', () => {
    const html = renderToStaticMarkup(<PersonalityHabits endpoint="/personality" state={state} replyStyle={{ warmth: 'balanced' }} />);
    expect(html).toMatch(/aria-label="Established".*?<summary>.*?Warm wording.*?<\/summary>/s);
    expect(html).toMatch(/aria-label="Developing".*?<summary>.*?Stickers used as replies.*?<\/summary>/s);
    expect(html).toMatch(/<details[^>]*><summary>.*?Keep it serious around grief and loss/s);
    expect(html).toContain('An explicit request from one member is enough');
    expect(html).toContain('1 member · 1 day');
    expect(html).toContain('4 members · 3 days');
    expect(html).toContain('Your warmth setting is Balanced.');
    expect(html).toContain('Members reply directly to a group message with a sticker.');
  });

  it('keeps learned habits visible while paused and explains an empty active scope', () => {
    const paused = renderToStaticMarkup(<PersonalityHabits endpoint="/personality" state={{ ...state, mode: 'PAUSED' }} replyStyle={{ warmth: 'default' }} />);
    expect(paused).toContain('Learning is paused');
    expect(paused).toContain('Warm wording');
    expect(paused).not.toContain('takes priority');
    const empty = renderToStaticMarkup(<PersonalityHabits endpoint="/personality" state={{ ...state, practices: [] }} replyStyle={{}} />);
    expect(empty).toContain('No habits recorded yet');
    expect(empty).toContain('Patterns appear here automatically');
    expect(empty).not.toContain('<summary>');
  });
});
