import { writeFileSync } from 'node:fs';
import { CHAT_ARCHIVE_HTML_ENHANCEMENT_SCRIPT, CHAT_ARCHIVE_HTML_ENHANCEMENT_HASH } from '../src/platform/chatArchive/chatArchiveHtmlEnhancement';

// Shared-reader browser acceptance uses the actual WABP frame enhancement and
// CSP, with synthetic messages only. No account, database or live chat is needed.
const row = (id: string, index: number, timestamp: string, text: string) =>
  `<div class="archive-timeline-entry" data-archive-message-id="${id}" data-archive-message-kind="message" data-archive-copy-text="${text}" data-archive-index="${index}" data-archive-timestamp="${Date.parse(timestamp)}" data-archive-day="2026-11-14" tabindex="-1"><div class="day">Today</div><article class="message"><p>${text}</p><button data-archive-host-action="show-message" data-archive-message-id="quoted">Quoted message</button><button data-archive-load-media>Load media</button><img hidden data-archive-media-id="preview-${id}"></article></div>`;
const html = (rows: string) => `<!doctype html><html lang="en" data-archive-embedded="true" data-archive-initial-order="__ORDER__"><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${CHAT_ARCHIVE_HTML_ENHANCEMENT_HASH}'; style-src 'unsafe-inline'; img-src data: blob:"><style>body{margin:0;background:#101b17;color:white}.archive-timeline-entry{min-height:160px;padding:10px;box-sizing:border-box}.day{height:22px}.archive-message-page[hidden],.day[hidden],#media-panel{display:none}.archive-live-divider{height:30px}button{color:inherit;background:#254336}.message-menu-button{float:right}</style></head><body><main><section id="messages-panel"><div id="archive-message-pages"><section class="archive-message-page"><div class="archive-message-page-entries">${rows}</div></section></div></section><section id="media-panel"></section></main><script>${CHAT_ARCHIVE_HTML_ENHANCEMENT_SCRIPT}</script></body></html>`;
const initial = Array.from({length:20},(_,index)=>row(index===19?'one':`old-${index}`,index,`2026-11-14T00:00:${String(index).padStart(2,'0')}.000Z`,`Retained message ${index}`)).join('');
const fixture = {
  initial:html(initial),
  update:html(row('one',0,'2026-11-14T00:00:19.000Z','Retained message 19')+row('two',1,'2026-11-14T00:01:00.000Z','Automatically arrived message')),
  continuation:html(row('three',0,'2026-11-14T00:01:01.000Z','Second automatic arrival')),
  arrival:html(row('four',0,'2026-11-14T00:02:00.000Z','Another unread arrival')),
  longArrival:html(row('four',0,'2026-11-14T00:02:00.000Z','A message taller than the viewport').replace('class="archive-timeline-entry"','class="archive-timeline-entry" style="min-height:1500px"')),
};
if (!process.argv[2]) throw new Error('Expected an output JSON path');
writeFileSync(process.argv[2],JSON.stringify(fixture));
