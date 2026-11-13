import { describe, expect, it } from 'vitest';
import { applyComposerFormat, composerShortcut } from './composerFormatting';

const apply = (value: string, start: number, end: number, format: Parameters<typeof applyComposerFormat>[3]) => applyComposerFormat(value, start, end, format);

describe('composer WhatsApp formatting', () => {
  it('wraps the selection, keeping spaces outside the markers', () => {
    expect(apply('meet at noon', 8, 12, 'bold')).toEqual({ value: 'meet at *noon*', selectionStart: 9, selectionEnd: 13 });
    expect(apply('meet at noon ', 7, 13, 'italic')).toEqual({ value: 'meet at _noon_ ', selectionStart: 9, selectionEnd: 13 });
    expect(apply('x', 0, 1, 'monospace').value).toBe('```x```');
    expect(apply('npm test', 0, 8, 'code').value).toBe('`npm test`');
  });

  it('toggles formatting off when the selection is already wrapped', () => {
    expect(apply('meet at *noon*', 9, 13, 'bold')).toEqual({ value: 'meet at noon', selectionStart: 8, selectionEnd: 12 });
    expect(apply('meet at ~noon~', 8, 14, 'strike')).toEqual({ value: 'meet at noon', selectionStart: 8, selectionEnd: 12 });
  });

  it('inserts an empty pair at the caret', () => {
    expect(apply('hi ', 3, 3, 'bold')).toEqual({ value: 'hi **', selectionStart: 4, selectionEnd: 4 });
  });

  it('wraps each line separately because WhatsApp markers never cross a line', () => {
    expect(apply('one\n\ntwo', 0, 8, 'bold').value).toBe('*one*\n\n*two*');
    expect(apply('a\nb', 0, 3, 'monospace').value).toBe('```a\nb```');
  });

  it('prefixes and unprefixes whole lines for quotes and lists', () => {
    expect(apply('intro\nfirst\nsecond', 7, 15, 'numbered').value).toBe('intro\n1. first\n2. second');
    expect(apply('intro\n1. first\n2. second', 6, 24, 'numbered').value).toBe('intro\nfirst\nsecond');
    expect(apply('a\nb', 0, 3, 'bullet').value).toBe('- a\n- b');
    expect(apply('note', 2, 2, 'quote')).toEqual({ value: '> note', selectionStart: 6, selectionEnd: 6 });
    expect(apply('', 0, 0, 'bullet')).toEqual({ value: '- ', selectionStart: 2, selectionEnd: 2 });
  });

  it('maps the WhatsApp Web shortcuts', () => {
    const key = (key: string, extra: Partial<{ ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) =>
      composerShortcut({ key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...extra });
    expect(key('b', { ctrlKey: true })).toBe('bold');
    expect(key('i', { metaKey: true })).toBe('italic');
    expect(key('X', { ctrlKey: true, shiftKey: true })).toBe('strike');
    expect(key('M', { ctrlKey: true, shiftKey: true })).toBe('monospace');
    expect(key('b')).toBeUndefined();
    expect(key('b', { ctrlKey: true, altKey: true })).toBeUndefined();
  });
});
