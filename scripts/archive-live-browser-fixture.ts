import { writeFileSync } from 'node:fs';
import { CHAT_ARCHIVE_HTML_ENHANCEMENT_SCRIPT, CHAT_ARCHIVE_HTML_ENHANCEMENT_HASH } from '../src/platform/chatArchive/chatArchiveHtmlEnhancement';

// Shared-reader browser acceptance uses the actual WABP frame enhancement and
// CSP, with synthetic messages only. No account, database or live chat is needed.
const row = (id: string, index: number, timestamp: string, text: string) =>
  `<div class="archive-timeline-entry" data-archive-message-id="${id}" data-archive-message-kind="message" data-archive-message-type="chat" data-archive-copy-text="${text}" data-archive-index="${index}" data-archive-timestamp="${Date.parse(timestamp)}" data-archive-day="2026-11-14" tabindex="-1"><div class="day">Today</div><div class="message-row incoming"><article class="message"><p>${text}</p><button data-archive-host-action="show-message" data-archive-message-id="quoted">Quoted message</button><button data-archive-load-media>Load media</button><img hidden data-archive-media-id="preview-${id}"></article></div></div>`;
const html = (rows: string) => `<!doctype html><html lang="en" data-archive-embedded="true" data-archive-initial-order="__ORDER__"><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${CHAT_ARCHIVE_HTML_ENHANCEMENT_HASH}'; style-src 'unsafe-inline'; img-src data: blob:"><style>body{margin:0;background:#101b17;color:white}.archive-timeline-entry{min-height:160px;padding:10px;box-sizing:border-box}.day{height:22px}.archive-message-page[hidden],.day[hidden],#media-panel{display:none}.archive-live-divider{height:30px}button{color:inherit;background:#254336}.message-menu-button{float:right}</style></head><body><main><section id="messages-panel"><div id="archive-message-pages"><section class="archive-message-page"><div class="archive-message-page-entries">${rows}</div></section></div></section><section id="media-panel"></section></main><script>${CHAT_ARCHIVE_HTML_ENHANCEMENT_SCRIPT}</script></body></html>`;
const initial = Array.from({length:20},(_,index)=>row(index===19?'one':`old-${index}`,index,`2026-11-14T00:00:${String(index).padStart(2,'0')}.000Z`,`Retained message ${index}`)).join('');
const timelineRow = (id: string, index: number, isoTime: string, speaker: string, own: boolean, content: string) => {
  const who = own ? 'Bot' : 'Ana';
  return `<div class="archive-timeline-entry" data-archive-message-id="${id}" data-archive-message-kind="message" data-archive-speaker="${speaker}" data-archive-copy-text="A message" data-archive-index="${index}" data-archive-timestamp="${Date.parse(isoTime)}" data-archive-day="${isoTime.slice(0, 10)}" tabindex="-1">
    <div class="day">Original date</div>
    <div class="message-row ${own ? 'outgoing' : 'incoming'}">
      <span class="avatar avatar-fallback" aria-label="${who}">${who[0]}</span>
      <article class="message">
        <div class="message-head"><span class="author">${who}</span><time datetime="${isoTime}">Original time</time></div>
        <div class="body">${content}</div>
      </article>
    </div>
  </div>`;
};
const timelineDate = new Date().toISOString().slice(0, 10);
const timelineHistory = [
  timelineRow('before', 0, timelineDate + 'T09:00:00Z', 'ab12345', false, 'A first message'),
  timelineRow('followup', 1, timelineDate + 'T09:01:00Z', 'ab12345', false,
    '<button class="quote quote-link" data-archive-host-action="show-message" data-archive-message-id="before">A quoted message</button><div class="archive-visual"><img src="data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=" alt="A photo"></div><div class="reactions"><span class="reaction">👍 1</span></div>'),
  timelineRow('sent', 2, timelineDate + 'T09:02:00Z', '4555bb', true, 'An own message'),
  timelineRow('later', 3, timelineDate + 'T09:20:00Z', 'ab12345', false, 'A later message from Ana'),
].join('');
const interactionMedia = (id: string, label: string) =>
  `<figure class="archive-visual"><img data-archive-enlarge="image" data-archive-media-id="${id}" width="120" height="90" alt="${label}"></figure>`;
const interactionHistory = [
  timelineRow('photo-first', 0, timelineDate + 'T09:00:00Z', 'ab12345', false, interactionMedia('media-first', 'First photo'))
    .replace('data-archive-copy-text="A message"', 'data-archive-copy-text="Caption of the first photo"'),
  timelineRow('photo-next', 1, timelineDate + 'T09:01:00Z', 'ab12345', false, interactionMedia('media-next', 'Next photo')),
].join('');
const fixture = {
  interactionHistory: html(interactionHistory),
  initial:html(initial),
  timelineHistory:html(timelineHistory),
  update:html(row('one',0,'2026-11-14T00:00:19.000Z','Retained message 19')+row('two',1,'2026-11-14T00:01:00.000Z','Automatically arrived message')),
  continuation:html(row('three',0,'2026-11-14T00:01:01.000Z','Second automatic arrival')),
  arrival:html(row('four',0,'2026-11-14T00:02:00.000Z','Another unread arrival')),
  longArrival:html(row('four',0,'2026-11-14T00:02:00.000Z','A message taller than the viewport').replace('class="archive-timeline-entry"','class="archive-timeline-entry" style="min-height:1500px"')),
};
if (!process.argv[2]) throw new Error('Expected an output JSON path');
writeFileSync(process.argv[2],JSON.stringify(fixture));
