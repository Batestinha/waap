import { expect, it } from 'vitest';
import { decorateOpeningUnread } from './openingUnread';

const html = '<html lang="en"><body>Archive</body></html>';
const marker = '2026-12-18T12:00:00.000Z';

it('provides an opening divider with its marker, count and scroll target', () => {
  const view = decorateOpeningUnread(html, { marker, count: 2 }, true, 'first-unread');
  expect(view).toContain(`data-archive-unread-marker="${Date.parse(marker)}"`);
  expect(view).toContain('data-archive-unread-count="2"');
  expect(view).toContain('data-archive-unread-position="true"');
  expect(view).toContain('data-archive-unread-anchor="first-unread"');
});

it('keeps the normal archive view for zero or unknown unread', () => {
  expect(decorateOpeningUnread(html, { marker, count: 0 }, true)).toBe(html);
  expect(decorateOpeningUnread(html, null, true)).toBe(html);
});
