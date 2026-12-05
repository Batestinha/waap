// A companion readback for the isolated release-image smoke. Both participants
// are fictional; the candidate's account runtime, console, archive and DB are real.
const { createServer } = require('node:http');
const owner = '12025550178@s.whatsapp.net';
const chat = '12025550129@s.whatsapp.net';
const parent = 'NATIVEFIXTUREPARENT';
const replyId = 'false_' + chat + '_NATIVEFIXTUREREPLY';
const reply = {
  id: replyId,
  chatId: chat,
  authorWid: chat,
  senderWid: chat,
  senderDisplayName: 'Fixture recipient',
  fromMe: false,
  timestamp: new Date().toISOString(),
  type: 'form-response',
  body: 'Fixture colour',
  hasMedia: false,
  links: [],
  mentions: [],
  context: 'private',
  replyTo: {
    messageId: 'true_' + chat + '_' + parent,
    snapshot: { authorWid: owner, type: 'form', body: 'Choose a colour', hasMedia: false }
  },
  nativeContent: {
    kind: 'form-response',
    form: 'form_message',
    parentId: parent,
    answers: { choice: 'blue' }
  },
  archive: {
    version: 1,
    disposition: 'user_content',
    providerId: 'whatsmeow',
    observationKind: 'content',
    sourceEventId: replyId
  }
};
const health = {
  providerId: 'whatsmeow',
  ready: true,
  connected: true,
  ingestionHealthy: true,
  userJid: owner,
  displayName: 'Fixture owner'
};
const emptyState = { pollVotes: [], objectStateUpdates: [] };
const reads = new Map([
  ['GET /v1/health', health],
  ['POST /v1/start', health],
  ['GET /v1/messages/pending', { messages: [] }],
  ['GET /v1/groups', []],
  ['GET /v1/contacts', []],
  ['GET /v1/chats', { ready: true, chats: [{ chatId: chat, displayName: 'Fixture recipient' }] }],
  ['GET /v1/object-state/pending', emptyState],
  ['POST /v1/chats/history-sync', { requested: true, started: false }],
  ['GET /v1/chats/' + chat + '/archive-history', { messages: [reply], ...emptyState }],
  ['GET /v1/send/poll/receipts', { receipts: [] }],
  ['POST /v1/send/poll/history-owner/reactivate', { reactivated: false }]
]);
const received = { albumParts: [], channelPosts: 0 };
createServer((req, res) => {
  const url = new URL(req.url, 'http://fixture');
  const route = req.method + ' ' + decodeURIComponent(url.pathname);
  if (route === 'GET /fixture/requests') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(received));
    return;
  }
  if (
    [
      'POST /v1/send/native-prompt',
      'POST /v1/send/text',
      'POST /v1/send/album-part',
      'POST /v1/account/native'
    ].includes(route)
  ) {
    let chunks = '';
    req.on('data', (chunk) => {
      chunks += chunk;
    });
    req.on('end', () => {
      const input = JSON.parse(chunks);
      if (route === 'POST /v1/account/native') {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (input.kind === 'channel.info') res.end(JSON.stringify({ viewer_metadata: { role: 'owner' } }));
        else if (input.kind === 'channel.post') {
          received.channelPosts++;
          res.end(JSON.stringify({ postId: 'published' }));
        } else res.end('{}');
        return;
      }
      if (route === 'POST /v1/send/album-part') received.albumParts.push(input.kind);
      const key = input.idempotencyKey || [input.requestId, input.kind, input.index].join('/');
      const stanza =
        '3EB0' +
        require('node:crypto').createHash('sha256').update(key).digest('hex').slice(0, 18).toUpperCase();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ messageId: 'true_' + input.chatId + '_' + stanza, deliveryChatId: input.chatId })
      );
    });
    return;
  }
  req.resume();
  if (route === 'GET /v1/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': connected\n\n');
    const timer = setInterval(() => res.write(': heartbeat\n\n'), 3000);
    res.on('close', () => clearInterval(timer));
    return;
  }
  const wid = url.searchParams.get('wid');
  const value =
    route === 'GET /v1/contact-aliases' &&
    [chat, owner].includes((wid || '').replace('@c.us', '@s.whatsapp.net'))
      ? [wid, wid.replace('@c.us', '@s.whatsapp.net')]
      : reads.get(route);
  res.writeHead(value === undefined ? 404 : 200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value ?? { error: 'Unknown fixture operation' }));
}).listen(32145, '0.0.0.0');
