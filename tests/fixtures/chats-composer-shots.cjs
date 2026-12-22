// Run from the repository root: node tests/fixtures/chats-composer-shots.cjs <outdir>. All requests are answered locally.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createServer } = require('node:http');
const puppeteer = require('puppeteer');
const out = process.argv[2] || '/out/shots';
const { spawn } = require('node:child_process');
const shotTheme = process.env.SHOTS_THEME ?? 'light';
const checkTimeout = 6000;
const webStatus = { state: 'running', running: true, starting: false, whatsAppSessionId: 'mara', activeWhatsAppSessionId: 'mara',
  viewerCount: 1, controllerViewerId: null, interactiveSurface: null, lastFrameAt: new Date().toISOString(), lastError: null,
  url: null, title: 'WhatsApp', profilePath: '/app/data/operator-console-whatsapp-web/mara', identityStatus: 'matched',
  expectedAccountWid: '351910000101@s.whatsapp.net', expectedAccountPhoneNumber: '+351 910 000 101', observedWid: '351910000101@s.whatsapp.net',
  settings: { overlayEnabled: true, defaultMode: 'view_only' }, display: 'web',
  choices: { primary: { open: false, view: true, interact: false, recommended: false, notice: null },
    linkedDevice: { open: true, view: true, interact: true, recommended: true, notice: null } } };

async function renderFixtureTranscripts() {
  const { ChatArchiveExportService } = require('./src/platform/chatArchive/chatArchiveExportService.ts');
  const exporter = new ChatArchiveExportService({}, {});
  const privateId = '351910000412@s.whatsapp.net';
  const groupId = 'neigh@g.us';
  const archivedAt = new Date('2026-12-11T12:00:00Z');
  async function render(chatId, title, rows, phase = false) {
    const operatorDelivery = new Map(), operatorMessageContexts = new Map(), operatorRowState = new Map();
    const messages = rows.map(([id, minute, author, bodyText, tick, extra = {}]) => {
      const fromMe = Boolean(tick);
      const authorWid = fromMe ? '90001@lid' : chatId.endsWith('@s.whatsapp.net') ? chatId : `${90002 + rows.findIndex(row => row[2] === author)}@lid`;
      const waMsgId = 'message-' + id;
      if (tick) operatorDelivery.set(id, tick);
      operatorMessageContexts.set(id, { providerMessageId: waMsgId, fromMe, sender: authorWid, senderName: author,
        ...(id === 'fixture-queued-archive' ? { requestId: 'fixture-send-request' } : {}) });
      if (phase) operatorRowState.set(id, { documentId: id, marks: { starred: id === 'phase-starred', pinExpiresAt: null },
        ...(id === 'phase-react' ? { ownReaction: '👍' } : {}),
        ...(id === 'phase-poll' ? { poll: { maximum: 1, closed: false, options: new Map([
          ['north', { name: 'North trail', selected: false }], ['south', { name: 'South trail', selected: false }]
        ]) } } : {})
      });
      return {
        searchDocumentId: id, waMessageId: 'row-' + id, waMsgId, chatId, chatDisplayName: title,
        authorWid, authorIdentity: { identityId: authorWid, displayName: author, wids: [authorWid], lids: [], aliases: [authorWid] },
        fromMe, timestamp: minute instanceof Date ? minute : new Date(Date.UTC(2026, 11, 11, 11, minute)), messageType: 'chat',
        bodyText, mentions: [], reactions: [], objectStateEvents: [], hasMedia: false, ...extra
      };
    });
    const output = await exporter.exportAuthorizedMessages({
      chatId, chatTitle: title, format: 'html', locale: 'en', order: 'desc', presentation: 'embedded', deferredMedia: true,
      generatedAt: archivedAt, messages, embeddedOwnMessageIds: new Set(operatorDelivery.keys()), operatorDelivery, operatorMessageContexts, operatorRowState
    });
    return { html: output.buffer.toString('utf8'), total: rows.length };
  }
  const phaseRows = [
    ...Array.from({ length: 28 }, (_, i) => [`phase-earlier-${i}`, i, 'Tomás', `Earlier message ${i + 1} about the Saturday walking route.`]),
    ['phase-starred', 40, 'Rita Alves', 'Bring a spare map.'],
    ['phase-react', 41, 'Rita Alves', 'Meet by the north entrance.', undefined, {
      reactions: [
        { sourceMessageId: 'phase-reaction-mara', reactorWid: '90001@lid', emoji: '👍', timestamp: new Date('2026-12-11T11:41:05Z') },
        { sourceMessageId: 'phase-reaction-rita', reactorWid: '90002@lid', emoji: '👍', timestamp: new Date('2026-12-11T11:41:09Z') }
      ]
    }],
    ['phase-media', 42, 'Tomás', 'Route map', undefined, { messageType: 'document', hasMedia: true,
      media: [{ id: 'phase-map', mimeType: 'application/pdf', filename: 'route-map.pdf', sizeBytes: 120,
        hasBinary: true, availability: 'retained', retentionClass: 'archive', storedAt: archivedAt }] }],
    ['phase-poll', 43, 'Mara', 'Which path should we take?', 'read', { messageType: 'poll_creation', objectView: {
      kind: 'poll', question: 'Which path should we take?', selectableOptionsCount: 1, totalVoters: 0,
      allowAddOption: false, hideParticipantName: true, options: [
        { id: 'north', name: 'North trail', ordinal: 1, voteCount: 0, voters: [] },
        { id: 'south', name: 'South trail', ordinal: 2, voteCount: 0, voters: [] }
      ]
    } }],
    ['phase-pin', 44, 'Rita Alves', 'Wear walking shoes.'],
    ['phase-delete', 45, 'Mara', 'Old meeting point', 'read'],
    ['phase-edit', 46, 'Mara', 'Meet at nine.', 'read']
  ];
  return {
    phaseMessages: await render('walk-sat@g.us', 'Saturday walks', phaseRows, true),
    phaseReadOnly: await render('climb@g.us', 'Climbing partners', phaseRows),
    [privateId]: await render(privateId, 'Ana Ribeiro', [
      ['fixture-read', 46, 'Mara', 'I’ll bring the spare map.', 'read'],
      ['fixture-delivered', 48, 'Mara', 'Let’s meet by the station entrance.', 'delivered'],
      ['fixture-sent', 51, 'Mara', 'I’ll be there at nine.', 'sent'],
      ['fixture-incoming-1', 55, 'Ana Ribeiro', 'That works. I’ll bring an extra water bottle.'],
      ['fixture-incoming-2', 58, 'Ana Ribeiro', 'See you Saturday!']
    ]),
    [groupId]: await render(groupId, 'Neighbours', [
      ['fixture-group-1', 48, 'Bernardo Lima', 'The lift works again.'],
      ['fixture-group-2', 51, 'Mara', 'Thanks for letting us know.', 'delivered'],
      ['fixture-group-3', 56, 'Bernardo Lima', 'I’ll put a note on the noticeboard.']
    ]),
    'walk-sat@g.us': await render('walk-sat@g.us', 'Saturday walks', [
      ['fixture-walk-1', 2, 'Rita Alves', 'Can someone bring the map?'],
      ['fixture-walk-2', 5, 'Tomás', 'I have one from last time 🗺️'],
      ['fixture-walk-3', 9, 'Mara', 'Saturday: meet at 9:00 at the station. Forecast: sun, 14 °C.', 'read']
    ]),
    archivedOwnSend: await render('walk-sat@g.us', 'Saturday walks', [
      ['fixture-queued-archive', new Date(), 'Mara', 'I will bring the *spare map*.', 'sent']
    ]),
    '351910000222@s.whatsapp.net': await render('351910000222@s.whatsapp.net', 'Carla Dias', [
      ['fixture-carla-1', 12, 'Carla Dias', 'Where do I sign up for Sunday?'],
      ['fixture-carla-2', 15, 'Gil', 'Here is the link to the form.', 'delivered']
    ]),
    empty: await render('empty@g.us', 'Conversation', [])
  };
}

function runNode(args, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Fixture generation exited with ${signal ?? code}`));
    });
  });
}

async function prepareAssets(root) {
  await require('esbuild').build({
    entryPoints: ['tests/fixtures/chats-composer-shots.tsx'], bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': process.env.SHOTS_DEV ? '"development"' : '"production"' }, sourcemap: process.env.SHOTS_DEV ? 'inline' : false,
    resolveExtensions: ['.ts', '.tsx', '.jsx', '.js', '.css', '.json'], outfile: path.join(root, 'client.js'), logLevel: 'error',
    loader: { '.svg': 'dataurl', '.png': 'dataurl' },
    plugins: [{
      name: 'fixture-assets',
      setup(build) {
        build.onResolve({ filter: /emojiData\.json\?url$/ }, () => ({ path: '/emojiData.json', namespace: 'emoji-url' }));
        build.onLoad({ filter: /.*/, namespace: 'emoji-url' }, () => ({ contents: 'export default "/emojiData.json";' }));
        // Archive UI embeds these palette strings in transcript iframes, as Vite does with ?raw imports.
        build.onResolve({ filter: /\.css\?raw$/ }, async args => {
          const result = await build.resolve(args.path.slice(0, -4), { resolveDir: args.resolveDir, kind: args.kind });
          return { path: result.path, namespace: 'raw-css', errors: result.errors };
        });
        build.onLoad({ filter: /.*/, namespace: 'raw-css' }, args => ({
          contents: fs.readFileSync(args.path, 'utf8'), loader: 'text'
        }));
      }
    }]
  });
  const css = path.join(root, 'client.css');
  const bundledCss = fs.existsSync(css) ? fs.readFileSync(css, 'utf8') : '';
  await runNode(['scripts/console-css.mjs', css]);
  // main.tsx imports App before the entry styles, so Vite emits the imported components' styles first.
  fs.writeFileSync(css, bundledCss + '\n' + fs.readFileSync(css, 'utf8'));

  // The renderer runs in Node with fixture configuration and never initializes a runtime.
  const envFile = path.join(root, 'archive.env');
  fs.writeFileSync(envFile, '');
  const payload = path.join(root, 'archive-transcripts.json');
  await runNode(['-r', 'tsx/cjs', '-e',
    `globalThis.fetch = () => Promise.reject(new Error('Network disabled for fixture rendering'));
    (${renderFixtureTranscripts})().then(value => require('node:fs').writeFileSync(process.argv[1], JSON.stringify(value)))
      .catch(error => { console.error(error); process.exitCode = 1; });`,
    payload
  ], { NODE_ENV: 'test', NODE_OPTIONS: '--max-old-space-size=2048', LOG_LEVEL: 'silent', BOT_ENV_FILE: envFile,
    SECRET_ENCRYPTION_KEY: 'offline-archive-fixture-key', DATABASE_URL: 'postgresql://fixture@127.0.0.1:1/fixture',
    REDIS_URL: 'redis://127.0.0.1:1' });
  const transcripts = JSON.parse(fs.readFileSync(payload, 'utf8'));
  assert.match(transcripts['351910000412@s.whatsapp.net'].html, /data-archive-delivery="fixture-read" data-status="read"/);
  assert.match(transcripts['351910000412@s.whatsapp.net'].html, /placeOpeningDivider/);
  assert.match(transcripts['walk-sat@g.us'].html, /data-archive-delivery="fixture-walk-3" data-status="read"/);
  assert.match(transcripts.archivedOwnSend.html, /data-archive-delivery="fixture-queued-archive" data-status="sent"/);
  fs.writeFileSync(path.join(root, 'client-fixture.js'), `window.fixtureTheme = ${JSON.stringify(shotTheme)};
    window.fixtureWebStatus = ${JSON.stringify(webStatus)};
    window.fixtureTranscripts = ${JSON.stringify(transcripts)};`);
  fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/client.css"><div id="root"></div><script src="/client-fixture.js"></script><script src="/client.js"></script>');
}
const W = encodeURIComponent;
const list = '/chats?runtimeBindingId=mara&inbox=list&live=list';
const anaId = '351910000412@s.whatsapp.net';
const ruiId = '351910000733@s.whatsapp.net';
const ana = '/chats?runtimeBindingId=mara&chatId=' + W(anaId);
const neighbourId = 'neigh@g.us';
const row = id => `.chat-row:has([data-chat-id="${id}"])`;
const menu = id => row(id) + ' [data-chat-row-menu]';

async function serveAssets(root) {
  const assets = new Map(Object.entries({ '/client.js': 'text/javascript', '/client-fixture.js': 'text/javascript',
    '/client.css': 'text/css', '/index.html': 'text/html' }).map(([name, type]) =>
    [name, { type, body: fs.readFileSync(path.join(root, name)) }]));
  assets.set('/emojiData.json', {
    type: 'application/json',
    body: fs.readFileSync('src/platform/operatorConsole/client/src/pages/whatsapp/emoji/emojiData.json')
  });
  const stickers = ['still-lossy-alpha.webp', 'still-lossless.webp', 'animated.webp'].map(file =>
    fs.readFileSync(path.join('src/platform/transport/whatsmeow/internal/daemon/testdata/stickerpack', file)));
  const crewStreams = new Set();
  const event = (response, data, name) => response.write(`${name ? `event: ${name}\n` : ''}data: ${JSON.stringify(data)}\n\n`);
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const pathname = url.pathname;
    if (pathname === '/api/v1/whatsapp-web/stream' || pathname === '/api/v1/whatsapp/chat-events') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
      if (pathname === '/api/v1/whatsapp-web/stream') {
        const session = url.searchParams.get('whatsAppSessionId') ?? 'mara';
        event(response, { ...webStatus, whatsAppSessionId: session, activeWhatsAppSessionId: session }, 'status');
      } else {
        event(response, { kind: 'resync' });
        if (url.searchParams.get('crewId') === 'crew-1') {
          crewStreams.add(response);
          response.once('close', () => crewStreams.delete(response));
        }
      }
      return;
    }
    if (pathname === '/fixture/typing' && request.method === 'POST') {
      for (const stream of crewStreams) event(stream, { v: 1, bindingId: 'mara', chatId: neighbourId, kind: 'presence' });
      response.writeHead(crewStreams.size ? 204 : 202).end();
      return;
    }
    if (/^\/api\/v1\/whatsapp\/(attachments\/[0-9a-f-]+|stickers\/favorites\/[a-f0-9]+\/image)$/.test(pathname)) {
      const index = pathname.includes('/attachments/') ? Number(pathname.endsWith('02')) :
        Math.max(0, pathname.split('/').at(-2).charCodeAt(0) - 97);
      response.writeHead(200, { 'Content-Type': 'image/webp', 'Cache-Control': 'no-store' }).end(stickers[index] ?? stickers[0]);
      return;
    }
    if (pathname === '/favicon.ico') { response.writeHead(204).end(); return; }
    const asset = assets.get(pathname) ?? (request.headers['sec-fetch-dest'] === 'document' ? assets.get('/index.html') : undefined);
    if (!asset) { response.writeHead(404).end(); return; }
    response.writeHead(200, { 'Content-Type': `${asset.type}; charset=utf-8`, 'Cache-Control': 'no-store' }).end(asset.body);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server;
}

const composerChat = '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us');
const composerStates = ['mentions', 'format-and-mention', 'selection-toolbar', 'drop-overlay', 'caption-mention', 'edit-mode', 'link-preview',
  'picker-open', 'picker-search', 'picker-tone', 'shortcode', 'recorder-recording', 'recorder-paused', 'recorder-failed',
  'tray-three', 'tray-document', 'editor-crop', 'editor-draw', 'camera-preview', 'camera-refused', 'tray-retry',
  'contacts-picker', 'contacts-manual', 'contacts-preview', 'event-call', 'stickers',
  'sticker-crop', 'sticker-preview', 'sticker-attached', 'quick-replies'];
const composerInput = '.composer-editor-input[role="textbox"]';

const shots = [
  ['01-chats-list', '/chats?runtimeBindingId=mara&inbox=list', 1440, 1000],
  ['02-group-open-send-as', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us'), 1440, 1000],
  ['02b-long-inbox-names', '/chats?runtimeBindingId=mara&inbox=list&longNames=1', 1749, 1040],
  ['03-crew-bar-all-crews', '/chats?runtimeBindingId=mara&inbox=list', 1440, 1000, ['.page-context button[aria-label^="Switch Crew"]']],
  ['04-settings-group', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us') + '&panel=settings', 1440, 1250],
  ['05-settings-bots-and-profiles', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us') + '&panel=settings&info=bots', 1440, 1000],
  ['06-settings-community', '/chats?runtimeBindingId=mara&chatId=' + W('walk-root@g.us') + '&panel=settings', 1440, 1250],
  ...[1748, 1280, 390, 320].flatMap(width => ['profile', 'groups'].map(info => [
    '06b-community-' + info + '-' + width,
    '/chats?runtimeBindingId=mara&chatId=' + W('walk-root@g.us') + '&panel=settings&info=' + info + '&pluginSection=Main+groups',
    width, width < 768 ? 844 : 1035
  ])),
  ['07-person-settings-bots', '/chats?runtimeBindingId=mara&chatId=' + W('351910000412@s.whatsapp.net') + '&panel=settings&info=bots', 1440, 1000],
  ['08-sort-menu', '/chats?runtimeBindingId=mara&inbox=list&sort=az', 1440, 1000, ['.chat-list-toolbar button[aria-label^="Sort:"]']],
  ['09-filters-people', '/chats?runtimeBindingId=mara&inbox=list&filter=people', 1440, 1000, ['text/Filters']],
  ['10-crew-bar-account-page', '/installation/language-packs?runtimeBindingId=gil', 1440, 700],
  ['11-worker-link-normalised', '/chats?runtimeBindingId=gil&chatId=' + W('351910000222@s.whatsapp.net'), 1440, 1000],
  ['12-old-communities-link', '/crew/communities?runtimeBindingId=mara&unitId=u-walk', 1440, 1250],
  ['13-mobile-list', '/chats?runtimeBindingId=mara&inbox=list', 412, 915],
  ['14-crew-bar-six-bots', '/chats?runtimeBindingId=ria&inbox=list&sort=az', 1440, 900],
  ['15-composer-tools-menu', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us'), 1440, 1000, ['button[aria-label="Attachments and tools"]']],
  ['16-plugin-tool-form', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us'), 1440, 1000, ['button[aria-label="Attachments and tools"]', 'menuitem/Event from this profile']],
  ['17-plugin-tool-draft', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us'), 1440, 1000, ['button[aria-label="Attachments and tools"]', 'menuitem/Event from this profile', 'text/Prepare message']],
  ['18-draft-in-message-box', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us'), 1440, 1000, ['button[aria-label="Attachments and tools"]', 'menuitem/Forecast', 'text/Prepare message', 'text/Put in message box']],
  ['19-plugin-section-in-native-page', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us') + '&panel=settings&info=profile', 1440, 1000],
  ['20-plugin-own-section', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us') + '&panel=settings&info=plugin-official.event-manager-events', 1440, 1000],
  ['21-mobile-crew-bar-composer', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us'), 412, 915],
  ['22-native-ui-workspace-from-bubble', '/native-ui?runtimeBindingId=mara&from=bubble', 1440, 900],
  ['23-bubble-window-open-in-native-ui', '/chats?runtimeBindingId=mara&inbox=list', 1440, 1000, ['button[aria-label="Open WhatsApp Remote overlay"]']],
  ['24b-account-groups', '/platform/whatsapp-accounts-providers?smallRoster=1', 1749, 900],
  ['24-whatsapp-web-tab', '/platform/whatsapp-accounts-providers?account=mara&tab=linked&device=web', 1440, 1100],
  ['25-native-ui-nav', '/native-ui?runtimeBindingId=gil&smallRoster=1', 1440, 800],
  ['26-members-desktop', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us') + '&panel=settings&info=members', 1200, 780],
  ['27-members-phone', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us') + '&panel=settings&info=members', 390, 780],
  ['28b-serving-photo', '/bots/units?runtimeBindingId=mara', 1200, 780],
  ['28-profile-usage', '/bots/units?runtimeBindingId=mara&unitId=p-walk', 1200, 780],
  ['29-live-list-desktop', list, 1440, 1000],
  ['30-row-menu-known-unread', list, 1440, 1000, [menu(anaId)]],
  ['31-row-menu-unknown-unread', list, 1440, 1000, [menu(ruiId)]],
  ['32-unread-filter', list, 1440, 1000, ['::-p-aria([name="Unread"][role="radio"])']],
  ['33-favorites-filter', list, 1440, 1000, ['::-p-aria([name="Favorites"][role="radio"])']],
  ['34-filters-with-whatsapp-lists', list, 1440, 1000, ['text/Filters', '[data-ui="select"]:has(input[aria-label="WhatsApp list"]) button[aria-hidden="true"]']],
  ['35-private-chat-online', ana + '&live=online', 1440, 1000],
  ['36-private-chat-typing', ana + '&live=typing', 1440, 1000],
  ['37-group-chat-typing', '/chats?runtimeBindingId=mara&chatId=' + W(neighbourId) + '&live=typing', 1440, 1000],
  ['38-chat-notification-settings', '/operator-console/notifications?live=preferences', 1440, 1000,
    ['button[aria-label="Attention options"]', '::-p-aria([name="Notification Settings"][role="menuitem"])']],
  ['39-live-list-phone', list, 412, 915],
  ['40-private-chat-phone', ana + '&live=online', 412, 915],
  ...composerStates.flatMap((state, index) => [
    [`${41 + index * 2}-composer-${state}-desktop`, composerChat + '&composer=' + state, 1440, 1000],
    [`${42 + index * 2}-composer-${state}-phone`, composerChat + '&composer=' + state, 412, 915]
  ]),
  ['101-composer-event-call-short-desktop', composerChat + '&composer=event-call', 1440, 700],
  ['102-composer-event-call-short-phone', composerChat + '&composer=event-call', 412, 700],
  ['103-composer-poll-form-short-desktop', composerChat + '&composer=poll-form', 1440, 700],
  ['104-composer-poll-form-short-phone', composerChat + '&composer=poll-form', 412, 700],
  ['105-composer-location-form-short-desktop', composerChat + '&composer=location-form', 1440, 700],
  ['106-composer-location-form-short-phone', composerChat + '&composer=location-form', 412, 700],
  ['107-composer-sticker-attached-recent', composerChat + '&composer=sticker-attached', 1440, 1000],
  ['108-composer-sticker-attached-favourite', composerChat + '&composer=sticker-attached', 1440, 1000],
  ['109-composer-message-menu-inactive-desktop', composerChat + '&composer=message-menu-inactive', 1440, 1000],
  ['110-composer-message-menu-active-desktop', composerChat + '&composer=message-menu-active', 1440, 1000],
  ['111-composer-message-menu-inactive-phone', composerChat + '&composer=message-menu-inactive', 412, 915],
  ['112-composer-message-menu-active-phone', composerChat + '&composer=message-menu-active', 412, 915],
  ...['sending', 'restarting', 'failed'].flatMap((state, index) => [
    [`${113 + index * 2}-pending-${state}-desktop`, composerChat + '&pending=' + state, 1440, 1000],
    [`${114 + index * 2}-pending-${state}-phone`, composerChat + '&pending=' + state, 412, 915]
  ]),
  ['119-composer-stickers-waiting-desktop', composerChat + '&composer=stickers-waiting', 1440, 1000],
  ...['reaction', 'emoji', 'reactors', 'reaction-rollback', 'selection', 'selection-unstar', 'selection-media', 'forward',
    'forward-limit', 'forward-progress', 'forward-result', 'forward-stop', 'delete-confirm', 'delete-local', 'pinned',
    'starred-chat', 'starred-crew', 'vote', 'unread-actions', 'read-only', 'vote-failed', 'delete-result'].flatMap((state, index) => {
    const url = state === 'starred-crew' ? list : state === 'read-only'
      ? '/chats?runtimeBindingId=mara&chatId=' + W('climb@g.us') : composerChat;
    return [
      [`${120 + index * 2}-message-actions-${state}-desktop`, url + '&messageActions=' + state, 1440, 1000],
      [`${121 + index * 2}-message-actions-${state}-phone`, url + '&messageActions=' + state, 390, 844]
    ];
  }),
  ...[
    ['settings', composerChat], ['settings-plugin', composerChat + '&panel=settings&info=plugin-official.event-manager-events&section=events'],
    ['group-menu', composerChat], ['private-menu', ana + '&live=online'], ['unblock', '/chats?runtimeBindingId=mara&chatId=' + W(ruiId) + '&live=online'],
    ['labels', composerChat], ['crew-search', '/chats?runtimeBindingId=mara&inbox=list&query=map'], ['chat-search', composerChat],
    ['report', composerChat], ['media', composerChat], ['mute-durations', composerChat],
    ['short-search', '/chats?runtimeBindingId=mara&inbox=list&query=ma'], ['limited-group', composerChat],
    ['community', '/chats?runtimeBindingId=mara&chatId=' + W('walk-root@g.us')],
    ['announcements', '/chats?runtimeBindingId=mara&chatId=' + W('walk-news@g.us')],
    ['history', composerChat], ['media-link', composerChat + '&section=media'], ['contact', ana + '&live=online']
  ].flatMap(([state, url], index) => {
    return [
      [`${164 + index * 2}-header-${state}-desktop`, url + '&headerPhase=' + state, 1440, 1000],
      [`${165 + index * 2}-header-${state}-phone`, url + '&headerPhase=' + state, 390, 844]
    ];
  }),
];

async function waitForState(page, description, read, matches) {
  const deadline = Date.now() + checkTimeout;
  let observed;
  do {
    observed = await page.evaluate(read);
    if (matches(observed)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw new Error(description + '. Observed ' + JSON.stringify(observed));
}

function memberState() {
  const pane = document.querySelector('.conversation-settings');
  const controls = pane?.querySelector('.collection-preview-controls');
  const button = controls?.querySelector('button[aria-expanded]');
  const browse = button?.getBoundingClientRect();
  const hit = browse && document.elementFromPoint(browse.x + browse.width / 2, browse.y + browse.height / 2);
  const header = pane?.querySelector('.whatsapp-info-detail-header');
  return {
    rows: pane?.querySelectorAll('.member-list .m-row').length ?? 0,
    search: pane?.querySelector('input[aria-label="Search members"]')?.value ?? null,
    status: controls?.querySelector('[role="status"]')?.textContent?.trim() ?? null,
    toggle: button?.getAttribute('aria-label') ?? null,
    expanded: button?.getAttribute('aria-expanded') ?? null,
    hit: hit?.closest('button')?.getAttribute('aria-label') ?? hit?.tagName ?? null,
    scrollTop: pane?.scrollTop ?? 0,
    headerOffset: header && pane ? header.getBoundingClientRect().top - pane.getBoundingClientRect().top : null
  };
}

async function checkMembers(page) {
  const search = 'input[aria-label="Search members"]';
  const browse = '[aria-label="Browse all 88 members"]';
  const click = selector => page.locator(selector).setTimeout(checkTimeout).click();
  const preview = state => state.rows === 8 && state.toggle === 'Browse all 88 members' && state.expanded === 'false';
  const expanded = state => state.rows === 15 && state.toggle === 'Collapse members' && state.expanded === 'true';
  await waitForState(page, 'Expected the eight-row member preview and search field', memberState, state => preview(state) && state.search === '');
  await click(browse);
  await waitForState(page, 'Expected the Browse all button to expand to 15 members', memberState, expanded);
  await page.$eval('.conversation-settings', pane => { pane.scrollTop = pane.scrollHeight; });
  await waitForState(page, 'Expected the settings header to stay at the top after scrolling', memberState,
    state => state.scrollTop > 50 && state.headerOffset !== null && Math.abs(state.headerOffset) < 3);
  await page.type(search, 'member-87');
  await waitForState(page, 'Expected member-87 to be found outside the first page', memberState,
    state => state.rows === 1 && state.search === 'member-87');
  await click('.whatsapp-info-detail-toolbar [data-ui=input-clear]');
  await waitForState(page, 'Expected the preview to return after clearing search', memberState, preview);
  await click(browse);
  await waitForState(page, 'Expected the first full page after expanding again', memberState, expanded);
  await click('[aria-label="Pagination for members"] [data-ui=pagination-next]');
  await waitForState(page, 'Expected members 16–30 of 88', memberState, state => state.status?.includes('16–30 of 88'));
  await click('[aria-label="Collapse members"]');
  await waitForState(page, 'Expected the eight-row preview after collapsing', memberState, preview);
  await click('[aria-label="Back to Settings"]');
  await click('[data-info-page="members"]');
  await waitForState(page, 'Expected the preview after reopening Members', memberState, preview);
}

async function checkProfileUsage(page) {
  const click = selector => page.locator(selector).setTimeout(checkTimeout).click();
  await click('::-p-aria([name="Used by"][role="tab"])');
  const browse = '[aria-label="Browse all 32 chats for Mara"]';
  const rows = '.profile-usage-bot [data-ui=list-item]';
  await page.waitForSelector(browse, { visible: true });
  assert.equal((await page.$$(rows)).length, 4);
  await click(browse);
  await page.waitForSelector('[aria-label="Collapse chats for Mara"]', { visible: true });
  assert.equal((await page.$$(rows)).length, 15);
  await click('[aria-label="Collapse chats for Mara"]');
  await page.waitForSelector(browse, { visible: true });
  assert.equal((await page.$$(rows)).length, 4);
  const search = 'input[aria-label="Search chats using this profile"]';
  await page.type(search, 'walk-32@g.us');
  await page.waitForFunction(rows => [...document.querySelectorAll(rows)].some(item => item.textContent === 'Walk group 32'), {}, rows);
  assert.deepEqual(await page.$$eval(rows, items => items.map(item => item.textContent)), ['Walk group 32']);
  await click(`[data-ui=input]:has(${search}) [data-ui=input-clear]`);
  await page.waitForSelector(browse, { visible: true });
}

async function checkLiveList(page) {
  await page.waitForSelector(row(anaId), { visible: true });
  assert.equal(await page.$eval('.conversation-list .chat-row-main[data-chat-id]', node => node.dataset.chatId), anaId);
  const unread = await page.$eval(row('351910000310@s.whatsapp.net'), node => node.querySelector('.chat-row-unread').textContent);
  assert.match(unread, /99\+/);
  await page.waitForSelector(row(neighbourId) + ' [aria-label="Mentioned"]');
  assert.equal(await page.$(row(anaId) + ' [aria-label="Mentioned"]'), null);
  assert.equal(await page.$(row('351910000310@s.whatsapp.net') + ' .chat-row-delivery'), null);
  await page.waitForSelector(row(anaId) + ' [aria-label="Pinned"]');
  await page.waitForSelector(row(ruiId) + ' [aria-label="Muted"]');
  await page.waitForSelector('.chat-row-delivery[data-delivery="sent"]');
  await page.waitForSelector('.chat-row-delivery[data-delivery="delivered"]');
  await page.waitForSelector('.chat-row-delivery[data-delivery="read"]');
  assert.match(await page.$eval(row('351910000158@s.whatsapp.net'), node => node.textContent), /Draft.*water bottle/);
  assert.ok(await page.$$eval('.chat-fold-head', nodes => nodes.some(node => node.textContent.startsWith('Archived'))));
  await waitForState(page, 'Expected a local chat event stream for the typing hint', () => window.emitFixtureTyping(), Boolean);
  await page.waitForSelector(row(neighbourId) + ' .chat-row-typing');
  assert.match(await page.$eval(row(neighbourId) + ' .chat-row-typing', node => node.textContent), /Bernardo Lima typing…/);
}

function presenceState() {
  const header = document.querySelector('.conversation-adwaita-header');
  const node = header?.querySelector('.conversation-presence[role="status"]');
  const bounds = node?.getBoundingClientRect();
  const outer = header?.getBoundingClientRect();
  const name = header?.querySelector('.conversation-adwaita-title strong')?.getBoundingClientRect();
  return {
    text: node?.textContent?.trim() ?? null,
    visible: Boolean(bounds?.width > 0 && bounds.height > 0 && outer && name &&
      bounds.left >= outer.left && bounds.right <= outer.right && bounds.top >= name.bottom - 1 && bounds.bottom <= outer.bottom &&
      getComputedStyle(node).visibility === 'visible')
  };
}

async function archiveFrame(page) {
  const element = await page.waitForSelector('.conversation-history iframe', { visible: true });
  const frame = await element.contentFrame();
  assert.ok(frame, 'Expected an archive frame');
  await frame.waitForSelector(`html.archive-enhanced[data-theme="${shotTheme}"]`);
  return frame;
}

async function checkMessageMenuShot(page, name) {
  const active = name.includes('-message-menu-active-');
  const frame = await archiveFrame(page);
  await frame.waitForSelector('html.archive-hosted-controls');
  const row = `[data-archive-message-id="fixture-walk-${active ? 1 : 2}"]`;
  const message = await frame.waitForSelector(row + ' .message', { visible: true });
  assert.match(await message.evaluate(node => node.textContent), active ? /Can someone bring the map/ : /I have one from last time/);
  await message.dispose();
  await frame.click(row + ' .message-menu-button');
  const shown = active ? ['Unstar', 'Unpin', 'Stop keeping'] : ['Star', 'Pin', 'Keep'];
  const hidden = active ? ['Star', 'Pin', 'Keep'] : ['Unstar', 'Unpin', 'Stop keeping'];
  const menu = '.archive-message-context-menu [role="menuitem"]';
  await page.waitForFunction((selector, labels) => {
    const items = [...document.querySelectorAll(selector)];
    return labels.every(label => items.some(item => {
      const { top, bottom, left, right, width, height } = item.getBoundingClientRect();
      return item.textContent.trim() === label && width > 0 && height > 0 &&
        top >= 0 && bottom <= innerHeight && left >= 0 && right <= innerWidth && getComputedStyle(item).visibility === 'visible';
    }));
  }, {}, menu, shown);
  const labels = await page.$$eval(menu, nodes => nodes.map(node => node.textContent.trim()));
  assert.deepEqual(labels.filter(label => shown.includes(label)), shown);
  assert.ok(hidden.every(label => !labels.includes(label)));
}

async function checkPendingReplacement(page) {
  const frame = await archiveFrame(page);
  const pending = '[data-archive-pending]';
  const archived = '[data-archive-message-id="fixture-queued-archive"]';
  const geometry = selector => frame.$eval(selector, entry => {
    const rect = entry.querySelector('.message').getBoundingClientRect();
    const header = entry.querySelector('.archive-run-header');
    const avatar = entry.querySelector('.avatar');
    assertVisible(header, 'Sender name');
    assertVisible(avatar, 'Sender avatar');
    function assertVisible(node, label) {
      if (!node?.getClientRects().length || getComputedStyle(node).visibility !== 'visible') throw new Error(label + ' is missing');
    }
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height,
      sender: header.querySelector('.author').textContent, avatar: avatar.textContent };
  });
  const compare = (actual, expected) => {
    for (const edge of ['x', 'y', 'width', 'height']) {
      assert.ok(Math.abs(actual[edge] - expected[edge]) <= 1, `Bubble ${edge} changed from ${expected[edge]} to ${actual[edge]}`);
    }
    assert.equal(actual.sender, expected.sender);
    assert.equal(actual.avatar, expected.avatar);
  };
  await page.waitForFunction(() => typeof window.advanceFixtureSend === 'function');
  const sending = await geometry(pending);
  assert.equal(sending.sender, 'Mara');
  await page.evaluate(() => window.advanceFixtureSend('sent'));
  await frame.waitForSelector(pending + ' .archive-delivery[data-status="sent"][aria-label="Sent"]', { visible: true });
  assert.equal(await frame.$(pending + ' .archive-pending-clock'), null);
  compare(await geometry(pending), sending);
  await page.evaluate(() => window.advanceFixtureSend('archived'));
  await frame.waitForSelector(archived + ' .archive-delivery[data-status="sent"]', { visible: true });
  await frame.waitForSelector(pending, { hidden: true });
  compare(await geometry(archived), sending);
}

async function checkOpenChat(page, group, subtitle) {
  await waitForState(page, 'Expected visible presence under the chat title', presenceState,
    state => state.text === subtitle && state.visible);
  const frame = await archiveFrame(page);
  await frame.waitForSelector('[data-archive-delivery][data-status="delivered"]');
  if (group) {
    assert.match(await frame.$eval('#messages-panel', node => node.textContent), /The lift works again/);
    return;
  }
  await frame.waitForSelector('[data-archive-delivery][data-status="sent"]');
  await frame.waitForSelector('[data-archive-delivery][data-status="read"]');
  const before = await frame.$eval('.archive-live-divider', divider => ({
    text: divider.textContent,
    older: divider.previousElementSibling?.dataset.archiveMessageId,
    newer: divider.nextElementSibling?.dataset.archiveMessageId
  }));
  assert.deepEqual(before, { text: 'New messages (2)', older: 'fixture-sent', newer: 'fixture-incoming-1' });
}

async function checkLiveShot(page, name) {
  if (name.startsWith('29-') || name.startsWith('39-')) await checkLiveList(page);
  if (/^(29|39)-/.test(name)) {
    const filter = await page.$eval('[role="radiogroup"][aria-label="Chat Type"]', group => {
      const bounds = group.getBoundingClientRect();
      const options = [...group.querySelectorAll('[role="radio"]')].map(button => {
        const range = document.createRange();
        range.selectNodeContents(button);
        const text = range.getBoundingClientRect();
        const box = button.getBoundingClientRect();
        return { label: button.textContent.trim(), fits: text.width > 0 && text.left >= box.left && text.right <= box.right &&
          text.top >= box.top && text.bottom <= box.bottom && box.left >= bounds.left && box.right <= bounds.right };
      });
      return { options, fits: bounds.right <= innerWidth && group.scrollWidth <= group.clientWidth };
    });
    assert.deepEqual(filter.options.map(option => option.label), ['All', 'People', 'Communities', 'Groups', 'Unread', 'Favorites']);
    assert.ok(filter.fits && filter.options.every(option => option.fits), JSON.stringify(filter));
  }
  if (/^(30|31)-/.test(name)) {
    await page.waitForSelector('[role="menu"]', { visible: true });
    const labels = await page.$$eval('[role="menuitem"]', nodes => nodes.map(node => node.textContent.trim()));
    assert.equal(labels.includes('Mark read'), name.startsWith('30-'), 'Only show Mark read for unread chats');
    assert.equal(labels.includes('Mark unread'), name.startsWith('31-'), 'Mark unread is available without a read marker');
  }
  if (/^(32|33)-/.test(name)) {
    const unread = name.startsWith('32-');
    const label = unread ? 'Unread' : 'Favorites';
    await waitForState(page, `Expected ${label} to be selected`, () =>
      document.querySelector('.chat-type-filter [aria-checked="true"]')?.textContent?.trim() ?? null, selected => selected === label);
    const expected = unread ? [anaId, neighbourId, '351910000310@s.whatsapp.net'] : [anaId, '351910000222@s.whatsapp.net'];
    await page.waitForFunction((ids, first) => {
      const actual = [...document.querySelectorAll('.conversation-list [data-chat-id]')].map(node => node.dataset.chatId);
      return actual[0] === first && actual.length === ids.length && ids.every(id => actual.includes(id));
    }, { timeout: checkTimeout }, expected, anaId);
  }
  if (name.startsWith('34-')) {
    await page.waitForFunction(() => [...document.querySelectorAll('[role="option"]')]
      .some(option => option.textContent.includes('Weekend walks')));
    const lists = await page.$$eval('[role="option"]', options => options.map(node => node.textContent.trim()));
    assert.ok(lists.includes('Weekend walks · Mara') && lists.includes('Climbing members · Gil'));
  }
  if (/^(35|36|37|40)-/.test(name)) {
    const group = name.startsWith('37-');
    await checkOpenChat(page, group, group ? 'Bernardo Lima typing…' : name.startsWith('36-') ? 'Typing…' : 'Online');
  }
  if (name.startsWith('38-')) {
    await waitForState(page, 'Expected the chat notification settings drawer with all three switches checked',
      notificationState, state => state.switches.every(control => control.checked === 'true' && control.visible && !control.disabled) &&
        state.dialogs.some(dialog => dialog.includes('Notification Settings') && dialog.includes('Your browser blocked notifications')));
  }
  if (/^(39|40)-/.test(name)) {
    assert.equal(await page.evaluate(() => innerWidth), 412);
    const open = name.startsWith('40-');
    assert.equal(await page.$eval('.conversation-workspace', node => node.classList.contains('has-conversation')), open);
  }
}

function notificationState() {
  return {
    dialogs: [...document.querySelectorAll('[role="dialog"]')].map(node => node.innerText.trim().slice(0, 1000)),
    menus: [...document.querySelectorAll('[role="menuitem"]')].map(node => node.textContent.trim()),
    switches: ['Chat notifications', 'Chat notification sound', 'Hide message preview'].map(label => {
      const node = document.querySelector('[role="switch"][aria-label="' + label + '"]');
      const bounds = node?.getBoundingClientRect();
      return { label, checked: node?.getAttribute('aria-checked') ?? null, role: node?.getAttribute('role') ?? null,
        visible: Boolean(bounds?.width > 0 && bounds.height > 0 && getComputedStyle(node).visibility === 'visible'),
        disabled: node?.matches(':disabled, [aria-disabled=true]') ?? null };
    })
  };
}

function desktopLayout() {
  const bounds = selector => {
    const box = document.querySelector(selector)?.getBoundingClientRect();
    return box ? { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width } : null;
  };
  return {
    sidebar: bounds('[data-workspace-area="adwaita-sidebar"]'),
    content: bounds('.operator-content')
  };
}

async function clickTarget(page, target) {
  if (target.endsWith('[data-chat-row-menu]')) await page.hover(target.replace(' [data-chat-row-menu]', ''));
  if (!target.startsWith('text/') && !target.startsWith('menuitem/')) {
    await page.locator(target).setTimeout(checkTimeout).click();
    return;
  }
  const [kind, label] = target.split('/');
  const element = await page.waitForFunction((kind, label) => {
    const isMenuItem = kind === 'menuitem';
    return [...document.querySelectorAll(isMenuItem ? '[role="menuitem"]' : 'button, a')].find(node => {
      const name = isMenuItem ? node.querySelector('.composer-tools-item > span')?.textContent : node.textContent;
      return name?.trim() === label && !node.matches(':disabled, [aria-disabled=true]') &&
        node.getClientRects().length && getComputedStyle(node).visibility === 'visible';
    });
  }, { timeout: checkTimeout }, kind, label);
  try {
    await element.asElement().click();
  } finally {
    await element.dispose();
  }
}

async function trayFiles(page, kind, entry) {
  await page.evaluate(async (kind, entry) => {
    const transfer = new DataTransfer();
    const colors = [['#99cedd', '#387f6b'], ['#eead76', '#a6544d'], ['#b6b9eb', '#615395']];
    const names = ['Trail.png', 'Lookout.png', 'Valley.png'];
    for (let index = 0; index < (kind === 'three' ? 3 : kind === 'document' ? 0 : 1); index++) {
      const canvas = document.createElement('canvas');
      canvas.width = 480;
      canvas.height = 280;
      const ctx = canvas.getContext('2d');
      if (kind !== 'sticker') {
        ctx.fillStyle = colors[index][0];
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      } else {
        ctx.translate(95, 10);
        ctx.scale(0.58, 0.9);
      }
      ctx.fillStyle = '#fff2bd';
      ctx.beginPath(); ctx.arc(360, 65, 28, 0, 2 * Math.PI); ctx.fill();
      ctx.fillStyle = colors[index][1];
      ctx.beginPath(); ctx.moveTo(0, 255); ctx.lineTo(150, 70 + 15 * index);
      ctx.lineTo(280, 190); ctx.lineTo(385, 115); ctx.lineTo(480, 200);
      ctx.lineTo(480, 280); ctx.lineTo(0, 280); ctx.fill();
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      transfer.items.add(new File([blob], names[index], { type: blob.type }));
    }
    if (kind === 'document' || kind === 'mixed') {
      transfer.items.add(new File(['Saturday trail\nMeet at the station at 09:00.'], 'Walking route.txt', { type: 'text/plain' }));
    }
    const input = document.querySelector('.message-composer input[type="file"]');
    const composer = document.querySelector('.message-composer .composer-editor-input');
    if (entry === 'picker' || entry === 'sticker-picker') {
      if (entry === 'picker' && !input.multiple) throw new Error('The picker must accept multiple files');
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (entry === 'paste') {
      composer.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }));
    } else {
      composer.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
    }
  }, kind, entry);
}

async function checkMediaShot(page, name) {
  if (name.includes('-camera-')) {
    await clickTarget(page, 'button[aria-label="Attachments and tools"]');
    await clickTarget(page, '::-p-aria([name="Camera"][role="menuitem"])');
    if (name.includes('-refused-')) {
      await page.waitForSelector('::-p-text(Allow camera access in your browser settings, then try again.)', { visible: true });
      assert.equal(await page.$('::-p-aria([name="Take photo"][role="button"])'), null);
    } else {
      await page.waitForFunction(() => document.querySelector('video[aria-label="Camera preview"]')?.videoWidth > 0 &&
        [...document.querySelectorAll('button')].some(button => button.textContent.trim() === 'Take photo' && !button.disabled));
    }
    return;
  }
  await page.keyboard.type('Saturday on the ridge');
  const three = name.includes('tray-three');
  const documentShot = name.includes('tray-document');
  const retry = name.includes('tray-retry');
  if (three) {
    await page.evaluate(() => {
      const input = document.querySelector('.message-composer input[type="file"]');
      input.click = () => {};
    });
    await clickTarget(page, 'button[aria-label="Attachments and tools"]');
    await clickTarget(page, '::-p-aria([name="Photo or video"][role="menuitem"])');
  }
  await trayFiles(page, three ? 'three' : documentShot ? 'document' : retry ? 'mixed' : 'photo', three ? 'picker' : documentShot ? 'paste' : 'drop');
  await page.waitForSelector('.composer-media-tray', { visible: true });
  assert.equal(await page.$eval('.composer-media-tray [aria-label="Caption"]', input => input.textContent), 'Saturday on the ridge');
  assert.equal((await page.$$('.composer-tray-thumbnail')).length, three ? 3 : retry ? 2 : 1);
  if (retry) {
    await clickTarget(page, 'button[aria-label="Send 2 items"]');
    const frame = await archiveFrame(page);
    const failed = '[data-archive-pending-status="failed"]';
    await frame.waitForSelector(failed + ' .archive-pending-actions button', { visible: true });
    assert.match(await frame.$eval(failed, node => node.textContent), /The document could not be delivered/);
  }
  if (name.includes('-editor-')) {
    await clickTarget(page, 'button[aria-label="Edit photo"]');
    const selector = 'canvas[aria-label="Photo to edit"]';
    await page.waitForSelector(selector, { visible: true });
    if (name.includes('-draw-')) {
      await clickTarget(page, '::-p-aria([name="Draw"][role="radio"])');
    }
    const handle = await page.$(selector);
    const box = await handle.boundingBox();
    if (name.includes('-crop-') && name.endsWith('-phone')) {
      await handle.focus();
      await page.keyboard.down('Shift');
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.up('Shift');
      await page.keyboard.press('ArrowDown');
    } else {
      await page.mouse.move(box.x + box.width * 0.18, box.y + box.height * 0.27);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.72, { steps: 15 });
      await page.mouse.up();
    }
    if (name.includes('-crop-')) await page.waitForSelector('.composer-photo-crop', { visible: true });
    else assert.equal(await page.$eval('::-p-aria([name="Undo"][role="button"])', button => button.disabled), false);
  }
}

async function checkComposerForm(page, label, expectOverflow = false) {
  const heading = '.composer-content-heading [data-ui="tag"]';
  const fields = '.composer-content-fields';
  const send = 'button[aria-label="Send"].composer-send';
  assert.match(await page.$eval(heading, node => node.textContent), new RegExp(label, 'u'));
  const checkVisible = () => page.evaluate(selectors => selectors.map(selector => {
    const node = document.querySelector(selector);
    if (!node) return false;
    const box = node.getBoundingClientRect();
    const center = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return box.width > 0 && box.height > 0 &&
      box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth &&
      node.contains(center);
  }), [heading, composerInput, send]);
  assert.deepEqual(await checkVisible(), [true, true, true], `${label} header, message box and Send are visible`);
  const { scrollHeight, clientHeight, scrollTop, initialScrollTop } = await page.$eval(fields, node => {
    const initialScrollTop = node.scrollTop;
    node.scrollTop = node.scrollHeight;
    return { scrollHeight: node.scrollHeight, clientHeight: node.clientHeight, scrollTop: node.scrollTop, initialScrollTop };
  });
  if (expectOverflow) assert.ok(scrollHeight > clientHeight, `${label} fields overflow their area`);
  if (scrollHeight > clientHeight) assert.ok(scrollTop > 0, `${label} fields can scroll`);
  assert.deepEqual(await checkVisible(), [true, true, true], `${label} header, message box and Send stay visible after scrolling`);
  await page.$eval(fields, (node, top) => { node.scrollTop = top; }, initialScrollTop);
}

async function checkComposerAddition(page, name) {
  const attachment = async label => {
    await clickTarget(page, 'button[aria-label="Attachments and tools"]');
    await clickTarget(page, `::-p-aria([name="${label}"][role="menuitem"])`);
  };
  if (name.includes('-contacts-')) {
    if (name.includes('-contacts-preview-')) {
      const frame = await archiveFrame(page);
      const message = await frame.waitForFunction(() => [...document.querySelectorAll('.archive-timeline-entry .message')]
        .find(node => node.textContent.includes('I have one from last time')));
      await message.asElement().click({ button: 'right' });
      await message.dispose();
      await clickTarget(page, '::-p-aria([name="Reply"][role="menuitem"])');
      await page.waitForSelector('.composer-reply[aria-label="Reply preview"]', { visible: true });
    }
    await attachment('Contact');
    const contacts = '.composer-contact-row';
    const search = 'input[aria-label="Search contacts"]';
    await page.waitForSelector(contacts, { visible: true });
    assert.ok((await page.$$(contacts)).length < 20);
    await clickTarget(page, `${contacts}:first-child`);
    if (name.includes('-contacts-manual-')) {
      await clickTarget(page, 'text/Enter a number');
      await page.type('input[aria-label="Contact name"]', 'Rui Costa');
      await page.type('input[aria-label="Contact number"]', '+351 910 000 733');
      return;
    }
    await page.type(search, 'tomas');
    await page.waitForFunction(selector => document.querySelector(selector)?.textContent.includes('Tomás'), {}, contacts);
    await clickTarget(page, `${contacts}:first-child`);
    if (name.includes('-contacts-preview-')) {
      await clickTarget(page, 'text/Preview (2)');
      await page.waitForSelector('.composer-contact-preview', { visible: true });
      assert.match(await page.$eval('.composer-contact-preview', node => node.textContent), /Rita.*Tomás/u);
    }
    return;
  }
  if (name.includes('-event-call-')) {
    await attachment('Event');
    await page.click(composerInput);
    await page.keyboard.type('Saturday trail briefing');
    await page.$eval('input[aria-label="Event start"]', input => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '2026-12-19T09:00');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await clickTarget(page, '::-p-aria([name="Video"][role="radio"])');
    await checkComposerForm(page, 'Event', name.includes('-short-'));
    return;
  }
  if (/-composer-(poll|location)-form-/.test(name)) {
    const label = name.includes('-poll-form-') ? 'Poll' : 'Location';
    await attachment(label);
    await page.waitForSelector('.composer-content-fields input', { visible: true });
    if (label === 'Poll') {
      for (let index = 1; index <= 6; index++) {
        await page.type(`input[aria-label="Poll option ${index}"]`, `Option ${index}`);
      }
    }
    await checkComposerForm(page, label, label === 'Poll');
    return;
  }
  if (name.includes('-quick-replies-')) {
    await page.keyboard.type('/');
    await page.waitForSelector('[role="listbox"][aria-label="Quick replies"] [role="option"]', { visible: true });
    return;
  }
  if (/-composer-(stickers|sticker-)/.test(name)) {
    const fromPaperclip = name.endsWith('-sticker-crop-desktop');
    if (!fromPaperclip) {
      await clickTarget(page, 'button[aria-label="Emoji, GIFs and stickers"]');
      await clickTarget(page, '::-p-aria([name="Stickers"][role="radio"])');
      await page.waitForSelector('button[aria-label="Choose recent sticker 1"] img', { visible: true });
      const firstFavourite = 'button[aria-label="Choose favourite sticker 1"] img';
      await page.waitForSelector(firstFavourite, { visible: true });
      await page.waitForFunction(selector => document.querySelector(selector)?.naturalWidth > 0, {}, firstFavourite);
      if (name.includes('-stickers-waiting-')) {
        await page.waitForFunction(() => window.fixtureStickerRateLimited === true);
        await page.waitForSelector('button[aria-label="Choose favourite sticker 2"] [data-ui="spin"]', { visible: true });
        await page.waitForSelector('button[aria-label="Choose favourite sticker 3"] svg.lucide-image-off', { visible: true });
      }
    }
    if (name.includes('-stickers-')) return;
    const checkPreview = async () => {
      await page.waitForSelector('.composer-sticker-preview img', { visible: true });
      assert.equal((await page.$$('.composer-sticker-preview button[aria-label="Remove sticker"]')).length, 1);
      assert.equal((await page.$$('.composer-content-editor')).length, 0);
    };
    if (name.endsWith('-recent') || name.endsWith('-favourite')) {
      const source = name.endsWith('-recent') ? 'recent' : 'favourite';
      await clickTarget(page, `button[aria-label="Choose ${source} sticker 1"]`);
      await checkPreview();
      return;
    }
    await page.evaluate(() => {
      document.querySelector('.message-composer input[type="file"]').click = () => {};
    });
    if (fromPaperclip) {
      await clickTarget(page, 'button[aria-label="Attachments and tools"]');
      await clickTarget(page, '::-p-aria([name="New sticker"][role="menuitem"])');
    } else await clickTarget(page, 'text/New sticker');
    await trayFiles(page, 'sticker', 'sticker-picker');
    await page.waitForSelector('.composer-photo-crop', { visible: true });
    if (name.includes('-sticker-crop-')) return;
    await clickTarget(page, 'text/Preview');
    await page.waitForSelector('canvas[aria-label="Sticker preview"]', { visible: true });
    await clickTarget(page, '::-p-aria([name="White outline"][role="checkbox"])');
    if (name.includes('-sticker-attached-')) {
      await clickTarget(page, 'text/Attach');
      await checkPreview();
    }
  }
}

async function checkComposerShot(page, name) {
  const frame = await archiveFrame(page);
  await page.waitForSelector(composerInput, { visible: true });
  await page.click(composerInput);
  if (/-composer-(contacts-|event-call-|poll-form-|location-form-|stickers-|sticker-|quick-replies-)/.test(name)) return checkComposerAddition(page, name);
  if (/-composer-(tray-|editor-|camera-)/.test(name)) return checkMediaShot(page, name);
  if (name.includes('-picker-')) {
    const search = 'input[aria-label="Search emoji"]';
    const choices = '.emoji-picker button[aria-label^="Insert "]';
    await clickTarget(page, 'button[aria-label="Emoji, GIFs and stickers"]');
    await page.waitForSelector(choices, { visible: true });
    await page.waitForFunction(selector => document.activeElement?.matches(selector), {}, search);
    const count = (await page.$$(choices)).length;
    assert.ok(count > 0 && count < 150, `Unexpected number of rendered emojis: ${count}`);
    if (name.includes('-phone')) {
      const bounds = await page.$eval('.composer-picker-popup', node => {
        const rect = node.getBoundingClientRect();
        return { width: rect.width, left: rect.left, right: rect.right, viewport: innerWidth };
      });
      assert.ok(bounds.width >= bounds.viewport - 20 && bounds.left >= 0 && bounds.right <= bounds.viewport + 1);
    }
    if (name.includes('-picker-open-') && name.endsWith('-desktop')) {
      await page.keyboard.press('ArrowDown');
      await page.waitForFunction(selector => document.activeElement?.matches(selector), {}, choices);
      await page.keyboard.press('ArrowRight');
      const selected = await page.evaluate(() => document.activeElement.textContent);
      await page.keyboard.press('Enter');
      await page.waitForSelector('.composer-picker-popup', { hidden: true });
      await page.waitForFunction(selector => document.activeElement?.matches(selector), {}, composerInput);
      assert.equal(await page.$eval(composerInput, node => node.textContent), selected);
      assert.equal(await page.$eval(composerInput, node => {
        const selection = getSelection();
        if (!selection?.isCollapsed || !node.contains(selection.anchorNode)) return null;
        const prefix = document.createRange();
        prefix.selectNodeContents(node);
        prefix.setEnd(selection.anchorNode, selection.anchorOffset);
        return prefix.toString();
      }), selected);
      await clickTarget(page, 'button[aria-label="Emoji, GIFs and stickers"]');
      await page.waitForSelector(choices, { visible: true });
      await page.waitForFunction(selector => document.activeElement?.matches(selector), {}, search);
      await page.keyboard.press('Escape');
      await page.waitForSelector('.composer-picker-popup', { hidden: true });
      await page.waitForFunction(selector => document.activeElement?.matches(selector), {}, composerInput);
      assert.equal(await page.$eval(composerInput, node => node.textContent), selected);
      const outside = 'input[aria-label="Search in chats"]';
      const chatSearch = 'button[data-ui="directory-search-trigger"]';
      await clickTarget(page, chatSearch);
      await page.waitForSelector(outside, { visible: true });
      await clickTarget(page, 'button[aria-label="Emoji, GIFs and stickers"]');
      await page.waitForFunction(selector => document.activeElement?.matches(selector), {}, search);
      await clickTarget(page, outside);
      await page.waitForSelector('.composer-picker-popup', { hidden: true });
      await page.waitForFunction(selector => document.activeElement?.matches(selector), {}, outside);
      await clickTarget(page, chatSearch);
      await clickTarget(page, 'button[aria-label="Emoji, GIFs and stickers"]');
      await clickTarget(page, '.emoji-picker button[aria-label^="Insert "]');
      await page.waitForSelector(search, { visible: true });
      assert.ok((await page.$eval(composerInput, node => node.textContent)).startsWith(selected));
    }
    if (name.includes('-picker-search-')) {
      await page.type(search, 'polegar para cima');
      await page.waitForSelector('.emoji-picker button[title="thumbs up"]', { visible: true });
      assert.equal(await page.$eval(choices, node => node.title), 'thumbs up');
    }
    if (name.includes('-picker-tone-')) {
      await clickTarget(page, 'button[aria-label="Skin tone"]');
      await clickTarget(page, 'button[aria-label="Medium dark"]');
      await page.type(search, 'thumbs up');
      await page.waitForSelector('button[aria-label="Insert 👍🏾"]', { visible: true });
      await clickTarget(page, 'button[aria-label="Skin tone"]');
      await page.waitForSelector('button[aria-label="Medium dark"][aria-pressed="true"]', { visible: true });
    }
    return;
  }
  if (name.includes('-shortcode-')) {
    await page.keyboard.type('See you :smil');
    await page.waitForSelector('.composer-emoji-menu [role="option"][aria-selected="true"]', { visible: true });
    assert.match(await page.$eval('.composer-emoji-menu [role="option"][aria-selected="true"]', node => node.textContent), /😄/u);
    return;
  }
  if (name.includes('-recorder-')) {
    await clickTarget(page, 'button[aria-label="Record voice message"]');
    await page.waitForSelector('.voice-recorder .voice-level[aria-hidden="true"] span:last-child', { visible: true });
    assert.equal((await page.$$('.voice-level span')).length, 24);
    await page.waitForFunction(() => document.querySelector('.voice-recorder-time')?.textContent === '0:01');
    if (name.includes('-recorder-paused-')) {
      await clickTarget(page, 'button[aria-label="Pause recording"]');
      await clickTarget(page, 'button[aria-label="Play recording"]');
      await page.waitForFunction(() => document.querySelector('.voice-playback input[type="range"]')?.valueAsNumber > 0);
      await page.waitForSelector('button[aria-label="Resume recording"]', { visible: true });
    } else if (name.includes('-recorder-failed-')) {
      const viewOnce = '.voice-recorder button[aria-label="View once"]';
      await clickTarget(page, viewOnce);
      assert.equal(await page.$eval(viewOnce, node => node.getAttribute('aria-pressed')), 'true');
      await clickTarget(page, 'button[aria-label="Send voice message"]');
      const failed = '[data-archive-pending-status="failed"]';
      await frame.waitForSelector(failed + ' .archive-pending-actions button', { visible: true });
      assert.match(await frame.$eval(failed, node => node.textContent), /The voice message could not be delivered/);
    }
    return;
  }
  if (name.includes('link-preview')) {
    await page.keyboard.type('Here is the route https://walks.example/trail-map');
    const preview = '.composer-link-preview[aria-label="Link preview"]';
    await page.waitForSelector(preview + ' button[aria-label="Dismiss link preview"]', { visible: true });
    assert.match(await page.$eval(preview, node => node.textContent), /Saturday trail map.*water stops.*walks\.example/);
    return;
  }
  if (name.includes('edit-mode')) {
    await page.keyboard.press('ArrowUp');
    await page.waitForSelector('.composer-reply[aria-label="Edit message"]', { visible: true });
    await page.waitForFunction(selector => document.activeElement?.matches(selector), {}, composerInput);
    // Escape cancels the edit even before the box has the focus. It must not close the chat.
    await page.evaluate(() => document.activeElement.blur());
    await page.keyboard.press('Escape');
    await page.waitForSelector('.composer-reply[aria-label="Edit message"]', { hidden: true });
    assert.ok(new URL(page.url()).searchParams.get('chatId'));
    await page.waitForFunction(selector => document.activeElement?.matches(selector), {}, composerInput);
    await page.keyboard.press('ArrowUp');
    await page.waitForSelector('.composer-reply[aria-label="Edit message"]', { visible: true });
    await page.waitForFunction(selector => document.activeElement?.matches(selector), {}, composerInput);
    await page.keyboard.press('End');
    await page.keyboard.type(' Bring a map.');
    assert.match(await page.$eval(composerInput, node => node.textContent), /Bring a map\.$/);
    await page.waitForSelector('.composer-reply[aria-label="Edit message"] button[aria-label="Cancel edit"]', { visible: true });
    return;
  }
  if (name.includes('caption-mention')) {
    await page.waitForSelector(composerInput + '[aria-autocomplete="list"]', { visible: true });
    await frame.evaluate(async () => {
      const transfer = new DataTransfer();
      const canvas = document.createElement('canvas');
      canvas.width = 180; canvas.height = 100;
      const context = canvas.getContext('2d');
      context.fillStyle = '#57816c';
      context.fillRect(0, 0, canvas.width, canvas.height);
      const photo = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg'));
      transfer.items.add(new File([photo], 'trail.jpg', { type: 'image/jpeg' }));
      document.querySelector('#messages-panel').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
    });
    await page.waitForSelector('.composer-tray-header ::-p-text(trail.jpg)', { visible: true });
    await page.click(composerInput);
  }
  if (name.includes('drop-overlay')) {
    await page.keyboard.type('Photo from the trail');
    await frame.evaluate(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(['fixture'], 'trail.jpg', { type: 'image/jpeg' }));
      document.querySelector('#messages-panel').dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer }));
    });
    await page.waitForSelector('.composer-drop-overlay[role="status"]', { visible: true });
    return;
  }
  await page.keyboard.type(name.includes('-mentions-') ? '@' : '@Rit');
  await page.waitForSelector('.composer-mention-menu [role="option"][aria-selected="true"]', { visible: true });
  if (name.includes('-mentions-')) {
    assert.equal(await page.$eval(composerInput, node => node.getAttribute('aria-activedescendant')), 'chat-composer-mentions-0');
    return;
  }
  await page.keyboard.press('Enter');
  await page.waitForSelector('.composer-editor-input .composer-mention', { visible: true });
  assert.equal(await page.$eval('.composer-mention', node => node.textContent), '@Rita Alves');
  await page.keyboard.type('Meet at *nine* by the station');
  await page.waitForSelector('.composer-editor-input [style*="font-weight"]', { visible: true });
  if (name.includes('selection-toolbar')) {
    await page.keyboard.down('Shift');
    for (let i = 0; i < 'station'.length; i++) await page.keyboard.press('ArrowLeft');
    await page.keyboard.up('Shift');
    await page.waitForSelector('.composer-selection-toolbar [role="toolbar"]', { visible: true });
  }
}

async function checkMessageActions(page, state) {
  const ui = name => `[data-ui="${name}"]`;
  const message = id => `[data-archive-message-id="phase-${id}"]`;
  const wait = selector => page.waitForSelector(selector, { visible: true });
  const button = name => `::-p-aria([name="${name}"][role="button"])`;
  const entry = name => `::-p-aria([name="${name}"][role="menuitem"])`;
  const action = async name => {
    await page.waitForSelector(entry(name), { visible: true });
    await page.click(entry(name));
  };
  if (state === 'starred-crew') {
    await clickTarget(page, button('Chat list menu'));
    await action('Starred messages');
    await wait(ui('starred-messages'));
    await clickTarget(page, button('Load more'));
    await page.waitForFunction(() => document.querySelector('[data-ui="starred-messages"]')?.textContent.includes('Document'));
    return;
  }
  const frame = await archiveFrame(page);
  await frame.waitForSelector('html.archive-hosted-controls');
  // Headless Chrome always reports no mouse. Desktop shots have one, so they drop the touch-only rules.
  if (page.viewport().width >= 768) {
    await frame.evaluate(() => {
      for (const sheet of document.styleSheets) {
        for (let i = sheet.cssRules.length - 1; i >= 0; i--) {
          const { conditionText } = sheet.cssRules[i];
          if (conditionText?.replace(/\s/g, '') === '(hover:none)') sheet.deleteRule(i);
        }
      }
    });
  }
  if (state === 'read-only') {
    await frame.waitForSelector(message('poll'));
    assert.equal(await frame.$('.archive-react-button, .archive-select-message, .archive-poll-submit, [data-archive-marks]'), null);
    return;
  }
  const menu = async (id, name) => {
    const trigger = message(id) + ' .message-menu-button';
    await frame.waitForSelector(trigger);
    await frame.click(trigger);
    await action(name);
  };
  const react = async (viaMenu = false) => {
    // Touch screens react through the message menu.
    if (viaMenu || page.viewport().width < 768) await menu('react', 'React');
    else await frame.click(message('react') + ' .archive-react-button');
    await wait(ui('message-reaction-bar'));
    await page.waitForSelector('button[aria-label="React ❤️"]:not([disabled])', { visible: true });
  };
  const select = id => menu(id, 'Select');
  const selectMore = async id => {
    await frame.waitForSelector(message(id) + ' .archive-select-message');
    await frame.click(message(id) + ' .archive-select-message');
  };
  const activeSelection = async text => {
    await wait(ui('message-selection'));
    await page.waitForFunction(value => document.querySelector('[data-ui="message-selection"] [aria-disabled="false"]')?.textContent &&
      document.querySelector('[data-ui="message-selection"]')?.textContent.includes(value), {}, text);
  };
  if (state === 'reaction' || state === 'emoji' || state === 'reaction-rollback') {
    await react(state === 'emoji');
    assert.equal(await page.$eval('button[aria-label="Remove reaction 👍"]', node => node.getAttribute('aria-pressed')), 'true');
    if (state === 'emoji') {
      await clickTarget(page, button('More reactions'));
      await page.waitForSelector('input[aria-label="Search emoji"]', { visible: true });
    }
    if (state === 'reaction-rollback') {
      await clickTarget(page, button('React ❤️'));
      await frame.waitForSelector(message('react') + ' button.reaction[aria-label*="❤️"]');
      await frame.waitForFunction(selector => !document.querySelector(selector + ' button.reaction[aria-label*="❤️"]') &&
        Boolean(document.querySelector(selector + ' button.reaction[aria-label*="👍"][aria-label*="your reaction"]')), {}, message('react'));
    }
    return;
  }
  if (state === 'reactors') {
    await frame.click(message('react') + ' button.reaction');
    await wait(ui('message-reactors'));
    assert.match(await page.$eval(ui('message-reactors'), node => node.textContent), /Rita Alves.*Mara/s);
    return;
  }
  if (state.startsWith('selection')) {
    await select(state === 'selection-media' ? 'media' : 'starred');
    if (state === 'selection') await selectMore('react');
    await activeSelection(state === 'selection' ? '2 selected' : '1 selected');
    const enabled = state === 'selection-unstar' ? 'Unstar' : state === 'selection-media' ? 'Download' : 'Star';
    await wait(`${ui('message-selection')} [aria-label="${enabled}"][aria-disabled="false"]`);
    if (state === 'selection') await wait(`${ui('message-selection')} [aria-label^="Download:"][aria-disabled="true"]`);
    return;
  }
  if (state === 'delete-confirm' || state === 'delete-local' || state === 'delete-result') {
    await select('delete');
    if (state === 'delete-local') await selectMore('react');
    await activeSelection(state === 'delete-local' ? '2 selected' : '1 selected');
    await clickTarget(page, button('Delete'));
    await page.waitForFunction(() => [...document.querySelectorAll('[data-ui="modal"]')].some(dialog => dialog.textContent.includes('Delete messages?')));
    assert.equal((await page.$$('[data-ui="modal"] [role="radiogroup"]')).length, state === 'delete-local' ? 0 : 1);
    if (state === 'delete-result') {
      await clickTarget(page, button('Delete'));
      await frame.waitForSelector(message('delete') + '[data-archive-deleted]');
      await page.waitForFunction(() => !document.querySelector('[data-ui="message-work"]') &&
        [...document.querySelectorAll('[data-ui="toast"]')].some(toast => toast.textContent.includes('Deleted.')) &&
        !document.querySelector('[data-ui="message-selection"]'));
    }
    return;
  }
  if (state.startsWith('forward')) {
    if (state === 'forward') {
      await select('react');
      await selectMore('starred');
      await activeSelection('2 selected');
      await clickTarget(page, button('Forward'));
    } else await menu('react', 'Forward');
    await wait(ui('forward-choices'));
    const candidates = ui('forward-choices') + ' .message-action-list-row';
    await wait(candidates);
    if (state === 'forward-limit') {
      for (let i = 0; i < 5; i++) await page.click(`${candidates}:not([aria-pressed="true"]):not([disabled])`);
      await page.waitForFunction(() => document.querySelector('[data-ui="forward-choices"]')?.textContent.includes('5 / 5'));
      assert.ok(await page.$(candidates + '[disabled]'));
    } else if (state === 'forward') {
      await page.type('input[aria-label="Search chats"]', 'Carla');
      await page.waitForFunction(() => [...document.querySelectorAll('.message-action-list-row')].every(row => row.textContent.includes('Carla')) &&
        !!document.querySelector('.message-action-list-row'));
      await page.click(candidates);
    } else {
      await page.click(candidates);
      await page.click(candidates + ':not([aria-pressed="true"])');
      await clickTarget(page, button('Send'));
      await wait(ui('message-work'));
      if (state === 'forward-stop') await clickTarget(page, button('Stop'));
      if (state === 'forward-stop' || state === 'forward-result') {
        await page.waitForFunction(expected => document.querySelector('[data-ui="message-work"] [role="status"]')?.textContent.includes(expected),
          {}, state === 'forward-stop' ? '1 stopped' : '1 failed');
      }
    }
    return;
  }
  if (state === 'pinned') {
    await wait(ui('pinned-message-banner'));
    await clickTarget(page, button('Pinned message: Wear walking shoes.'));
    await wait('button[aria-label="Pinned message: Bring a spare map."]');
    await clickTarget(page, button('Pinned message menu'));
    await page.waitForSelector(entry('Unpin'), { visible: true });
    return;
  }
  if (state === 'starred-chat') {
    await clickTarget(page, button('Chat tools'));
    await action('Starred messages');
    await wait(ui('starred-messages'));
    assert.ok(await page.$(ui('starred-messages') + ' button[aria-label^="Unstar "]'));
    return;
  }
  if (state === 'vote' || state === 'vote-failed') {
    await frame.click(message('poll') + ' input[value="north"]');
    await frame.waitForSelector(message('poll') + ' .archive-poll-submit:not([hidden])');
    if (state === 'vote-failed') {
      await frame.click(message('poll') + ' .archive-poll-submit');
      await frame.waitForFunction(selector => !document.querySelector(selector + ' input:checked') &&
        Boolean(document.querySelector(selector + ' .archive-poll-submit[hidden]')), {}, message('poll'));
    }
    return;
  }
  if (state !== 'unread-actions') return;
  await frame.waitForSelector('.archive-live-divider[role="separator"]');
  await frame.evaluate(() => { window.phaseFrame = true; });
  // Position on screen. The pinned bar moves the frame down, and the transcript scrolls by the same amount.
  const snapshot = async () => {
    const state = await frame.evaluate(() => ({ url: location.href, scroll: scrollY, same: window.phaseFrame,
      newest: document.documentElement.scrollHeight - innerHeight - scrollY < 3 }));
    const top = await page.$eval('.conversation-history iframe', node => node.getBoundingClientRect().top);
    return { ...state, scroll: state.scroll - top, top };
  };
  const preserve = async (before, step) => {
    const after = await snapshot();
    const max = await frame.evaluate(() => document.documentElement.scrollHeight - innerHeight);
    assert.ok(after.same && after.url === before.url, 'The same transcript document should stay mounted');
    // A chat at its newest message stays there when a row grows.
    if (before.newest && after.newest) return;
    assert.ok(Math.abs(after.scroll - Math.min(before.scroll, Math.max(0, max) - after.top)) < 3, `Scroll moved from ${before.scroll} to ${after.scroll} after ${step}`);
  };
  const nearNewest = async id => {
    await frame.$eval(message(id), row => row.scrollIntoView({ block: 'center' }));
  };
  await nearNewest('pin');
  let before = await snapshot();
  await menu('pin', 'Star');
  await frame.waitForSelector(message('pin') + ' [data-archive-star]:not([hidden])');
  await preserve(before, 'starring');

  await nearNewest('react');
  before = await snapshot();
  await react();
  await clickTarget(page, button('React ❤️'));
  await frame.waitForSelector(message('react') + ' button.reaction[aria-label*="❤️"]');
  await preserve(before, 'reacting');

  await nearNewest('edit');
  before = await snapshot();
  await menu('edit', 'Edit message');
  const editor = await page.waitForSelector('.composer-editor [role="textbox"]', { visible: true });
  await editor.press('End');
  await editor.type(' At the station.');
  await clickTarget(page, button('Send'));
  await frame.waitForFunction(selector => document.querySelector(selector)?.textContent.includes('At the station.'), {}, message('edit'));
  await preserve(before, 'editing');
  await editor.dispose();

  await nearNewest('pin');
  before = await snapshot();
  await menu('pin', 'Pin');
  await clickTarget(page, button('OK'));
  await wait(ui('pinned-message-banner'));
  await frame.waitForSelector(message('pin') + ' [data-archive-pin]:not([hidden])');
  await preserve(before, 'pinning');

  await nearNewest('delete');
  before = await snapshot();
  await menu('delete', 'Delete');
  await clickTarget(page, button('Delete'));
  await frame.waitForSelector(message('delete') + '[data-archive-deleted]');
  await preserve(before, 'deleting');
  await page.waitForFunction(() => !document.querySelector('[data-ui="message-work"]'));

  await nearNewest('poll');
  before = await snapshot();
  await frame.click(message('poll') + ' input[value="north"]');
  await frame.click(message('poll') + ' .archive-poll-submit');
  await frame.waitForSelector(message('poll') + ' input[value="north"]:checked');
  await frame.waitForSelector(message('poll') + ' .archive-poll-clear:not([hidden])');
  const vote = await page.evaluate(() => window.fixtureMessageActions.find(item => item.action === 'vote'));
  assert.deepEqual(vote.options, ['North trail']);
  await preserve(before, 'voting');
}

async function checkHeaderShot(page, state) {
  const button = name => `::-p-aria([name="${name}"][role="button"])`;
  const item = name => `::-p-aria([name="${name}"][role="menuitem"])`;
  const visible = selector => page.waitForSelector(selector, { visible: true });
  const click = selector => clickTarget(page, selector);
  const menu = async () => { await click(button('Chat tools')); };
  const settings = '#panel-settings';
  const desktop = page.viewport().width >= 1340;
  const checkRightPanel = async selector => {
    await visible(composerInput);
    await page.waitForFunction(target => {
      const chat = document.querySelector('#panel-chat')?.getBoundingClientRect();
      const panel = document.querySelector(target)?.closest('.conversation-settings-panel')?.getBoundingClientRect();
      return chat?.width > 0 && panel?.width > 0 && chat.right <= panel.left + 1 && panel.right <= innerWidth + 1;
    }, {}, selector);
  };
  const submenu = name => desktop ? item(name) : `::-p-text(${name})`;
  if (state === 'settings' || state === 'settings-plugin') {
    if (state === 'settings-plugin') {
      await visible('.whatsapp-info-detail-header h2');
      await click(button('Back to Settings'));
      await visible('.whatsapp-info-row[data-info-page="bots"]');
      await click(button('Close settings'));
    }
    const frame = await archiveFrame(page);
    await frame.evaluate(() => { window.fixtureSameFrame = true; });
    await click(composerInput);
    await page.keyboard.type('Keep this draft.');
    await click(button('Settings'));
    await visible(settings);
    await page.waitForFunction(wide => {
      const chat = document.querySelector('#panel-chat');
      return Boolean(chat.getClientRects().length) === wide;
    }, {}, desktop);
    if (desktop) {
      await checkRightPanel(settings);
      await click(composerInput);
      await page.keyboard.type(' Still editable.');
      assert.equal(await (await archiveFrame(page)).evaluate(() => window.fixtureSameFrame), true);
    }
    await page.focus('button[aria-label="Close settings"]');
    await page.keyboard.press('Escape');
    await page.waitForSelector(settings, { hidden: true });
    assert.equal(await (await archiveFrame(page)).evaluate(() => window.fixtureSameFrame), true);
    assert.equal(await page.$eval(composerInput, node => node.textContent), desktop ? 'Keep this draft. Still editable.' : 'Keep this draft.');
    assert.ok(!(await page.evaluate(() => window.fixtureHeaderRequests)).some(operation => operation.kind === 'read'));
    await click(button('Settings'));
    await visible(settings);
    if (state === 'settings-plugin') {
      await click('button[data-info-page="plugin-official.event-manager-events"]');
      await visible('.whatsapp-info-detail-header h2');
      await visible(button('Back to Settings'));
    }
    return;
  }
  if (state === 'crew-search' || state === 'short-search') {
    const results = '[data-ui="crew-message-results"]';
    await visible(results + ' mark');
    assert.match(await page.$eval(results, node => node.textContent), /Saturday walks.*Tomás.*Route map/s);
    if (state === 'short-search') {
      assert.match(await page.$eval(results, node => node.textContent), /recently archived/);
      assert.equal(await page.$(button('Load more messages')), null);
      return;
    }
    await click(button('Load more messages'));
    await page.waitForFunction(() => document.querySelectorAll('[data-ui="crew-message-results"] li').length === 2);
    return;
  }
  if (state === 'community') {
    await visible(button('Search groups'));
    assert.equal(await page.$('.conversation-adwaita-header [aria-label="Media and documents"]'), null);
    await menu();
    for (const label of ['Community info', 'Manage groups', 'Refresh groups']) await visible(item(label));
    for (const label of ['History', 'Create group', 'Invite via link', 'Export conversation', 'Select messages']) assert.equal(await page.$(item(label)), null);
    await page.keyboard.press('Escape');
    await click(button('Search groups'));
    await visible('input[aria-label="Search groups"]');
    await page.type('input[aria-label="Search groups"]', 'saturday');
    await page.waitForFunction(() => {
      const links = document.querySelectorAll('#panel-chat .community-chat-link');
      return links.length === 1 && links[0].textContent.includes('Saturday walks');
    });
    return;
  }
  await visible(button('Search this chat'));
  await visible(button('Media and documents'));
  await visible(button('Settings'));
  await visible('.conversation-tools-slot button');
  assert.equal(await page.$('.conversation-main .archive-adwaita-switcher'), null);
  if (state === 'private-menu' || state === 'unblock') {
    await menu();
    const unblock = state === 'unblock';
    for (const label of ['Contact info', unblock ? 'Mark unread' : 'Mark read']) await visible(item(label));
    await visible(unblock ? item('Unmute') : submenu('Mute notifications'));
    for (const label of ['Group info', 'Exit group', 'Block contact', 'Unblock contact', 'Report to WhatsApp',
      unblock ? 'Mute notifications' : 'Unmute', unblock ? 'Mark read' : 'Mark unread']) assert.equal(await page.$(item(label)), null);
    return;
  }
  if (state === 'history') {
    await menu();
    await click(submenu('History'));
    await visible(submenu('Message order'));
    await visible(item('Jump to page'));
    await visible(item('Next page'));
    return;
  }
  if (state === 'media-link') {
    const gallery = await visible('[data-ui="conversation-gallery"] iframe');
    const media = await gallery.contentFrame();
    await media.waitForSelector('.media-conversation-link', { visible: true });
    await media.click('.media-conversation-link');
    await visible(composerInput);
    if (!desktop) {
      await page.waitForFunction(() => new URLSearchParams(location.search).get('focusMessage') === 'phase-media');
      assert.equal(await page.$('[data-ui="conversation-gallery"]'), null);
    }
    await click(button('Settings'));
    await visible(settings);
    assert.equal(await page.$('[data-ui="conversation-gallery"]'), null);
    await click(button('Search this chat'));
    await visible('input[aria-label="Search this chat"]');
    await page.waitForSelector(settings, { hidden: true });
    return;
  }
  if (state === 'contact') {
    await click('.conversation-avatar');
    await visible('.whatsapp-info-row[data-info-page="contact"]');
    await visible('#panel-settings a[href*="nativePanel=report"]');
    return;
  }
  if (state === 'announcements') {
    await click('.conversation-name');
    await visible(settings);
    await visible('.whatsapp-info-row[data-info-page="announcements"]');
    assert.equal(await page.$('#panel-settings ::-p-text(Exit group)'), null);
    return;
  }
  const frame = await archiveFrame(page);
  if (state === 'report') {
    const message = '[data-archive-message-id="phase-react"]';
    await frame.waitForSelector(message);
    if (desktop) {
      await frame.evaluate(() => {
        for (const sheet of document.styleSheets) {
          for (let i = sheet.cssRules.length - 1; i >= 0; i--) {
            const { conditionText } = sheet.cssRules[i];
            if (conditionText?.replace(/\s/g, '') === '(hover:none)') sheet.deleteRule(i);
          }
        }
      });
      await frame.hover(message + ' .message');
    }
    await frame.click(message + ' .message-menu-button');
    await click(item('Report to admins'));
    await visible('[role="alertdialog"]');
    assert.match(await page.$eval('[role="alertdialog"]', node => node.textContent), /selected message for the group admins/);
    return;
  }
  if (state !== 'media' && state !== 'chat-search') await menu();
  if (state === 'mute-durations') {
    await click(submenu('Mute notifications'));
    for (const label of ['8 hours', '1 week', 'Always']) await visible(item(label));
    assert.equal(await page.$(item('Unmute')), null);
    return;
  }
  if (state === 'group-menu' || state === 'limited-group') {
    for (const label of ['Group info', 'Starred messages', 'Select messages', 'Export conversation',
      'Archive · All bots', 'Pin chat · All bots', 'Mark unread · All bots']) await visible(item(label));
    await visible(submenu('History'));
    for (const label of ['Contact info', 'Block contact', 'Report to WhatsApp', 'Clear chat', 'Delete chat',
      'Exit group', 'Search this chat', 'Media and documents', 'Disappearing messages']) {
      assert.equal(await page.$(item(label)), null);
    }
    return;
  }
  if (state === 'labels') {
    await visible('.conversation-adwaita-title [data-ui="business-labels"]');
    if (desktop) await visible('.conversation-list [data-ui="business-labels"]');
    await click(item('Business labels'));
    await visible('::-p-aria([name="Paid"][role="checkbox"])');
    return;
  }
  if (state === 'media') {
    await frame.evaluate(() => { window.fixtureSameFrame = true; });
    await click(composerInput);
    await page.keyboard.type('Keep this draft.');
    await click(button('Media and documents'));
    const gallery = await visible('[data-ui="conversation-gallery"] iframe');
    const media = await gallery.contentFrame();
    await media.waitForFunction(() => document.body.innerText.includes('route-map.pdf'));
    assert.equal(await frame.evaluate(() => window.fixtureSameFrame), true);
    if (desktop) {
      const viewport = page.viewport();
      const panel = '[data-ui="conversation-gallery"]';
      await checkRightPanel(panel);
      await page.setViewport({ ...viewport, width: 1339 });
      await page.waitForSelector('#panel-chat', { hidden: true });
      await visible(panel);
      await page.setViewport({ ...viewport, width: 1340 });
      await checkRightPanel(panel);
      await page.setViewport(viewport);
      await click(button('Expand media'));
      await page.waitForSelector('#panel-chat', { hidden: true });
      await click(button('Restore panel'));
      await checkRightPanel(panel);
      assert.equal(await gallery.contentFrame(), media);
    }
    await click(button('Close media'));
    await visible(composerInput);
    assert.equal(await page.$eval(composerInput, node => node.textContent), 'Keep this draft.');
    assert.equal(await frame.evaluate(() => window.fixtureSameFrame), true);
    await click(button('Media and documents'));
    await visible('[data-ui="conversation-gallery"] iframe');
    return;
  }
  await click(button('Search this chat'));
  const search = 'input[aria-label="Search this chat"]';
  await visible(search);
  if (desktop) await checkRightPanel(search);
  await page.type(search, 'slow');
  await page.waitForFunction(() => window.fixtureSearchRequests.some(entry => entry.query === 'slow'));
  await page.click(search, { clickCount: 3 });
  await page.type(search, 'meet');
  await page.waitForFunction(() => document.querySelector('[data-ui="search-this-chat"]').textContent.includes('1 / 2'));
  assert.ok(await page.evaluate(() => window.fixtureSearchRequests.every(entry => entry.chatId === 'walk-sat@g.us')));
  assert.deepEqual(await page.evaluate(() => window.fixtureSearchAborts), ['slow']);
  if (!desktop) {
    await click('.search-this-chat .chat-search-hit');
    await page.waitForFunction(() => new URLSearchParams(location.search).get('focusMessage') === 'phase-edit'
      && !document.querySelector('[data-ui="search-this-chat"]'));
    await visible(composerInput);
    return;
  }
  await click(button('Next hit'));
  await page.waitForFunction(() => document.querySelector('[data-ui="search-this-chat"]').textContent.includes('2 / 2'));
}

async function checkShot(page, name, click) {
  const headerState = /^\d+-header-(.+)-(?:desktop|phone)$/.exec(name);
  if (headerState) return checkHeaderShot(page, headerState[1]);
  const messageState = /^\d+-message-actions-(.+)-(?:desktop|phone)$/.exec(name);
  if (messageState) return checkMessageActions(page, messageState[1]);
  if (name.startsWith('06b-community-')) {
    const profile = name.includes('-profile-');
    const selector = profile ? '.whatsapp-info-editors .native-control-heading' : '.chat-panel-list .schema-preference-editor';
    await page.waitForSelector(selector, { visible: true });
    await page.evaluate(() => document.fonts.ready);
    const layout = await page.evaluate(profile => {
      const row = profile ? document.querySelectorAll('.whatsapp-info-editors .native-control-heading')[1]
        : document.querySelector('.chat-panel-list .schema-preference-editor').closest('[data-ui="preference-row"]');
      const label = profile ? row.firstElementChild : row.querySelector('.preference-copy');
      const editor = profile ? row.lastElementChild : row.querySelector('.schema-preference-editor');
      row.scrollIntoView({ block: 'center', behavior: 'instant' });
      const bounds = row.getBoundingClientRect(), copy = label.getBoundingClientRect(), value = editor.getBoundingClientRect();
      return { overflow: row.scrollWidth - row.clientWidth, width: bounds.width, copy: copy.width, editor: value.width,
        below: value.top >= copy.bottom - 1, inside: value.left >= bounds.left - 1 && value.right <= bounds.right + 1,
        text: editor.textContent };
    }, profile);
    assert.ok(layout.overflow <= 1 && layout.inside, 'The setting must fit its card');
    assert.ok(layout.below, 'Long values and group pickers need a separate line in the sidebar');
    if (profile) {
      assert.ok(layout.text.includes('/AbCdEF0123456789-long_InviteCode'), 'Keep the original invite link');
    } else {
      assert.ok(layout.text.includes('Saturday walks'), 'Show the selected group');
      assert.ok(layout.copy >= layout.width * 0.8 && layout.editor >= layout.width * 0.8, 'Give help and picker the full row');
    }
  }
  if (name === '04-settings-group' || name === '06-settings-community') {
    await page.waitForSelector('.whatsapp-info-row[data-info-page="bots"]', { visible: true });
    const settingsPages = await page.$$eval('.whatsapp-info-row[data-info-page]', rows => rows.map(row => row.dataset.infoPage));
    assert.ok(!settingsPages.includes('community') && !settingsPages.includes('fixture'));
    if (name === '06-settings-community') {
      assert.ok(settingsPages.includes('groups'));
      assert.ok(!settingsPages.includes('chat-settings'));
    } else {
      assert.ok(settingsPages.includes('chat-settings'));
    }
  }
  if (name === '12-old-communities-link') {
    await page.waitForSelector('.whatsapp-info-detail-header h2', { visible: true });
    assert.equal(await page.$eval('.whatsapp-info-detail-header h2', heading => heading.textContent), 'Groups');
  }
  if (name === '26-members-desktop' || name === '27-members-phone') await checkMembers(page);
  if (name === '28b-serving-photo') {
    const field = '[aria-label="Serving bot"]';
    await page.locator('[aria-label="Filters"]').click();
    for (const [name, search] of [['Mara', ''], ['Gil', 'Gi']]) {
      await page.locator(field).click();
      if (search) await page.keyboard.type(search);
      if (search) assert.equal(await page.$eval(field, input => input.value), search);
      await page.locator('[role="option"] ::-p-text(' + name + ')').click();
      await page.keyboard.press('Tab');
      await page.waitForFunction((field, name) => {
        const input = document.querySelector(field);
        const selected = input?.parentElement.querySelector('[data-ui="select-selection"]');
        return input?.value === '' && selected?.textContent.includes(name) && selected.querySelector('img')?.naturalWidth;
      }, { timeout: 3500 }, field, name);
    }
    await page.focus(field);
    await page.keyboard.type('Mar');
    assert.equal(await page.$eval(field, input => input.value), 'Mar');
    await page.keyboard.press('Escape');
    await page.waitForFunction(field => {
      const selected = document.querySelector(field)?.parentElement.querySelector('[data-ui="select-selection"]');
      return selected?.textContent.includes('Gil') && selected.querySelector('img')?.naturalWidth;
    }, {}, field);
    await page.locator(field).click();
    await page.locator('[role="option"] ::-p-text(All bots)').click();
    await page.waitForSelector('[aria-label="Filters"]', { visible: true });
  }
  if (name === '28-profile-usage') await checkProfileUsage(page);
  for (const target of click ?? []) await clickTarget(page, target);
  if (name.startsWith('02b-')) {
    await page.waitForSelector('.chat-inbox-filter img');
    const labels = await page.$$eval('.chat-inbox-filter .operator-identity-label > span:last-child', nodes =>
      nodes.map(node => [node.textContent, node.scrollWidth <= node.clientWidth, node.clientHeight < 28]));
    assert.deepEqual(labels, [['All crew', true, true], ['Magnélson', true, true], ['Giz.ela', true, true]]);
  }
  if (name.startsWith('02-')) {
    await page.waitForSelector('.composer-sender-menu img');
    assert.equal((await page.$$('.composer-sender-menu .operator-account-avatar')).length, 1);
    const frame = await archiveFrame(page);
    await frame.waitForSelector('[data-archive-delivery="fixture-walk-3"][data-status="read"]');
  }
  if (/^(01|13)-/.test(name)) await page.waitForSelector('[aria-label="Inbox"] .operator-account-avatar img', { visible: true });
  if (name.startsWith('03-')) await page.waitForSelector('[role="group"][aria-label="Switch Crew"] .operator-crew-avatar .operator-account-avatar:nth-child(2)', { visible: true });
  if (name.startsWith('10-')) await page.waitForSelector('.page-context button[aria-label="Switch Bot, Gil"]', { visible: true });
  if (/^(05|07)-/.test(name)) await page.waitForSelector('input[aria-label="Profile name"]', { visible: true });
  if (name.startsWith('16-')) await page.waitForSelector('.plugin-tool-form', { visible: true });
  if (name.startsWith('17-')) await page.waitForSelector('.plugin-tool-result', { visible: true });
  if (name.startsWith('18-')) await page.waitForFunction(() => document.querySelector('.composer-editor-input[aria-label="Message"]')?.textContent.includes('Forecast for Sintra'));
  if (name.startsWith('24b-')) {
    const field = '[aria-label="Filter accounts by crew"]';
    await page.waitForSelector(field + ' img');
    const groups = '.account-directory-group';
    assert.deepEqual(await page.$$eval(groups, sections => sections.map(section =>
      [section.querySelector('h3').textContent, section.querySelectorAll('.operator-account-avatar').length])),
      [['Mara + Gil', 2], ['Solo bots', 1]]);
    await page.locator(field).click();
    await page.locator('[role="option"] ::-p-text(Solo bots)').click();
    await page.waitForFunction(groups => document.querySelectorAll(groups).length === 1 &&
      document.querySelector(groups).textContent.includes('Helpdesk'), {}, groups);
    await page.locator(field).click();
    await page.locator('[role="option"] ::-p-text(All accounts)').click();
    await page.waitForFunction(groups => document.querySelectorAll(groups).length === 2, {}, groups);
  }
  if (name.startsWith('25-')) {
    await page.locator('.page-context .operator-context-switcher').click();
    await page.waitForSelector('.bot-choice-group h3 .operator-crew-avatar', { visible: true });
    await page.type('.context-picker-panel input', 'Gil');
    await page.waitForFunction(() => document.querySelectorAll('.bot-choice-group').length === 1 &&
      document.querySelector('.bot-choice-group h3')?.textContent.includes('Mara'));
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    await page.waitForSelector('.bot-choice-group[aria-label="Solo bots"]');
  }
  if (/^(22|23)-/.test(name)) {
    const full = name.startsWith('22-');
    const selector = full ? '.page-context .operator-context-switcher' : '.remote-window-target';
    await page.locator(selector).click();
    await page.waitForSelector('.context-choice', { visible: true });
    await page.evaluate(() => {
      const gil = Array.from(document.querySelectorAll('.context-choice')).find(b => b.querySelector('strong')?.textContent === 'Gil');
      if (!gil) throw Error('Missing Gil in the local picker');
      const crew = gil.closest('.bot-choice-group');
      const solo = document.querySelector('.bot-choice-group[aria-label="Solo bots"]');
      if (!crew?.textContent.includes('Mara') || crew.querySelectorAll('.context-choice').length !== 2 ||
          !solo?.textContent.includes('Helpdesk') || solo.contains(gil)) throw Error('Incorrect crew membership in the bot picker');
      gil.click();
    });
    if (full) {
      await page.waitForSelector('.page-context [aria-label="Switch Bot, Gil"]');
      await page.locator('.native-ui-back button').click();
    }
    await page.waitForSelector('.remote-window-target[aria-label="Switch Remote Bot, Gil"]');
    await page.waitForFunction(() => location.pathname === '/chats' && new URLSearchParams(location.search).get('runtimeBindingId') === 'mara');
  }
  if (name.startsWith('23-')) await page.waitForSelector('[role="dialog"][aria-label="WhatsApp Remote"]', { visible: true });
  if (/^(29|3[0-9]|40)-/.test(name)) await checkLiveShot(page, name);
  if (name.includes('-pending-')) {
    const frame = await archiveFrame(page);
    await frame.waitForSelector('[data-archive-message-id="fixture-walk-3"] .message', { visible: true });
    await page.waitForSelector(composerInput, { visible: true });
    await page.click(composerInput);
    await page.keyboard.type('I will bring the *spare map*.');
    await page.keyboard.press('Enter');
    await page.waitForFunction(selector => document.querySelector(selector)?.textContent === '', {}, composerInput);
    const state = name.includes('-failed-') ? 'failed' : 'pending';
    const bubble = `[data-archive-pending-status="${state}"]`;
    await frame.waitForSelector(bubble, { visible: true });
    assert.match(await frame.$eval(bubble + ' .body', node => node.textContent), /I will bring the spare map/);
    if (state === 'failed') {
      assert.match(await frame.$eval(bubble, node => node.textContent), /WhatsApp refused the message/);
      assert.deepEqual(await frame.$$eval(bubble + ' .archive-pending-actions button', nodes => nodes.map(node => node.textContent)), ['Retry', 'Dismiss']);
    } else {
      await frame.waitForSelector(bubble + ' .archive-pending-clock', { visible: true });
      if (name.includes('-restarting-')) await frame.waitForFunction(selector =>
        document.querySelector(selector)?.textContent === 'Waiting for the bot to restart', {}, bubble + ' .archive-pending-wait');
    }
  }
  if (name.includes('-composer-message-menu-')) {
    await checkMessageMenuShot(page, name);
  } else if (composerStates.some(state => name.includes(`-composer-${state}-`)) || /-composer-(poll|location)-form-/.test(name)) {
    await checkComposerShot(page, name);
  }
}

async function runShot(browser, origin, [name, url, width, height, click]) {
  const failures = [];
  const consoleErrors = [];
  let page;
  try {
    page = await browser.newPage();
    page.setDefaultTimeout(checkTimeout);
    page.on('pageerror', error => failures.push(process.env.SHOTS_DEV ? error.stack ?? error.message : error.message));
    page.on('console', message => {
      const text = message.text();
      if (text !== 'Permissions policy violation: unload is not allowed in this document.') consoleErrors.push(text);
    });
    await page.setRequestInterception(true);
    page.on('request', async request => {
      try {
        const url = new URL(request.url());
        if (url.origin === origin || url.protocol === 'blob:' || url.protocol === 'data:') await request.continue();
        else await request.abort('blockedbyclient');
      } catch (error) {
        if (!page.isClosed()) consoleErrors.push('Fixture request failed. ' + error.message);
      }
    });
    await page.setViewport({ width, height, deviceScaleFactor: 1, isMobile: width < 768, hasTouch: width < 768 });
    await page.goto(origin + url, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await waitForState(page, 'Expected the ' + shotTheme + ' theme', () => document.documentElement.dataset.theme ?? null,
      observed => observed === shotTheme);
    if (width >= 768) {
      await waitForState(page, 'Expected the desktop sidebar beside the content', desktopLayout, ({ sidebar, content }) =>
        sidebar?.width > 0 && content?.width > 0 && sidebar.right <= content.left + 1 &&
        Math.min(sidebar.bottom, content.bottom) > Math.max(sidebar.top, content.top));
    }
    await waitForState(page, 'Expected the local Adwaita Sans font to load', () => [...document.fonts]
      .map(font => ({ family: font.family.replace(/["']/g, ''), status: font.status })),
      fonts => fonts.some(font => font.family === 'Adwaita Sans' && font.status === 'loaded'));
    await checkShot(page, name, click);
  } catch (error) {
    failures.push(error.message);
  } finally {
    if (page) {
      if (!failures.length) {
        try {
          await page.screenshot({ path: path.join(out, name + '.png'), fullPage: false });
          console.log('shot ' + name + ' -> ' + page.url().replace(origin, ''));
          if (name.startsWith('06b-community-profile-')) {
            const description = (await page.$$('.whatsapp-info-editors .native-control-heading'))[1];
            const preview = await description.$eval('.native-control-value', el => el.textContent);
            await description.click();
            const field = await page.waitForSelector('.whatsapp-info-editor :is(input, textarea)', { visible: true, timeout: 3000 });
            assert.equal(await field.evaluate(el => el.value), preview, 'Expanding the preview preserves the full description');
          }
          if (name.includes('-header-crew-search-')) {
            await clickTarget(page, '[data-ui="crew-message-results"] li:last-child button');
            const frame = await archiveFrame(page);
            await frame.waitForSelector('[data-archive-message-id="phase-starred"]');
            assert.equal(new URL(page.url()).searchParams.get('focusMessage'), 'phase-starred');
            assert.equal(new URL(page.url()).searchParams.get('chatId'), anaId);
            await page.goto(origin + '/chats?runtimeBindingId=mara&chatId=' + W('90000000000412@lid') + '&headerPhase=crew-search');
            await (await archiveFrame(page)).waitForSelector('[data-archive-message-id="phase-starred"]');
            assert.equal(new URL(page.url()).searchParams.get('chatId'), anaId);
          }
          if (name.includes('-header-labels-')) {
            await clickTarget(page, '::-p-aria([name="Paid"][role="checkbox"])');
            await clickTarget(page, '::-p-aria([name="New customer"][role="checkbox"])');
            await clickTarget(page, '::-p-aria([name="Save labels"][role="button"])');
            await page.waitForSelector('[role="dialog"]', { hidden: true });
            await page.waitForFunction(() => document.querySelector('.conversation-adwaita-title [data-ui="business-labels"]')?.textContent.includes('New customer'));
            assert.deepEqual(await page.evaluate(() => window.fixtureHeaderRequests.find(operation => operation.kind === 'labels').labelIds), ['3', '2']);
          }
          if (name.includes('-header-group-menu-')) {
            await clickTarget(page, '::-p-aria([name="Select messages"][role="menuitem"])');
            await page.waitForSelector('[data-ui="message-selection"]', { visible: true });
          }
          if (name.includes('-pending-sending-')) await checkPendingReplacement(page);
          if (name.includes('-message-actions-forward-result-')) {
            await clickTarget(page, '::-p-aria([name="Retry failed"][role="button"])');
            await page.waitForFunction(() => !document.querySelector('[data-ui="message-work"]') &&
              [...document.querySelectorAll('[data-ui="toast"]')].some(toast => toast.textContent.includes('Forwarded.')));
            const requests = await page.evaluate(() => window.fixtureMessageActions.filter(row => row.action === 'forward'));
            assert.equal(requests.length, 3);
            assert.equal(requests[0].requestId, requests[2].requestId);
            assert.notEqual(requests[0].requestId, requests[1].requestId);
          }
          if (name.includes('-message-actions-reactors-')) {
            await clickTarget(page, 'button[aria-label="Remove your reaction 👍"]');
            const frame = await archiveFrame(page);
            await frame.waitForFunction(() => !document.querySelector('[data-archive-message-id="phase-react"] .archive-own-reaction'));
          }
          if (name.includes('-message-actions-starred-chat-')) {
            await page.click('[data-ui="starred-messages"] button[aria-label^="Unstar "]');
            await page.waitForFunction(() => document.querySelectorAll('[data-ui="starred-messages"] button[aria-label^="Unstar "]').length === 1);
          }
        } catch (error) {
          failures.push(error.message);
        }
      }
      if (failures.length || consoleErrors.length) {
        const inspect = name.startsWith('38-') ? notificationState : /^(26|27)-/.test(name) ? memberState :
          /^(35|36|37|40)-/.test(name) ? presenceState : desktopLayout;
        const observed = await page.evaluate(inspect).catch(error => ({ unavailable: error.message }));
        console.error(name + ' observed ' + JSON.stringify(observed));
        await page.screenshot({ path: path.join(out, 'FAILED-' + name + '.png') }).catch(() => undefined);
      }
      await page.close().catch(error => failures.push('Page close failed. ' + error.message));
    }
  }
  for (const error of new Set(consoleErrors)) failures.push('Browser console error. ' + error);
  return failures.map(failure => name + ' — ' + failure);
}

(async () => {
  if (shotTheme !== 'light' && shotTheme !== 'dark') throw new Error('SHOTS_THEME must be light or dark');
  const prefixes = (process.env.SHOTS_ONLY ?? '').split(',').map(value => value.trim()).filter(Boolean);
  const selected = shots.filter(([name]) => !prefixes.length || prefixes.some(prefix => name.startsWith(prefix)));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chats-shots-'));
  const failures = [];
  let browser, server;
  try {
    await prepareAssets(root);
    fs.mkdirSync(out, { recursive: true });
    browser = await puppeteer.launch({ headless: true, protocolTimeout: 20000, args: ['--no-sandbox', '--lang=en-US', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'], userDataDir: path.join(root, 'profile'),
      ...(process.env.PUPPETEER_EXECUTABLE_PATH ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH } : {}) });
    server = await serveAssets(root);
    const origin = `http://127.0.0.1:${server.address().port}`;
    for (const shot of selected) failures.push(...await runShot(browser, origin, shot));
  } finally {
    try { await browser?.close(); }
    finally {
      if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
      fs.rmSync(root, { recursive: true });
    }
  }
  if (failures.length) {
    console.error('SHOT FAILURES\n' + failures.join('\n'));
    process.exitCode = 1;
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
