/** Embedded timelines use these styles inside the archive's sandboxed document. */
export const conversationTimelineStyles = `
[data-skin] main { background-image: none; }

.archive-message-row {
  --run-avatar: 32px;
  --run-gap: 8px;
  display: grid;
  gap: var(--run-gap);
  align-items: start;
  min-inline-size: 0;
  box-sizing: border-box;
}
.archive-message-row > .avatar {
  inline-size: var(--run-avatar);
  block-size: var(--run-avatar);
}
.archive-run-content { min-inline-size: 0; }
.archive-message-row .archive-run-content > .message {
  box-sizing: border-box;
  min-inline-size: 0;
  max-inline-size: 100%;
  box-shadow: none;
  padding: 8px 12px;
}
.archive-run-header, .archive-run-time {
  color: var(--muted);
  font-size: 12px;
  line-height: 1.4;
}
.archive-run-header { align-items: baseline; gap: 8px; }
.archive-run-header .author { overflow-wrap: anywhere; }
.archive-run-time { display: none; }
.archive-message-tools { display: flex; align-items: center; gap: 2px; }
.archive-message-tools > .message-menu-button {
  position: static;
  background: transparent;
  opacity: 1;
  color: var(--text);
  display: grid;
  place-items: center;
}
.archive-message-tools > button:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.archive-message-row:focus-within .archive-message-tools { visibility: visible; }
.archive-message-tools button:hover { background: var(--quote); }

/* Keep chronological activity and its link to the original message in the transcript. */
.archive-timeline-entry[data-archive-message-kind="reaction-event"] .system .message,
.archive-timeline-entry[data-archive-message-type="message_deleted"] .system .message {
  max-inline-size: 100%;
  padding: 2px 6px;
  background: transparent;
  border: 0;
  box-shadow: none;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.4;
}
.archive-timeline-entry[data-archive-message-kind="reaction-event"] .system > .avatar,
.archive-timeline-entry[data-archive-message-type="message_deleted"] .system > .avatar { display: none; }
.archive-timeline-entry[data-archive-message-kind="reaction-event"] .system .message {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 3px 6px;
}
.archive-timeline-entry[data-archive-message-kind="reaction-event"] :is(.reaction-event-lead, .reaction-event-emoji) {
  margin: 0;
  color: inherit;
  font-size: inherit;
  font-style: normal;
}
.archive-timeline-entry[data-archive-message-kind="reaction-event"] .reaction-event-emoji { order: -1; }
.archive-timeline-entry[data-archive-message-kind="reaction-event"] .quote {
  max-inline-size: 100%;
  padding: 3px 6px;
  margin: 0;
  font-size: inherit;
}
.archive-timeline-entry[data-archive-message-type="message_deleted"] .system .message-head { margin: 0; }
.archive-timeline-entry[data-archive-message-type="message_deleted"] .system .author { color: inherit; }
[data-skin="m3"] .archive-timeline-entry[data-archive-message-kind="reaction-event"] .quote {
  border-inline-start: 0;
  border-radius: 12px;
}
[data-skin="breeze"] .archive-timeline-entry:is([data-archive-message-kind="reaction-event"], [data-archive-message-type="message_deleted"]) .system {
  justify-content: start;
  margin-inline-start: 44px;
}
[data-skin="breeze"] .archive-timeline-entry[data-archive-message-kind="reaction-event"] .quote { border-radius: 0; }
[data-skin="adwaita"] .archive-timeline-entry[data-archive-message-kind="reaction-event"] .quote { border-radius: 6px; }
[data-skin="adwaita"] .archive-run-header > time { margin-inline-start: auto; }

[data-skin="m3"] #archive-message-pages .day {
  border-radius: 999px;
  background: color-mix(in srgb, var(--quote) 92%, var(--text));
  padding: 4px 12px;
  box-shadow: none;
}
[data-skin="m3"] .archive-message-row {
  grid-template-columns: var(--run-avatar) minmax(0, max-content);
  justify-content: start;
  padding-inline-end: min(60px, 12%);
  margin: 2px 0;
}
[data-skin="m3"] .archive-message-row.outgoing {
  grid-template-columns: minmax(0, max-content);
  justify-content: end;
  padding-inline: min(60px, 12%) 0;
}
[data-skin="m3"] .archive-message-row > .avatar {
  grid-area: 1 / 1;
  align-self: end;
  visibility: hidden;
  margin-block-end: 18px;
}
[data-skin="m3"] .archive-message-row[data-run-last]:not(.outgoing) > .avatar { visibility: visible; }
[data-skin="m3"] .archive-message-row.outgoing > .avatar { display: none; }
[data-skin="m3"] .archive-run-content { grid-area: 1 / 2; position: relative; }
[data-skin="m3"] .outgoing > .archive-run-content { grid-area: 1 / 1; }
[data-skin="m3"] .archive-message-row .archive-run-content > .message {
  border-radius: 20px;
  max-inline-size: min(100%, 36rem);
}
[data-skin="m3"] .archive-message-row.outgoing .archive-run-content > .message {
  background: var(--archive-primary-container);
  color: var(--archive-on-primary-container);
}
[data-skin="m3"] .archive-message-row[data-run-first] { margin-block-start: 10px; }
[data-skin="m3"] .archive-message-row:not(.outgoing):not([data-run-first]) .archive-run-content > .message { border-start-start-radius: 4px; }
[data-skin="m3"] .archive-message-row:not(.outgoing):not([data-run-last]) .archive-run-content > .message { border-end-start-radius: 4px; }
[data-skin="m3"] .archive-message-row.outgoing:not([data-run-first]) .archive-run-content > .message { border-start-end-radius: 4px; }
[data-skin="m3"] .archive-message-row.outgoing:not([data-run-last]) .archive-run-content > .message { border-end-end-radius: 4px; }
[data-skin="m3"] .archive-run-header { display: none; }
[data-skin="m3"][data-archive-group] .archive-message-row[data-run-first] .archive-run-header {
  display: flex;
  padding-inline: 8px;
  margin-block-end: 3px;
}
[data-skin="m3"] .outgoing .archive-run-header { justify-content: flex-end; }
[data-skin="m3"] .archive-run-header > time { display: none; }
[data-skin="m3"] .archive-message-row[data-run-last] .archive-run-time { display: block; padding: 3px 8px 0; }
[data-skin="m3"] .outgoing .archive-run-time { text-align: end; }
[data-skin="m3"] .archive-message-row :is(.archive-visual img, .archive-visual video) { border-radius: 16px; }
[data-skin="m3"] .archive-message-row .quote {
  border-radius: 12px;
  border-inline-start: 0;
  background: color-mix(in srgb, currentColor 8%, transparent);
}

[data-skin="m3"] .archive-message-row:has(.reactions) .archive-run-time { padding-block-start: 13px; }
[data-skin="m3"] .archive-message-row:has(.reactions) { margin-block-end: 10px; }
[data-skin="m3"] .archive-message-row .reactions { margin: 4px 0 -18px; }
[data-skin="m3"] .archive-message-row .reaction { border: 1px solid var(--line); background: var(--quote); border-radius: 999px; }
[data-skin="m3"] .archive-message-tools { position: absolute; inset-block-start: 4px; inset-inline-end: 3px; }
[data-skin="m3"] .archive-message-row .archive-run-content > .message { padding-inline-end: 32px; }
[data-skin="m3"] .archive-message-tools .message-menu-button { border-radius: 50%; }

@media (min-width: 840px) and (hover: hover) and (pointer: fine), (pointer: coarse) {
  [data-skin="m3"] .archive-message-row .archive-run-content > .message { padding-inline-end: 12px; }
  [data-skin="m3"] .archive-message-tools { inset-inline: calc(100% + 4px) auto; }
  [data-skin="m3"] .outgoing .archive-message-tools { inset-inline: auto calc(100% + 4px); }
}

@media (pointer: coarse) {
  [data-skin="m3"] .archive-message-row { padding-inline-end: 52px; }
  [data-skin="m3"] .archive-message-row.outgoing { padding-inline: 52px 0; }
  [data-skin="m3"] .archive-message-tools { inset-block-start: 0; }
  [data-skin="m3"] .archive-message-tools > .message-menu-button {
    inline-size: 48px;
    block-size: 48px;
  }
  [data-skin="m3"] .archive-message-row:has(.archive-message-tools) { min-block-size: 48px; }
}

[data-skin="breeze"] #archive-message-pages .day:not([hidden]) {
  display: flex;
  align-items: center;
  gap: 10px;
  width: auto;
  margin: 16px 0 8px;
  padding: 0;
  background: transparent;
  box-shadow: none;
  font-weight: 600;
}
[data-skin="breeze"] #archive-message-pages .day::after { content: ''; flex: 1; border-block-end: 1px solid var(--line); }
[data-skin="breeze"] .archive-message-row {
  grid-template-columns: var(--run-avatar) minmax(0, 1fr) auto;
  padding: 3px 4px;
  margin: 0;
}
[data-skin="breeze"] .archive-message-row[data-run-first] { margin-block-start: 6px; }
[data-skin="breeze"] .archive-message-row > .avatar { grid-area: 1 / 1; visibility: hidden; }
[data-skin="breeze"] .archive-message-row[data-run-first] > .avatar { visibility: visible; }
[data-skin="breeze"] .archive-run-content { grid-area: 1 / 2; }
[data-skin="breeze"] .archive-run-header { display: none; }
[data-skin="breeze"] .archive-message-row[data-run-first] .archive-run-header { display: flex; margin-block-end: 4px; }
[data-skin="breeze"] .archive-run-header .author {
  color: var(--archive-speaker-color, var(--text));
  font-weight: 700;
}
[data-skin="breeze"] .archive-message-row .archive-run-content > .message {
  inline-size: auto;
  max-inline-size: min(100%, 70ch);
  margin: 0;
  padding: 2px 6px;
  border: 1px solid transparent;
  border-radius: 0;
  background: transparent;
}
[data-skin="breeze"] .archive-message-row[data-run-first] .archive-run-content > .message {
  width: fit-content;
  padding: 4px 6px;
  border-color: var(--line);
  border-radius: 5px;
  background: var(--incoming);
}
[data-skin="breeze"] .archive-message-row.outgoing[data-run-first] .archive-run-content > .message {
  background: var(--outgoing);
}
[data-skin="breeze"] .archive-message-row:is(:hover, :focus-within) {
  background: color-mix(in srgb, var(--accent) 12%, transparent);
}
[data-skin="breeze"] .archive-message-row .quote {
  border-inline-start: 3px solid var(--accent);
  border-radius: 0;
}
[data-skin="breeze"] .archive-message-row .reactions { margin: 5px 0 0; }
[data-skin="breeze"] .archive-message-tools { grid-area: 1 / 3; align-self: start; }
[data-skin="breeze"] .archive-message-tools > button {
  border: 1px solid var(--line);
  border-radius: 3px;
  min-inline-size: 28px;
  block-size: 28px;
}
@media (hover: hover) {
  .archive-message-tools { opacity: 0; }
  .archive-message-row:is(:hover, :focus-within) .archive-message-tools { opacity: 1; }
}
@media (min-width: 800px) and (pointer: none) {
  [data-skin="breeze"] .archive-message-tools { opacity: 0; }
  [data-skin="breeze"] .archive-message-row:is(:hover, :focus-within) .archive-message-tools { opacity: 1; }
}
`;
