import { describe, expect, it } from 'vitest';
import { sourceSeededTextInLocale } from '../src/platform/i18n/seededTextLocale';

const text = (en: string, pt?: string, defaultLocale = 'en') => ({ $text: { en, ...(pt === undefined ? {} : { 'pt-PT': pt }) }, defaultLocale });
const messages = (pt: Record<string, string>) => ({ version: 1, namespace: 'demo', defaultLocale: 'en',
  catalogs: { en: { 'demo.a': 'Hello', 'demo.b': 'Bye' }, 'pt-PT': pt } });

describe('seeded text takes the scope language as its source', () => {
  it('moves unstored text that ships the scope language and keeps the bytes', () => {
    const config = { title: text('Event', 'Evento'), hint: text('Only English') };
    expect(sourceSeededTextInLocale(config, undefined, 'pt-PT')).toBe(1);
    expect(config.title).toEqual({ $text: { en: 'Event', 'pt-PT': 'Evento' }, defaultLocale: 'pt-PT' });
    expect(config.hint.defaultLocale).toBe('en');
  });

  it('never moves stored text, and treats a stored plain string as unstored wording', () => {
    const config = { title: text('Event', 'Evento'), legacy: text('Vou', 'Vou') };
    expect(sourceSeededTextInLocale(config, { title: text('Event', 'Evento'), legacy: 'Vou' }, 'pt-PT')).toBe(1);
    expect(config.title.defaultLocale).toBe('en');
    expect(config.legacy.defaultLocale).toBe('pt-PT');
  });

  it('matches rows by id, not position', () => {
    const config = { rows: [{ id: 'new', label: text('New', 'Novo') }, { id: 'old', label: text('Old', 'Antigo') }] };
    sourceSeededTextInLocale(config, { rows: [{ id: 'old', label: text('Old', 'Antigo') }] }, 'pt-PT');
    expect(config.rows.map(row => row.label.defaultLocale)).toEqual(['pt-PT', 'en']);
  });

  it('moves a seeded catalog only when the scope language covers every message', () => {
    const full = { messages: messages({ 'demo.a': 'Olá', 'demo.b': 'Adeus' }) };
    expect(sourceSeededTextInLocale(full, {}, 'pt-PT')).toBe(1);
    expect(full.messages.defaultLocale).toBe('pt-PT');
    const partial = { messages: messages({ 'demo.a': 'Olá' }) };
    expect(sourceSeededTextInLocale(partial, undefined, 'pt-PT')).toBe(0);
    expect(partial.messages.defaultLocale).toBe('en');
    const stored = { messages: messages({ 'demo.a': 'Olá', 'demo.b': 'Adeus' }) };
    expect(sourceSeededTextInLocale(stored, { messages: messages({ 'demo.a': 'Olá', 'demo.b': 'Adeus' }) }, 'pt-PT')).toBe(0);
    expect(stored.messages.defaultLocale).toBe('en');
  });

  it('leaves scopes in the shipped source language alone', () => {
    const config = { title: text('Event', 'Evento') };
    expect(sourceSeededTextInLocale(config, undefined, 'en')).toBe(0);
  });
});
