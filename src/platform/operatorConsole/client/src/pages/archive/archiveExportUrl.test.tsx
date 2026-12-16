import { describe, expect, it } from 'vitest';
import {
  archiveExportUrl,
  archiveRichHtmlUrl,
  MAX_ARCHIVE_EXPORT_MESSAGES,
  normalizeArchiveExportApiPath
} from './archiveExportUrl';

describe('operator-console rich archive HTML URL', () => {
  it('builds an encoded, bounded same-origin inline HTML URL', () => {
    const url = archiveRichHtmlUrl({
      exportApiPath: '/api/v1/chat/archive-export',
      runtimeBindingId: 'binding / ?&',
      chatId: 'Topo & Maré / Principal@g.us',
      since: ' 2026-08-01T00:00:00.000Z ',
      until: '2026-08-12T23:59:59.999Z'
    });
    const parsed = new URL(url, 'https://console.example.test');

    expect(parsed.origin).toBe('https://console.example.test');
    expect(parsed.pathname).toBe('/api/v1/chat/archive-export');
    expect(Object.fromEntries(parsed.searchParams)).toEqual({
      runtimeBindingId: 'binding / ?&',
      chatId: 'Topo & Maré / Principal@g.us',
      format: 'html',
      disposition: 'inline',
      maxMessages: String(MAX_ARCHIVE_EXPORT_MESSAGES),
      overflowStrategy: 'reject',
      since: '2026-08-01T00:00:00.000Z',
      until: '2026-08-12T23:59:59.999Z'
    });
  });

  it('allows only export parameters and omits blank date filters', () => {
    const input = {
      exportApiPath: '/api/v1/chat/archive-export',
      runtimeBindingId: 'binding-a',
      chatId: 'group@g.us',
      since: ' ',
      until: '',
      query: 'private search',
      authorWid: 'member@lid',
      cursor: 'opaque-cursor',
      pageSize: '100'
    };
    const parsed = new URL(archiveRichHtmlUrl(input), 'https://console.example.test');

    expect([...parsed.searchParams.keys()].sort()).toEqual([
      'chatId',
      'disposition',
      'format',
      'maxMessages',
      'overflowStrategy',
      'runtimeBindingId'
    ]);
  });

  it('uses the same normalized metadata path for downloadable exports', () => {
    const parsed = new URL(archiveExportUrl({
      exportApiPath: ' /api/v1/chat/../archive-export ',
      runtimeBindingId: 'binding-a',
      chatId: 'group@g.us',
      format: 'pdf',
      maxMessages: 5_000,
      overflowStrategy: 'truncate_oldest',
      since: '2026-08-01T00:00:00.000Z'
    }), 'https://console.example.test');

    expect(parsed.pathname).toBe('/api/v1/archive-export');
    expect(Object.fromEntries(parsed.searchParams)).toEqual({
      runtimeBindingId: 'binding-a',
      chatId: 'group@g.us',
      format: 'pdf',
      maxMessages: '5000',
      overflowStrategy: 'truncate_oldest',
      since: '2026-08-01T00:00:00.000Z'
    });
  });

  it.each([
    '',
    'api/v1/chat/archive-export',
    '//attacker.example/archive-export',
    'https://attacker.example/archive-export',
    '/\\attacker.example/archive-export',
    '/api/v1/chat/archive-export?token=secret',
    '/api/v1/chat/archive-export#fragment'
  ])('rejects an unsafe export API path: %s', (exportApiPath) => {
    expect(normalizeArchiveExportApiPath(exportApiPath)).toBeNull();
    expect(() => archiveRichHtmlUrl({
      exportApiPath,
      runtimeBindingId: 'binding-a',
      chatId: 'group@g.us'
    })).toThrow(RangeError);
  });
});

it('isolates private exports and uses combined history for groups in every format', () => {
  for (const format of ['html', 'json', 'txt', 'pdf'] as const) {
    const params = (chatId: string) => new URL(archiveExportUrl({
      exportApiPath: '/api/v1/chat/archive-export', chatId, runtimeBindingId: 'reader',
      format, maxMessages: 500, overflowStrategy: 'reject'
    }), 'https://console.invalid').searchParams;
    expect(params('room@g.us').has('perspective')).toBe(false);
    expect(params('contact@c.us').get('perspective')).toBe('account');
    expect(params('contact@lid').get('perspective')).toBe('account');
  }
});
