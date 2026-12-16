import { describe, expect, it } from 'vitest';
import { conversationPerspective } from '../src/platform/operatorConsole/operationsService';

describe('console conversation archive access', () => {
  it('restricts a private transcript to the selected account even without a query flag', () => {
    for (const chatId of ['peer@c.us', 'peer@lid', 'peer@s.whatsapp.net']) {
      expect(conversationPerspective({ chatId })).toBe('account');
    }
  });
  it('uses the crew view for groups unless a single account was requested', () => {
    expect(conversationPerspective({ chatId: 'room@g.us' })).toBeUndefined();
    expect(conversationPerspective({ chatId: 'room@g.us', perspective: 'account' })).toBe('account');
  });
});
