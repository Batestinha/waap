import { describe, expect, it } from 'vitest';
import { typedCharacter } from './remoteKeys';

const press = (key: string, code: string, modifiers: Partial<{ ctrlKey: boolean; altKey: boolean; metaKey: boolean }> = {}) =>
  typedCharacter({ key, code, ctrlKey: false, altKey: false, metaKey: false, ...modifiers });

describe('typedCharacter', () => {
  it('types plain and shifted characters, in any layout', () => {
    expect(press('a', 'KeyA')).toBe(true);
    expect(press('A', 'KeyA')).toBe(true);
    expect(press('ç', 'Semicolon')).toBe(true);
    expect(press(' ', 'Space')).toBe(true);
  });

  it('types what AltGr or Option makes, but not a shortcut that keeps the key\'s letter', () => {
    expect(press('@', 'KeyQ', { ctrlKey: true, altKey: true })).toBe(true);
    expect(press('€', 'Digit2', { altKey: true })).toBe(true);
    expect(press('[', 'Digit8', { altKey: true })).toBe(true);
    expect(press('n', 'KeyN', { ctrlKey: true, altKey: true })).toBe(false);
    expect(press('U', 'KeyU', { ctrlKey: true, altKey: true })).toBe(false);
  });

  it('leaves shortcuts and named keys to be sent as keys', () => {
    expect(press('a', 'KeyA', { ctrlKey: true })).toBe(false);
    expect(press('a', 'KeyA', { metaKey: true })).toBe(false);
    expect(press('Enter', 'Enter')).toBe(false);
    expect(press('Dead', 'BracketLeft')).toBe(false);
    expect(press('Shift', 'ShiftLeft')).toBe(false);
  });
});
