/**
 * Generates the parity fixtures for the native group-history share in the whatsmeow daemon
 * (internal/daemon/group_history_test.go, testdata/group_history).
 *
 * Every expected value here comes from the TypeScript sender that ran on Baileys until 12-09
 * (src/platform/transport/baileysGroupHistory*.ts) and from Baileys itself: its protobuf encoder,
 * binary node encoder/decoder, participant hash and device-list rules. The Go tests feed the same
 * inputs to the port and compare the results byte for byte or record for record.
 *
 * Baileys is gone: WABP removed @whiskeysockets/baileys and the baileysGroupHistory*.ts sender on 12-09,
 * after R1 moved their operations to whatsmeow. This generator was last run before that removal and no
 * longer runs as it is: it needs the package and the sender files from 317a853cf or earlier. No tsconfig
 * include or test runner picks it up; the fixtures it wrote stay committed and the Go tests keep reading them.
 *
 * Run once while @whiskeysockets/baileys is installed, from the repository root:
 *   npx tsx ops/parity/group-history-fixtures.mts
 * The output is committed; the Go tests need no Node or Baileys.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import protobuf from 'protobufjs';

// The TypeScript modules load the runtime configuration on import. Nothing here connects anywhere.
process.env.SECRET_ENCRYPTION_KEY ??= 'parity-fixture-generator-key-0000000000000000';
process.env.DATABASE_URL ??= 'postgresql://parity@127.0.0.1:1/none';
process.env.REDIS_URL ??= 'redis://127.0.0.1:1';
process.env.LOG_LEVEL ??= 'silent';

const b = await import('@whiskeysockets/baileys');
const { readGroupHistoryAudience, canSendAddedGroupHistory, selectGroupHistoryMessages } =
  await import('../../src/platform/transport/baileysGroupHistory.ts');
const { archivedGroupTextMessages, archivedMediaToUpload, groupHistoryArchiveCoverage, uploadArchivedGroupMedia } =
  await import('../../src/platform/transport/baileysGroupHistorySource.ts');
const { sendBaileysGroupHistory } = await import('../../src/platform/transport/baileysGroupHistorySender.ts');
const { proto } = b;

const OUT = 'src/platform/transport/whatsmeow/internal/daemon/testdata/group_history';
const NOW = 1796817600; // 2026-12-09T12:00:00Z
const DAY = 86_400;
const GROUP = '120363000000000001@g.us';
const OTHER_GROUP = '120363000000000002@g.us';
const OWN = { id: '5511900000001:7@s.whatsapp.net', lid: '200000000000001:7@lid' };
const OWN_PN = '5511900000001@s.whatsapp.net';
const OWN_LID = '200000000000001@lid';
const A = { pn: '5511911111111@s.whatsapp.net', lid: '200000000000011@lid' };
const B = { pn: '5511922222222@s.whatsapp.net', lid: '200000000000022@lid' };
const C = { pn: '5511933333333@s.whatsapp.net', lid: '200000000000033@lid' };
const BOT = '13135550001@s.whatsapp.net';

type JNode = { tag: string; attrs?: Record<string, string>; content?: JNode[] | string };
const n = (tag: string, attrs: Record<string, string> = {}, content?: JNode[] | string): JNode =>
  ({ tag, attrs, ...(content === undefined ? {} : { content }) });
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const toBinary = (node: JNode): any => ({
  tag: node.tag, attrs: Object.fromEntries(Object.entries(node.attrs ?? {}).filter(([, value]) => value !== undefined)),
  ...(node.content === undefined ? {} : { content: typeof node.content === 'string' ? Buffer.from(node.content) : node.content.map(toBinary) })
});
/** A node as WhatsApp's wire bytes, encoded by Baileys (the Go side decodes them with whatsmeow). */
const wire = (node: JNode) => b64(b.encodeBinaryNode(toBinary(node)));
const unwire = (encoded: string) => b.decodeBinaryNode(Buffer.from(encoded, 'base64'));
const encodeRow = (row: any) => b64(proto.WebMessageInfo.encode(row).finish());
const decodeRow = (encoded: string) => proto.WebMessageInfo.decode(Buffer.from(encoded, 'base64'));
const encodeMessage = (message: any) => b64(proto.Message.encode(message).finish());
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest();
const write = (name: string, value: unknown) => writeFileSync(join(OUT, name), JSON.stringify(value, null, 2) + '\n');
mkdirSync(OUT, { recursive: true });

// ---- IQ responses ------------------------------------------------------------------------------

const props = (attrs: Record<string, string>, list: Array<Record<string, string>>, extra: Record<string, string> = {}) =>
  wire(n('iq', { type: 'result', id: 'props', from: 's.whatsapp.net' }, [n('props', { ...attrs, hash: 'h', ...extra }, list.map(p => n('prop', p)))]));
const ACCOUNT_ON = props({ protocol: '1' }, [{ config_code: '15313', config_value: 'true' }, { config_code: '26451', config_value: '1' }]);
const ACCOUNT_OFF = props({ protocol: '1' }, [{ config_code: '15313', config_value: 'false' }]);
const GROUP_OFF = props({}, [{ config_code: '23245', config_value: '0' }]);
const GROUP_ON = props({}, [{ name: 'group_history_send_group_level', value: 'true' }]);
type Participant = Record<string, string>;
const member = (who: { pn: string; lid: string }, extra: Participant = {}): Participant => ({ jid: who.lid, phone_number: who.pn, ...extra });
const OWN_ROW: Participant = { jid: OWN_LID, phone_number: OWN_PN, type: 'superadmin' };
const record = (participants: Participant[], options: { attrs?: Record<string, string>; children?: JNode[]; id?: string } = {}) =>
  wire(n('iq', { type: 'result', id: 'g', from: GROUP }, [n('group', {
    id: options.id ?? GROUP.split('@')[0]!, creator: OWN_LID, creation: String(NOW - 200 * DAY), subject: 'Parity', addressing_mode: 'lid',
    ...(options.attrs ?? {})
  }, [...participants.map(p => n('participant', p)), ...(options.children ?? [])])]));
const BASE_GROUP = record([OWN_ROW, member(A, { join_time: String(NOW - 60) }), member(B, { join_time: String(NOW - 30) }),
  member(C, { join_time: String(NOW - 90 * DAY) })]);

function fakeQuerySocket(iq: Record<string, string>, calls: string[]) {
  let groupReads = 0;
  return {
    user: { id: OWN.id, lid: OWN.lid },
    authState: { creds: { me: { id: OWN.id, lid: OWN.lid } } },
    async query(node: any) {
      const kind = node.attrs.xmlns === 'w:g2' ? (groupReads++ && iq.groupReread ? 'groupReread' : 'group')
        : node.content[0].attrs.protocol ? 'accountProps' : 'groupProps';
      calls.push(kind);
      const response = iq[kind];
      if (!response) throw new Error('unexpected IQ ' + kind);
      return unwire(response);
    }
  };
}

// ---- Records -----------------------------------------------------------------------------------

const mediaFields = (label: string) => ({
  directPath: `/v/t62.7118-24/${label}`, mediaKey: sha('key:' + label), mediaKeyTimestamp: NOW - 5000,
  fileSha256: sha('plain:' + label), fileEncSha256: sha('enc:' + label), fileLength: 12345
});
let stanza = 0;
const row = (fields: any) => {
  stanza++;
  const { key, ...rest } = fields;
  return { messageTimestamp: NOW - 1000 + stanza, ...rest,
    key: { remoteJid: GROUP, fromMe: false, id: `3EB0${String(stanza).padStart(16, '0')}`, participant: A.lid, ...(key ?? {}) } };
};

// Every exclusion rule of selectGroupHistoryMessages and groupHistoryContent, with the content each kind may carry.
function selectionRows() {
  stanza = 0;
  const rows: Array<{ label: string; row: any }> = [];
  const add = (label: string, fields: any) => { rows.push({ label, row: row(fields) }); return rows[rows.length - 1]!.row; };
  add('text', { message: { conversation: 'hello' } });
  const revoked = add('revoked target', { message: { conversation: 'deleted later' } });
  add('revoke', { message: { protocolMessage: { type: 0, key: { remoteJid: GROUP, id: revoked.key.id } } } });
  add('revoke in another group does not count', { key: { remoteJid: OTHER_GROUP }, message: { protocolMessage: { type: 0, key: { id: '3EB00000000000000001' } } } });
  add('edit protocol message', { message: { protocolMessage: { type: 14, key: { id: '3EB00000000000000001' }, editedMessage: { conversation: 'x' } } } });
  add('older than the window', { messageTimestamp: NOW - 60 - 14 * DAY - 1, message: { conversation: 'too old' } });
  add('oldest in the window', { messageTimestamp: NOW - 60 - 14 * DAY, message: { conversation: 'just in' } });
  add('at the join time', { messageTimestamp: NOW - 60, message: { conversation: 'after join' } });
  add('no timestamp', { messageTimestamp: undefined, message: { conversation: 'undated' } });
  add('stub with content', { messageStubType: 27, messageStubParameters: [A.lid], message: { conversation: 'stub' } });
  add('stub without content', { messageStubType: 27, messageStubParameters: [A.lid] });
  add('ephemeral duration', { ephemeralDuration: 86400, message: { conversation: 'ephemeral' } });
  add('ephemeral start zero (Long is truthy)', { ephemeralStartTimestamp: 0, message: { conversation: 'ephemeral start' } });
  add('ephemeral off to on', { ephemeralOffToOn: true, message: { conversation: 'off to on' } });
  add('ephemeral out of sync', { ephemeralOutOfSync: true, message: { conversation: 'out of sync' } });
  add('from me pending', { key: { fromMe: true, participant: undefined }, status: 1, message: { conversation: 'pending' } });
  add('from me no status', { key: { fromMe: true, participant: undefined }, message: { conversation: 'no status' } });
  add('from me read, own participant', { key: { fromMe: true, participant: undefined }, status: 4, message: { conversation: 'mine' } });
  add('from me with device participant', { key: { fromMe: true, participant: '200000000000001:3@lid' }, status: 2, message: { conversation: 'other device' } });
  add('no participant', { key: { participant: undefined }, message: { conversation: 'nobody' } });
  add('top-level participant', { key: { participant: undefined }, participant: B.lid, message: { conversation: 'top level' } });
  add('empty participant', { key: { participant: '' }, participant: B.lid, message: { conversation: 'empty participant' } });
  add('other group', { key: { remoteJid: OTHER_GROUP }, message: { conversation: 'elsewhere' } });
  add('no id', { key: { id: '' }, message: { conversation: 'no id' } });
  add('empty conversation', { message: { conversation: '' } });
  add('extended text', { message: { extendedTextMessage: { text: 'link https://example.org', matchedText: 'https://example.org', contextInfo: { stanzaId: 'Q', quotedMessage: { conversation: 'quoted' } } } } });
  add('extended text empty', { message: { extendedTextMessage: { text: '' } } });
  add('extended text view once', { message: { extendedTextMessage: { text: 'once', viewOnce: true } } });
  add('context expiration', { message: { extendedTextMessage: { text: 'expiring', contextInfo: { expiration: 604800 } } } });
  add('context expiration zero', { message: { extendedTextMessage: { text: 'expiration zero', contextInfo: { expiration: 0 } } } });
  add('context ephemeral setting zero (Long is truthy)', { message: { extendedTextMessage: { text: 'setting', contextInfo: { ephemeralSettingTimestamp: 0 } } } });
  add('context disappearing mode', { message: { extendedTextMessage: { text: 'mode', contextInfo: { disappearingMode: {} } } } });
  add('image', { message: { imageMessage: { ...mediaFields('image'), url: 'https://mmg.whatsapp.net/x', mimetype: 'image/jpeg', caption: 'photo', height: 640, width: 480, jpegThumbnail: Buffer.from('thumb'), scansSidecar: Buffer.from('s'), interactiveAnnotations: [{}], contextInfo: { stanzaId: 'Q', quotedMessage: { conversation: 'old' } } } } });
  add('image view once', { message: { imageMessage: { ...mediaFields('once'), mimetype: 'image/jpeg', viewOnce: true } } });
  add('image without directPath', { message: { imageMessage: { ...mediaFields('nopath'), directPath: '' } } });
  add('image without fileEncSha256', { message: { imageMessage: { ...mediaFields('noenc'), fileEncSha256: undefined } } });
  add('image with empty mediaKey (Buffer is truthy)', { message: { imageMessage: { ...mediaFields('emptykey'), mediaKey: Buffer.alloc(0), mimetype: 'image/png' } } });
  add('video', { message: { videoMessage: { ...mediaFields('video'), mimetype: 'video/mp4', caption: 'clip', seconds: 12, gifPlayback: false, height: 720, width: 1280, jpegThumbnail: Buffer.from('vt'), streamingSidecar: Buffer.from('ss') } } });
  add('ptv', { message: { ptvMessage: { ...mediaFields('ptv'), mimetype: 'video/mp4', seconds: 5 } } });
  add('voice note', { message: { audioMessage: { ...mediaFields('ptt'), mimetype: 'audio/ogg; codecs=opus', seconds: 7, ptt: true, waveform: Buffer.from([1, 2, 3]), streamingSidecar: Buffer.from('x') } } });
  add('audio view once', { message: { audioMessage: { ...mediaFields('aonce'), viewOnce: true } } });
  add('document', { message: { documentMessage: { ...mediaFields('doc'), mimetype: 'application/pdf', title: 'Report', pageCount: 3, fileName: 'report.pdf', caption: 'see', jpegThumbnail: Buffer.from('dt'), thumbnailDirectPath: '/thumb' } } });
  add('sticker', { message: { stickerMessage: { ...mediaFields('sticker'), mimetype: 'image/webp', height: 512, width: 512, isAnimated: true, pngThumbnail: Buffer.from('p') } } });
  add('contact', { message: { contactMessage: { displayName: 'Ana', vcard: 'BEGIN:VCARD\nEND:VCARD', contextInfo: { forwardingScore: 1 } } } });
  add('contact without allowed fields', { message: { contactMessage: { contextInfo: { forwardingScore: 1 } } } });
  add('location', { message: { locationMessage: { degreesLatitude: -23.5, degreesLongitude: -46.6, name: 'Here', address: 'Street', url: 'https://maps', jpegThumbnail: Buffer.from('lt'), accuracyInMeters: 5 } } });
  add('live location flag', { message: { locationMessage: { degreesLatitude: 1, degreesLongitude: 2, isLive: true } } });
  add('live location message', { message: { liveLocationMessage: { degreesLatitude: 1, degreesLongitude: 2 } } });
  add('sender key distribution alongside', { message: { conversation: 'with skdm', senderKeyDistributionMessage: { groupId: GROUP, axolotlSenderKeyDistributionMessage: Buffer.from('k') } } });
  add('message context info', { message: { conversation: 'with context', messageContextInfo: { messageSecret: Buffer.from('s') } } });
  add('message add-on duration', { message: { conversation: 'add-on', messageContextInfo: { messageAddOnDurationInSecs: 60 } } });
  add('two content fields', { message: { conversation: 'two', imageMessage: mediaFields('two') } });
  add('ephemeral wrapper', { message: { ephemeralMessage: { message: { conversation: 'wrapped' } } } });
  add('poll', { message: { pollCreationMessage: { name: 'Poll?', options: [{ optionName: 'a' }] } } });
  add('history notice', { message: { messageHistoryNotice: { messageHistoryMetadata: { historyReceivers: [B.lid] } } } });
  const dup = add('duplicate id, first copy', { message: { conversation: 'first copy' } });
  add('duplicate id, second copy wins in place', { key: { id: dup.key.id }, messageTimestamp: NOW - 100, message: { conversation: 'second copy' } });
  add('same time A', { messageTimestamp: NOW - 2000, message: { conversation: 'same time A' } });
  add('same time B', { messageTimestamp: NOW - 2000, message: { conversation: 'same time B' } });
  return rows.map(({ label, row: value }) => ({ label, encoded: encodeRow(value) }));
}

function groupHistoryPlaintext(history: any[]) {
  const parts: Uint8Array[] = [];
  // Exactly as baileysGroupHistorySender.ts writes WA GroupHistory.messages (repeated WebMessageInfo, field 1).
  for (const message of history) parts.push(Buffer.from([0x0a]), proto.WebMessageInfo.encode(message).ldelim().finish());
  return b64(Buffer.concat(parts));
}

function selectionFixture() {
  const rows = selectionRows();
  const decoded = rows.map(r => decodeRow(r.encoded));
  const cases = [
    { name: 'all', joinTime: NOW - 60, windowSeconds: 14 * DAY, maxMessages: 100, count: 100, ownJid: OWN_LID },
    { name: 'policy limit', joinTime: NOW - 60, windowSeconds: 14 * DAY, maxMessages: 3, count: 25, ownJid: OWN_LID },
    { name: 'count limit and short window', joinTime: NOW - 500, windowSeconds: 600, maxMessages: 100, count: 25, ownJid: OWN_PN }
  ].map(c => {
    const audience = { receivers: [A.lid], aliases: new Map(), joinTime: c.joinTime, addressingMode: 'lid', maxMessages: c.maxMessages,
      windowSeconds: c.windowSeconds, disappearing: false };
    const selected = selectGroupHistoryMessages(decoded, GROUP, audience, c.count, c.ownJid);
    return { ...c, selected: selected.map(encodeRow), plaintext: groupHistoryPlaintext(selected) };
  });
  write('selection.json', { group: GROUP, rows, cases });
}

// ---- Audience and policy -----------------------------------------------------------------------

async function audienceFixture() {
  const stub = (type: number, time: number, parameters: string[]) =>
    encodeRow({ key: { remoteJid: GROUP, fromMe: false, id: '' }, messageTimestamp: time, messageStubType: type, messageStubParameters: parameters });
  const notice = (time: number, receivers: string[]) => encodeRow({ key: { remoteJid: GROUP, fromMe: false, id: 'N' + time, participant: C.lid },
    messageTimestamp: time, message: { messageHistoryNotice: { messageHistoryMetadata: { historyReceivers: receivers } } } });
  const bundle = (time: number, receivers: string[]) => encodeRow({ key: { remoteJid: GROUP, fromMe: false, id: 'H' + time, participant: C.lid },
    messageTimestamp: time, message: { messageHistoryBundle: { messageHistoryMetadata: { historyReceivers: receivers } } } });
  const noJoin = (extra: Participant = {}) => record([OWN_ROW, member(A, extra), member(B, { join_time: String(NOW - 30) })]);
  const scenarios: Array<{ name: string; iq: Record<string, string>; requested: string[]; addStartedAt?: number; messages?: string[] }> = [
    { name: 'admin adds a member by phone number', iq: { accountProps: ACCOUNT_ON, group: BASE_GROUP }, requested: [A.pn], addStartedAt: NOW - 120 },
    { name: 'two members, earliest join, sorted', iq: { accountProps: ACCOUNT_ON, group: BASE_GROUP }, requested: [B.lid, A.pn], addStartedAt: NOW - 120 },
    { name: 'post-join share uses the after-join flags', iq: { accountProps: props({ protocol: '1' }, [{ config_code: '26451', config_value: 'true' }]), group: BASE_GROUP }, requested: [A.lid] },
    { name: 'post-join share disabled at the account, group off', iq: { accountProps: props({ protocol: '1' }, [{ config_code: '15313', config_value: 'true' }]), groupProps: props({}, [{ config_code: '30905', config_value: 'false' }]) }, requested: [A.lid] },
    { name: 'account off, group on', iq: { accountProps: ACCOUNT_OFF, groupProps: GROUP_ON, group: BASE_GROUP }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'account off, group off', iq: { accountProps: ACCOUNT_OFF, groupProps: GROUP_OFF }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'limits from the account', iq: { accountProps: props({ protocol: '1' }, [{ config_code: '15313', config_value: 'true' }, { name: 'group_history_message_count_limit', value: '500' }, { config_code: '18406', config_value: '3000000' }, { config_code: '30333', config_value: '86400' }]), group: BASE_GROUP }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'limit not a number', iq: { accountProps: props({ protocol: '1' }, [{ config_code: '15313', config_value: 'true' }, { config_code: '18405', config_value: '5e1' }]) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'limit zero', iq: { accountProps: props({ protocol: '1' }, [{ config_code: '15313', config_value: 'true' }, { config_code: '18406', config_value: '0' }]) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'small message limit', iq: { accountProps: props({ protocol: '1' }, [{ config_code: '15313', config_value: 'true' }, { config_code: '18405', config_value: '20' }]), group: BASE_GROUP }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'props missing', iq: { accountProps: wire(n('iq', { type: 'result', id: 'p' })) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'props delta update', iq: { accountProps: props({ protocol: '1' }, [{ config_code: '15313', config_value: 'true' }], { delta_update: 'true' }) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'props conflict', iq: { accountProps: props({ protocol: '1' }, [{ config_code: '15313', config_value: 'true' }, { name: 'group_history_send', value: 'false' }]) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'props error result', iq: { accountProps: wire(n('iq', { type: 'error', id: 'p' }, [n('props', { protocol: '1' })])) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'group record for another group', iq: { accountProps: ACCOUNT_ON, group: record([OWN_ROW, member(A, { join_time: String(NOW - 60) })], { id: '120363000000000002' }) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'group record with the full JID as id', iq: { accountProps: ACCOUNT_ON, group: record([OWN_ROW, member(A, { join_time: String(NOW - 60) })], { id: GROUP }) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'community parent', iq: { accountProps: ACCOUNT_ON, group: record([OWN_ROW, member(A, { join_time: String(NOW - 60) })], { children: [n('parent', { default_membership_approval_mode: 'request_required' })] }) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'terminated group', iq: { accountProps: ACCOUNT_ON, group: record([OWN_ROW, member(A, { join_time: String(NOW - 60) })], { children: [n('terminated')] }) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'not a participant', iq: { accountProps: ACCOUNT_ON, group: record([member(A, { join_time: String(NOW - 60) })]) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'member without share mode', iq: { accountProps: ACCOUNT_ON, group: record([{ jid: OWN_LID, phone_number: OWN_PN }, member(A, { join_time: String(NOW - 60) })]) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'member where every member shares', iq: { accountProps: ACCOUNT_ON, group: record([{ jid: OWN_LID, phone_number: OWN_PN }, member(A, { join_time: String(NOW - 60) })], { children: [n('member_share_group_history_mode', {}, 'all_member_share')] }) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'member in a community announcement group', iq: { accountProps: ACCOUNT_ON, group: record([{ jid: OWN_LID, phone_number: OWN_PN, type: 'participant' }, member(A, { join_time: String(NOW - 60) })], { children: [n('default_sub_group'), n('member_share_group_history_mode', {}, 'all_member_share')] }) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'own row found by phone number only', iq: { accountProps: ACCOUNT_ON, group: record([{ jid: '200000000000099@lid', phone_number: OWN_PN, type: 'admin' }, member(A, { join_time: String(NOW - 60) })]) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'duplicate member rows', iq: { accountProps: ACCOUNT_ON, group: record([OWN_ROW, member(A, { join_time: String(NOW - 60) }), member(A, { join_time: String(NOW - 60) })]) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'alias claimed by two members', iq: { accountProps: ACCOUNT_ON, group: record([OWN_ROW, member(A, { join_time: String(NOW - 60) }), { jid: B.lid, phone_number: A.pn, join_time: String(NOW - 60) }]) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'bot participant is no receiver', iq: { accountProps: ACCOUNT_ON, group: record([OWN_ROW, member(A, { join_time: String(NOW - 60) }), { jid: BOT, join_time: String(NOW - 60) }], { attrs: { addressing_mode: 'pn' } }) }, requested: [BOT], addStartedAt: NOW - 120 },
    { name: 'row without jid', iq: { accountProps: ACCOUNT_ON, group: record([OWN_ROW, { phone_number: A.pn, join_time: String(NOW - 60) }]) }, requested: [A.pn], addStartedAt: NOW - 120 },
    { name: 'requested member not in the group', iq: { accountProps: ACCOUNT_ON, group: BASE_GROUP }, requested: ['5511944444444@s.whatsapp.net'], addStartedAt: NOW - 120 },
    { name: 'no join time, joined from an observed add', iq: { accountProps: ACCOUNT_ON, group: noJoin() }, requested: [A.lid], addStartedAt: NOW - 120, messages: [stub(27, NOW - 100, [JSON.stringify({ id: A.lid, phoneNumber: A.pn })])] },
    { name: 'no join time, observed invite by plain JID', iq: { accountProps: ACCOUNT_ON, group: noJoin() }, requested: [A.lid], addStartedAt: NOW - 120, messages: [stub(31, NOW - 90, [A.pn])] },
    { name: 'no join time, add start', iq: { accountProps: ACCOUNT_ON, group: noJoin() }, requested: [A.lid], addStartedAt: NOW - 20 },
    { name: 'no join time, post-join, nothing observed', iq: { accountProps: ACCOUNT_ON, group: noJoin() }, requested: [A.lid] },
    { name: 'join time not a number', iq: { accountProps: ACCOUNT_ON, group: noJoin({ join_time: 'soon' }) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'join time in exponent form', iq: { accountProps: ACCOUNT_ON, group: noJoin({ join_time: (NOW - 50) / 10 + 'e1' }) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'join time in the future', iq: { accountProps: ACCOUNT_ON, group: noJoin({ join_time: String(NOW + 5) }) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'joined before the new-member window', iq: { accountProps: ACCOUNT_ON, group: noJoin({ join_time: String(NOW - 31 * DAY) }) }, requested: [A.lid] },
    { name: 'joined before this add started', iq: { accountProps: ACCOUNT_ON, group: noJoin({ join_time: String(NOW - 300) }) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'removed after joining', iq: { accountProps: ACCOUNT_ON, group: BASE_GROUP }, requested: [A.lid], addStartedAt: NOW - 120, messages: [stub(28, NOW - 10, [A.lid])] },
    { name: 'left before joining again', iq: { accountProps: ACCOUNT_ON, group: BASE_GROUP }, requested: [A.lid], addStartedAt: NOW - 120, messages: [stub(32, NOW - 500, [A.pn])] },
    { name: 'already received a notice', iq: { accountProps: ACCOUNT_ON, group: BASE_GROUP }, requested: [A.lid], addStartedAt: NOW - 120, messages: [notice(NOW - 5, [A.pn])] },
    { name: 'already received a bundle', iq: { accountProps: ACCOUNT_ON, group: BASE_GROUP }, requested: [A.lid], addStartedAt: NOW - 120, messages: [bundle(NOW - 60, [A.lid])] },
    { name: 'notice before joining', iq: { accountProps: ACCOUNT_ON, group: BASE_GROUP }, requested: [A.lid], addStartedAt: NOW - 120, messages: [notice(NOW - 61, [A.lid]), stub(28, NOW - 61, ['not json {', '{bad json'])] },
    { name: 'history already sent', iq: { accountProps: ACCOUNT_ON, group: noJoin({ join_time: String(NOW - 60), group_history_sent: 'true' }) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'history not sent (0)', iq: { accountProps: ACCOUNT_ON, group: noJoin({ join_time: String(NOW - 60), group_history_sent: '0' }) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'not addressable', iq: { accountProps: ACCOUNT_ON, group: noJoin({ join_time: String(NOW - 60), addressable: 'false' }) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'addressable (1)', iq: { accountProps: ACCOUNT_ON, group: noJoin({ join_time: String(NOW - 60), addressable: '1' }) }, requested: [A.lid], addStartedAt: NOW - 120 },
    { name: 'phone number group, disappearing on', iq: { accountProps: ACCOUNT_ON, group: record([{ jid: OWN_PN, type: 'admin' }, { jid: A.pn, join_time: String(NOW - 60) }], { attrs: { addressing_mode: undefined as any }, children: [n('ephemeral', { expiration: '86400' })] }) }, requested: [A.pn], addStartedAt: NOW - 120 },
    { name: 'no addressing mode, LID participants, disappearing off', iq: { accountProps: ACCOUNT_ON, group: record([OWN_ROW, member(A, { join_time: String(NOW - 60) })], { attrs: { addressing_mode: undefined as any }, children: [n('ephemeral', { expiration: '0' })] }) }, requested: [A.pn], addStartedAt: NOW - 120 },
    { name: 'no members requested', iq: {}, requested: [] },
    { name: 'not a group', iq: {}, requested: [A.lid], addStartedAt: NOW - 120, group: A.pn } as any
  ];
  const out = [];
  for (const s of scenarios) {
    const calls: string[] = [];
    const socket = fakeQuerySocket(s.iq, calls);
    const messages = (s.messages ?? []).map(decodeRow);
    const group = (s as any).group ?? GROUP;
    let result: any;
    try {
      const audience = await readGroupHistoryAudience(b, socket as any, group, s.requested, NOW, messages, s.addStartedAt);
      result = audience === null ? { state: 'disabled' } : audience === undefined ? { state: 'none' } : {
        state: 'ready', receivers: audience.receivers,
        aliases: Object.fromEntries([...audience.aliases.entries()].map(([k, v]) => [k, v ?? ''])),
        joinTime: audience.joinTime, addressingMode: audience.addressingMode, maxMessages: audience.maxMessages,
        windowSeconds: audience.windowSeconds, disappearing: audience.disappearing
      };
    } catch (error) {
      result = { state: 'error', error: (error as Error).message };
    }
    const gateCalls: string[] = [];
    let gate: any;
    try {
      gate = { enabled: await canSendAddedGroupHistory(b, fakeQuerySocket(s.iq, gateCalls) as any, group) };
    } catch (error) {
      gate = { error: (error as Error).message };
    }
    out.push({ name: s.name, group, iq: s.iq, requested: s.requested, ...(s.addStartedAt === undefined ? {} : { addStartedAt: s.addStartedAt }),
      messages: s.messages ?? [], result, calls, gate, gateCalls });
  }
  write('audience.json', { now: NOW, own: OWN, scenarios: out });
}

// ---- Archive -----------------------------------------------------------------------------------

type ArchivedJSON = { id: string; fromMe: boolean; timestamp: number; authorWid?: string; text: string; media?: { kind: string; mimeType: string; filename?: string } };
const archivedId = (fromMe: boolean, stanzaId: string, participant?: string) => `${fromMe}_${GROUP}_${stanzaId}${participant ? '_' + participant : ''}`;
const toArchived = (row: ArchivedJSON, file?: Buffer) => ({
  id: row.id, fromMe: row.fromMe, timestamp: new Date(row.timestamp * 1000), ...(row.authorWid === undefined ? {} : { authorWid: row.authorWid }), text: row.text,
  ...(row.media ? { media: { ...row.media, read: async () => file ?? Buffer.from('file:' + row.id) } } : {})
});

let uploadRow = '';
const tmp = mkdtempSync(join(tmpdir(), 'group-history-fixtures-'));
const uploadedMedia: Record<string, any> = {};
let capturedBundle: Buffer | undefined;
const GROUP_HISTORY_UPLOAD = { directPath: '/v/t62.group-history/fixture', mediaKey: Buffer.alloc(32, 0x11), fileSha256: sha('group-history-plain'), fileEncSha256: sha('group-history-enc') };
const stubbedBaileys = {
  ...b,
  async encryptedStream(media: Buffer, mediaType: string) {
    const encFilePath = join(tmp, 'enc-' + Math.random().toString(16).slice(2));
    writeFileSync(encFilePath, '');
    if (mediaType === 'group-history') {
      capturedBundle = Buffer.from(media);
      return { ...GROUP_HISTORY_UPLOAD, encFilePath, fileLength: media.length, mac: Buffer.alloc(10) };
    }
    uploadRow = media.toString().slice('file:'.length);
    return { mediaKey: sha('archived-key:' + uploadRow), encFilePath, fileSha256: sha(media), fileEncSha256: sha('enc:' + uploadRow),
      fileLength: media.length, mac: Buffer.alloc(10) };
  },
  encodeSignedDeviceIdentity: () => Buffer.from('device-identity-fixture')
};
async function uploadToServer(_path: string, options: { mediaType: string }) {
  if (options.mediaType === 'group-history') return { directPath: GROUP_HISTORY_UPLOAD.directPath };
  const directPath = `/v/t62.7118-24/archived-${options.mediaType}-${uploadRow}`;
  uploadedMedia[uploadRow] = { directPath, mediaType: options.mediaType };
  return { directPath };
}

async function archivedFixture() {
  const aliases = new Map<string, string | undefined>([[A.pn, A.lid], [A.lid, A.lid], [B.pn, B.lid], [B.lid, B.lid], ['5511955555555@s.whatsapp.net', undefined]]);
  const rows: ArchivedJSON[] = [
    { id: archivedId(false, '3EB0AA01', A.lid), fromMe: false, timestamp: NOW - 900, authorWid: A.lid, text: 'from A by LID' },
    { id: archivedId(false, '3EB0AA02', '5511911111111@c.us'), fromMe: false, timestamp: NOW - 899.7, text: 'from A by contact id' },
    { id: archivedId(false, '3EB0AA03'), fromMe: false, timestamp: NOW - 898, authorWid: '5511922222222:3@c.us', text: 'author with device' },
    { id: archivedId(false, '3EB0AA04', 'not-a-jid'), fromMe: false, timestamp: NOW - 897, authorWid: B.lid, text: 'second candidate' },
    { id: archivedId(false, '3EB0AA05', '5511966666666@c.us'), fromMe: false, timestamp: NOW - 896, text: 'former member' },
    { id: archivedId(false, '3EB0AA06', '5511955555555@c.us'), fromMe: false, timestamp: NOW - 895, text: 'alias without a primary' },
    { id: archivedId(true, '3EB0AA07', OWN_PN), fromMe: true, timestamp: NOW - 894, text: 'mine' },
    { id: archivedId(true, '3EB0AA08', OWN_PN), fromMe: false, timestamp: NOW - 893, text: 'prefix disagrees' },
    { id: `false_${OTHER_GROUP}_3EB0AA09_${A.lid}`, fromMe: false, timestamp: NOW - 892, text: 'other group' },
    { id: archivedId(false, '3EB0-AA10', A.lid), fromMe: false, timestamp: NOW - 891, text: 'bad stanza id' },
    { id: archivedId(false, '3EB0AA11', A.lid), fromMe: false, timestamp: NOW - 890, text: '  ﻿ \t' },
    { id: archivedId(false, '3EB0AA12', A.lid), fromMe: false, timestamp: NOW - 889, text: '  padded ﻿' },
    { id: archivedId(false, '3EB0AA13', A.lid), fromMe: false, timestamp: 0, text: 'epoch' },
    { id: archivedId(false, '3EB0AA14'), fromMe: false, timestamp: NOW - 888, text: 'nobody' },
    { id: archivedId(false, '3EB0AA15', A.lid), fromMe: false, timestamp: NOW - 887, text: 'caption', media: { kind: 'image', mimeType: 'image/jpeg' } },
    { id: archivedId(false, '3EB0AA16', '5511922222222@c.us'), fromMe: false, timestamp: NOW - 886, text: '\u0085next line\u0085' }
  ];
  const textRecords = archivedGroupTextMessages(b, GROUP, rows.map(r => toArchived(r)) as any, OWN_LID, aliases as any).map(encodeRow);

  const selected = [NOW - 100, NOW - 300, NOW - 500].map((t, i) => encodeRow({ key: { remoteJid: GROUP, id: 'SEL' + i, participant: A.lid }, messageTimestamp: t, message: { conversation: 's' } }));
  const pending: ArchivedJSON[] = [
    { id: archivedId(false, 'MEDIA1', A.lid), fromMe: false, timestamp: NOW - 50, text: '', media: { kind: 'image', mimeType: 'image/jpeg' } },
    { id: archivedId(false, 'MEDIA2', A.lid), fromMe: false, timestamp: NOW - 200, text: '', media: { kind: 'video', mimeType: 'video/mp4' } },
    { id: archivedId(false, 'HELD', A.lid), fromMe: false, timestamp: NOW - 250, text: '', media: { kind: 'audio', mimeType: 'audio/ogg' } },
    { id: archivedId(false, 'MEDIA3', A.lid), fromMe: false, timestamp: NOW - 400, text: '', media: { kind: 'ptt', mimeType: 'audio/ogg' } },
    { id: archivedId(false, 'TEXT', A.lid), fromMe: false, timestamp: NOW - 450, text: 'not media' },
    { id: archivedId(false, 'MEDIA4', A.lid), fromMe: false, timestamp: NOW - 300, text: '', media: { kind: 'sticker', mimeType: 'image/webp' } },
    { id: 'false_bad', fromMe: false, timestamp: NOW - 10, text: '', media: { kind: 'image', mimeType: 'image/jpeg' } },
    { id: archivedId(false, 'MEDIA5', A.lid), fromMe: false, timestamp: NOW - 900, text: '', media: { kind: 'document', mimeType: 'application/pdf' } }
  ];
  const held = ['HELD', 'SEL0'];
  const toUpload = [2, 4, 6].map(limit => ({
    limit, ids: archivedMediaToUpload(selected.map(decodeRow), new Set(held), pending.map(r => toArchived(r)) as any, GROUP, limit).map(r => r.id)
  }));
  const coverageArchived: ArchivedJSON[] = [
    ...pending, { id: archivedId(false, 'SEL1', A.lid), fromMe: false, timestamp: NOW - 300, text: 'carried' },
    { id: archivedId(false, 'SEL0', A.lid), fromMe: false, timestamp: NOW - 100, text: 'carried' }
  ];
  const coverage = [3, 4, 25].map(limit => ({
    limit, coverage: groupHistoryArchiveCoverage(selected.map(decodeRow), new Set(held), coverageArchived.map(r => toArchived(r)) as any, GROUP, limit)
  }));

  const mediaRows: ArchivedJSON[] = [
    { id: archivedId(false, 'UPIMG', A.lid), fromMe: false, timestamp: NOW - 700, text: ' a photo  ', media: { kind: 'image', mimeType: 'image/jpeg' } },
    { id: archivedId(false, 'UPVID', '5511922222222@c.us'), fromMe: false, timestamp: NOW - 701, text: '   ', media: { kind: 'video', mimeType: 'video/mp4' } },
    { id: archivedId(true, 'UPAUD', OWN_PN), fromMe: true, timestamp: NOW - 702, text: 'no caption on audio', media: { kind: 'audio', mimeType: 'audio/mpeg' } },
    { id: archivedId(false, 'UPPTT', A.lid), fromMe: false, timestamp: NOW - 703, text: '', media: { kind: 'ptt', mimeType: 'audio/ogg; codecs=opus' } },
    { id: archivedId(false, 'UPDOC', A.lid), fromMe: false, timestamp: NOW - 704, text: 'the report', media: { kind: 'document', mimeType: 'application/pdf', filename: 'report.pdf' } },
    { id: archivedId(false, 'UPDOC2', A.lid), fromMe: false, timestamp: NOW - 705, text: '', media: { kind: 'document', mimeType: '', filename: '' } },
    { id: archivedId(false, 'UPSTK', A.lid), fromMe: false, timestamp: NOW - 706, text: 'sticker text', media: { kind: 'sticker', mimeType: 'image/webp' } }
  ];
  const socket = { waUploadToServer: uploadToServer };
  const realNow = Date.now;
  Date.now = () => NOW * 1000;
  const mediaRecords = [];
  try {
    for (const r of mediaRows) {
      const result = await uploadArchivedGroupMedia(stubbedBaileys as any, socket as any, GROUP, toArchived(r) as any, OWN_LID, aliases as any,
        { timeoutMs: 30_000, maxBytes: 16 * 1024 * 1024 });
      const encrypted = await stubbedBaileys.encryptedStream(Buffer.from('file:' + r.id), 'x');
      rmSync(encrypted.encFilePath);
      mediaRecords.push({ row: r, upload: { id: r.id, directPath: uploadedMedia[r.id].directPath, mediaKey: b64(encrypted.mediaKey),
        fileSha256: b64(encrypted.fileSha256), fileEncSha256: b64(encrypted.fileEncSha256), fileLength: encrypted.fileLength, mediaKeyTimestamp: NOW },
        record: result ? encodeRow(result.message) : null });
    }
  } finally {
    Date.now = realNow;
  }
  write('archived.json', {
    group: GROUP, ownGroupJid: OWN_LID, aliases: Object.fromEntries([...aliases].map(([k, v]) => [k, v ?? ''])),
    textRows: rows, textRecords, selected, held, pending, toUpload, coverageArchived, coverage, mediaRecords
  });
}

// ---- Devices, hash, IDs, protos ----------------------------------------------------------------

function devicesFixture() {
  const user = (jid: string, devices: Array<Record<string, string>>) => n('user', { jid }, [n('devices', {}, [n('device-list', {}, devices.map(d => n('device', d)))])]);
  const list = n('list', {}, [
    user(A.lid, [{ id: '0' }, { id: '2', 'key-index': '3' }, { id: '5' }, { id: '6', 'key-index': '0' }, { id: '9', 'key-index': '1', is_hosted: 'true' }]),
    user(OWN_LID, [{ id: '0' }, { id: '7', 'key-index': '2' }, { id: '8', 'key-index': '4' }]),
    user(OWN_PN, [{ id: '0' }, { id: '7', 'key-index': '2' }, { id: '3', 'key-index': '1', is_hosted: 'true' }]),
    user(B.pn, [{ id: '0' }, { id: '12', 'key-index': '7' }])
  ]);
  const protocol = new b.USyncDeviceProtocol();
  const parsed = (list.content as JNode[]).map(u => ({ id: u.attrs!.jid, devices: protocol.parser(toBinary((u.content as JNode[])[0]!)) }));
  const extracted = b.extractDeviceJids(parsed as any, OWN.id, OWN.lid, false);
  // getUSyncDevices groups the extracted devices by user (insertion order for these user numbers).
  const byUser = new Map<string, any[]>();
  for (const item of extracted) byUser.set(item.user, [...(byUser.get(item.user) ?? []), item]);
  const jids = [...byUser.values()].flat().map(item => b.jidEncode(item.user, item.server, item.device));
  write('devices.json', { own: OWN, list: wire(list), jids });
}

function hashFixture() {
  const lists = [
    [A.lid, '200000000000011:2@lid', OWN_LID, '200000000000001:8@lid'],
    ['5511911111111@s.whatsapp.net', '5511911111111:4@s.whatsapp.net', '5511900000001:3@s.whatsapp.net', '5511911111111:9@hosted'],
    [B.pn]
  ];
  write('participant_hash.json', lists.map(devices => ({ devices, hash: b.generateParticipantHashV2([...devices]) })));
}

function stanzaIdFixture() {
  const keys = [
    { ownJid: OWN.id, chatId: GROUP, joinTime: NOW - 60, receivers: [A.lid] },
    { ownJid: OWN.id, chatId: GROUP, joinTime: NOW - 60, receivers: [A.lid, B.lid] },
    { ownJid: '5511900000001@s.whatsapp.net', chatId: '120363000000000003@g.us', joinTime: 1700000000, receivers: ['5511911111111@s.whatsapp.net'] }
  ];
  write('stanza_ids.json', keys.map(k => {
    // Exactly as baileysGroupHistorySender.ts derives them.
    const key = [b.jidNormalizedUser(k.ownJid), k.chatId, k.joinTime, k.receivers.join(',')].join('|');
    const stanzaId = (kind: string) => '3EB0' + createHash('sha256').update(key).update(kind).digest('hex').slice(0, 18).toUpperCase();
    return { ...k, bundle: stanzaId('bundle'), notice: stanzaId('notice') };
  }));
}

async function messagesFixture() {
  // The bundle's media key expands with the patched Baileys' HKDF info for 'group-history'.
  const keys = await b.getMediaKeys(GROUP_HISTORY_UPLOAD.mediaKey, 'group-history' as any);
  const metadata = { historyReceivers: [A.lid, B.lid], oldestMessageTimestamp: NOW - 60 - 14 * DAY, messageCount: 17, oldestMessageTimestampInBundle: NOW - 3000 };
  const bundle = { messageHistoryBundle: { mimetype: 'application/protobuf', directPath: GROUP_HISTORY_UPLOAD.directPath,
    fileSha256: GROUP_HISTORY_UPLOAD.fileSha256, fileEncSha256: GROUP_HISTORY_UPLOAD.fileEncSha256, mediaKey: GROUP_HISTORY_UPLOAD.mediaKey,
    mediaKeyTimestamp: NOW, messageHistoryMetadata: metadata } };
  write('messages.json', {
    group: GROUP, receivers: metadata.historyReceivers, joinTime: NOW - 60, windowSeconds: 14 * DAY, messageCount: 17, oldestInBundle: NOW - 3000,
    mediaKeyTimestamp: NOW, upload: { directPath: GROUP_HISTORY_UPLOAD.directPath, mediaKey: b64(GROUP_HISTORY_UPLOAD.mediaKey),
      fileSha256: b64(GROUP_HISTORY_UPLOAD.fileSha256), fileEncSha256: b64(GROUP_HISTORY_UPLOAD.fileEncSha256) },
    bundle: encodeMessage(bundle), notice: encodeMessage({ messageHistoryNotice: { messageHistoryMetadata: metadata } }),
    selfCopy: encodeMessage({ deviceSentMessage: { destinationJid: GROUP, message: bundle } }),
    mediaKeys: { iv: b64(keys.iv), cipherKey: b64(keys.cipherKey), macKey: b64(keys.macKey) }
  });
}

function contentFieldsFixture() {
  const root = protobuf.loadSync('node_modules/@whiskeysockets/baileys/WAProto/WAProto.proto');
  root.resolveAll();
  const message = root.lookupType('proto.Message');
  const mediaKeys = ['directPath', 'mediaKey', 'mediaKeyTimestamp', 'fileSha256', 'fileEncSha256', 'fileLength', 'mimetype', 'caption', 'width',
    'height', 'seconds', 'ptt', 'gifPlayback', 'fileName', 'title', 'pageCount', 'isAnimated', 'jpegThumbnail', 'waveform'];
  const lists: Record<string, string[]> = {
    imageMessage: mediaKeys, videoMessage: mediaKeys, ptvMessage: mediaKeys, audioMessage: mediaKeys, documentMessage: mediaKeys,
    stickerMessage: mediaKeys, contactMessage: ['displayName', 'vcard'],
    locationMessage: ['degreesLatitude', 'degreesLongitude', 'name', 'address', 'url', 'jpegThumbnail'], extendedTextMessage: []
  };
  const kinds: Record<string, unknown> = {};
  for (const [name, allowed] of Object.entries(lists)) {
    const field = message.fields[name]!;
    const type = field.resolve().resolvedType as protobuf.Type;
    const id = (f: string) => type.fields[f]?.id ?? 0;
    kinds[name] = {
      field: field.id, allowed: Object.fromEntries(allowed.filter(f => type.fields[f]).map(f => [f, id(f)])),
      required: mediaKeys === allowed ? ['directPath', 'mediaKey', 'fileSha256', 'fileEncSha256'].map(id) : [],
      viewOnce: id('viewOnce'), isLive: name === 'locationMessage' ? id('isLive') : 0, contextInfo: id('contextInfo')
    };
  }
  write('content_fields.json', {
    message: { conversation: message.fields.conversation!.id, senderKeyDistributionMessage: message.fields.senderKeyDistributionMessage!.id,
      messageContextInfo: message.fields.messageContextInfo!.id },
    kinds
  });
}

// ---- The whole share ---------------------------------------------------------------------------

interface ShareScenario {
  name: string;
  requested: string[];
  addStartedAt?: number;
  count: 25 | 50 | 100;
  iq: Record<string, string>;
  journal: string[];
  archived?: ArchivedJSON[];
  phonePages?: string[][];
  devices: string[];
  dropEncrypt?: string[];
  pkmsg?: string[];
  ack?: (id: string, targets: string[]) => JNode;
  noticeError?: string;
}

async function runShare(s: ShareScenario) {
  const log: any = { calls: [], phone: [], uploads: [] };
  const listeners = new Set<(event: any) => void>();
  let groupReads = 0;
  capturedBundle = undefined;
  for (const key of Object.keys(uploadedMedia)) delete uploadedMedia[key];
  const socket = {
    user: { id: OWN.id, lid: OWN.lid },
    authState: { creds: { me: { id: OWN.id, lid: OWN.lid }, account: { details: Buffer.alloc(0) } } },
    ev: { on: (_: string, f: any) => listeners.add(f), off: (_: string, f: any) => listeners.delete(f) },
    async query(node: any) {
      if (node.tag === 'iq') {
        const kind = node.attrs.xmlns === 'w:g2' ? (groupReads++ && s.iq.groupReread ? 'groupReread' : 'group')
          : node.content[0].attrs.protocol ? 'accountProps' : 'groupProps';
        log.calls.push(kind);
        return unwire(s.iq[kind]!);
      }
      log.envelope = b64(b.encodeBinaryNode(node));
      const ack = (s.ack ?? ((id: string, targets: string[]) => n('ack', { class: 'message', id, from: GROUP, t: String(NOW), phash: b.generateParticipantHashV2(targets) })))(node.attrs.id, [...log.targets]);
      log.bundleAck = wire(ack);
      return unwire(log.bundleAck);
    },
    async getUSyncDevices(jids: string[], useCache: boolean, ignoreZeroDevices: boolean) {
      log.usync = { jids, useCache, ignoreZeroDevices };
      return s.devices.map(jid => ({ jid, user: b.jidDecode(jid)!.user, device: b.jidDecode(jid)!.device ?? 0 }));
    },
    async assertSessions() { return true; },
    async createParticipantNodes(targets: string[], message: any, extraAttrs: Record<string, string>, dsm: any) {
      log.targets = [...targets];
      log.bundle = encodeMessage(message);
      log.selfCopy = encodeMessage(dsm);
      const nodes = targets.filter(jid => !(s.dropEncrypt ?? []).includes(jid)).map(jid => ({
        tag: 'to', attrs: { jid }, content: [{ tag: 'enc', attrs: { v: '2', type: (s.pkmsg ?? []).includes(jid) ? 'pkmsg' : 'msg', ...extraAttrs }, content: Buffer.from('ciphertext:' + jid) }]
      }));
      return { nodes, shouldIncludeDeviceIdentity: nodes.some(node => node.content[0]!.attrs.type === 'pkmsg') };
    },
    waUploadToServer: async (path: string, options: { mediaType: string }) => {
      log.uploads.push(options.mediaType === 'group-history' ? 'group-history' : uploadRow);
      return uploadToServer(path, options);
    },
    async waitForMessage(id: string) {
      log.noticeAck = wire(n('ack', { class: 'message', id, from: GROUP, t: String(NOW), ...(s.noticeError ? { error: s.noticeError } : {}) }));
      return unwire(log.noticeAck);
    },
    async relayMessage(jid: string, message: any, options: { messageId: string }) {
      log.notice = { jid, id: options.messageId, message: encodeMessage(message) };
      return options.messageId;
    },
    async fetchMessageHistory(count: number, key: any, timestamp: number) {
      log.phone.push({ count, id: key.id, fromMe: !!key.fromMe, remoteJid: key.remoteJid, timestamp });
      const id = 'PEER' + log.phone.length;
      const rows = (s.phonePages?.[log.phone.length - 1] ?? []).map(decodeRow);
      setImmediate(() => { for (const listener of listeners) listener({ syncType: proto.HistorySync.HistorySyncType.ON_DEMAND, peerDataRequestSessionId: id, messages: rows }); });
      return id;
    }
  };
  const readers = s.archived ? {
    readArchived: async (_chat: string, window: { since: Date; until: Date; limit: number }) => {
      log.archiveWindow = { since: window.since.getTime() / 1000, until: window.until.getTime() / 1000, limit: window.limit };
      return s.archived!.map(r => toArchived(r));
    }
  } : {};
  const realNow = Date.now;
  Date.now = () => NOW * 1000;
  let result: any;
  try {
    const sent = await sendBaileysGroupHistory(stubbedBaileys as any, socket as any, GROUP, s.requested, s.count, s.journal.map(decodeRow), readers as any, s.addStartedAt);
    const { chatId: _c, requestedParticipantWids: _r, selectedMessageCount: _s, providerId: _p, ...rest } = sent as any;
    result = rest;
  } catch (error) {
    result = { error: (error as Error).message };
  } finally {
    Date.now = realNow;
  }
  const uploaded = log.uploads.filter((id: string) => id !== 'group-history').map((id: string) => {
    const file = Buffer.from('file:' + id);
    return { id, directPath: uploadedMedia[id].directPath, mediaKey: b64(sha('archived-key:' + id)), fileSha256: b64(sha(file)),
      fileEncSha256: b64(sha('enc:' + id)), fileLength: file.length, mediaKeyTimestamp: NOW };
  });
  return {
    name: s.name, requested: s.requested, ...(s.addStartedAt === undefined ? {} : { addStartedAt: s.addStartedAt }), count: s.count, iq: s.iq,
    journal: s.journal, archived: s.archived ?? null, phonePages: s.phonePages ?? [], devices: s.devices, dropEncrypt: s.dropEncrypt ?? [],
    pkmsg: s.pkmsg ?? [], bundleAck: log.bundleAck ?? null, noticeError: s.noticeError ?? '',
    expect: {
      result, calls: log.calls, usync: log.usync ?? null, targets: log.targets ?? null, envelope: log.envelope ?? null,
      bundle: log.bundle ?? null, selfCopy: log.selfCopy ?? null, plaintext: capturedBundle ? b64(inflateSync(capturedBundle)) : null,
      notice: log.notice ?? null, uploaded, phone: log.phone, archiveWindow: log.archiveWindow ?? null
    }
  };
}

async function shareFixture() {
  stanza = 100;
  const r = (fields: any) => encodeRow(row(fields));
  const journal = [
    r({ messageTimestamp: NOW - 4000, message: { conversation: 'first' } }),
    r({ messageTimestamp: NOW - 3000, key: { participant: B.lid }, message: { imageMessage: { ...mediaFields('e2e-image'), mimetype: 'image/jpeg', caption: 'pic' } } }),
    r({ messageTimestamp: NOW - 2500, key: { participant: C.lid }, message: { contactMessage: { displayName: 'Ana', vcard: 'BEGIN:VCARD\nEND:VCARD' } } }),
    r({ messageTimestamp: NOW - 2000, key: { fromMe: true, participant: undefined }, status: 2, message: { extendedTextMessage: { text: 'mine, quoted', contextInfo: { quotedMessage: { conversation: 'x' } } } } }),
    r({ messageTimestamp: NOW - 1500, message: { locationMessage: { degreesLatitude: -23.5, degreesLongitude: -46.6, name: 'Here' } } }),
    r({ messageTimestamp: NOW - 1000, key: { participant: '5511933333333:4@s.whatsapp.net' }, message: { documentMessage: { ...mediaFields('e2e-doc'), mimetype: 'application/pdf', fileName: 'a.pdf' } } }),
    r({ messageTimestamp: NOW - 900, message: { protocolMessage: { type: 0, key: { remoteJid: GROUP, id: '3EB00000000000000108' } } } }),
    r({ messageTimestamp: NOW - 950, message: { conversation: 'revoked' } })
  ];
  const lidDevices = [A.lid, '200000000000011:2@lid', OWN_LID, '200000000000001:7@lid', '200000000000001:8@lid'];
  const base = { requested: [A.pn], addStartedAt: NOW - 120, count: 25 as const, iq: { accountProps: ACCOUNT_ON, group: BASE_GROUP }, journal, devices: lidDevices, pkmsg: ['200000000000011:2@lid'] };
  const ack = (attrs: Record<string, string>) => (id: string, targets: string[]) =>
    n('ack', { class: 'message', id, from: GROUP, t: String(NOW), phash: b.generateParticipantHashV2(targets), ...attrs });
  const anchorJournal = [...journal, r({ messageTimestamp: NOW - 40, message: { conversation: 'after the join' } })];
  const phoneRows = [
    r({ messageTimestamp: NOW - 20000, key: { participant: C.lid }, message: { conversation: 'from the phone' } }),
    r({ messageTimestamp: NOW - 19000, key: { participant: C.lid }, message: { extendedTextMessage: { text: 'phone link' } } }),
    encodeRow({ ...row({ messageTimestamp: NOW - 18000, message: { conversation: 'other chat' } }), key: { remoteJid: OTHER_GROUP, id: 'OTHER', participant: C.lid } })
  ];
  const archived: ArchivedJSON[] = [
    { id: archivedId(false, '3EB00000000000000101', A.lid), fromMe: false, timestamp: NOW - 4000, authorWid: A.lid, text: 'first' },
    { id: archivedId(false, 'ARCHTEXT1', A.lid), fromMe: false, timestamp: NOW - 5000, authorWid: A.lid, text: 'archived text' },
    { id: archivedId(false, 'ARCHIMG1', '5511922222222@c.us'), fromMe: false, timestamp: NOW - 6000, text: 'archived photo', media: { kind: 'image', mimeType: 'image/jpeg' } },
    { id: archivedId(true, 'ARCHDOC1', OWN_PN), fromMe: true, timestamp: NOW - 7000, text: '', media: { kind: 'document', mimeType: 'application/pdf', filename: 'old.pdf' } },
    { id: archivedId(false, '3EB00000000000000108', A.lid), fromMe: false, timestamp: NOW - 950, text: 'revoked live, kept by the archive' },
    { id: archivedId(false, 'ARCHBAD', 'nobody'), fromMe: false, timestamp: NOW - 8000, text: 'unaddressable' }
  ];
  const scenarios: ShareScenario[] = [
    { ...base, name: 'journal only' },
    { ...base, name: 'archive, archived media and the phone', count: 50, journal: anchorJournal, archived, phonePages: [phoneRows] },
    { ...base, name: 'phone number group, no new sessions', iq: { accountProps: ACCOUNT_ON, group: record([{ jid: OWN_PN, type: 'admin' }, { jid: A.pn, join_time: String(NOW - 60) }, { jid: B.pn, join_time: String(NOW - 30) }], { attrs: { addressing_mode: 'pn' } }) },
      requested: [A.pn, B.pn], devices: [A.pn, '5511911111111:3@s.whatsapp.net', B.pn, OWN_PN, '5511900000001:7@s.whatsapp.net', '5511900000001:9@s.whatsapp.net'], pkmsg: [] },
    { ...base, name: 'disappearing group skips the archive', iq: { accountProps: ACCOUNT_ON, group: record([OWN_ROW, member(A, { join_time: String(NOW - 60) })], { children: [n('ephemeral', { expiration: '604800' })] }) }, archived },
    { ...base, name: 'history disabled', iq: { accountProps: ACCOUNT_OFF, groupProps: GROUP_OFF } },
    { ...base, name: 'no receivers', requested: [C.lid] },
    { ...base, name: 'no participants', requested: [] },
    { ...base, name: 'no messages', journal: [r({ messageTimestamp: NOW - 10, message: { conversation: 'after' } })] },
    { ...base, name: 'device of a member who is no receiver', devices: [...lidDevices, C.lid] },
    { ...base, name: 'receiver without devices', devices: [OWN_LID, '200000000000001:8@lid'] },
    { ...base, name: 'a device was not encrypted for', dropEncrypt: ['200000000000001:8@lid'] },
    { ...base, name: 'membership changed during the upload', iq: { ...base.iq, groupReread: record([OWN_ROW, member(A, { join_time: String(NOW - 60), group_history_sent: 'true' })]) } },
    { ...base, name: 'addressing changed during the upload', iq: { ...base.iq, groupReread: record([OWN_ROW, member(A, { join_time: String(NOW - 60) })], { attrs: { addressing_mode: 'pn' } }) } },
    { ...base, name: 'join time changed during the upload', iq: { ...base.iq, groupReread: record([OWN_ROW, member(A, { join_time: String(NOW - 50) })]) } },
    { ...base, name: 'ack is a receipt', ack: (id: string) => n('receipt', { id, from: GROUP }) },
    { ...base, name: 'ack for another message', ack: (_id: string, targets: string[]) => n('ack', { class: 'message', id: '3EB0OTHER', from: GROUP, phash: b.generateParticipantHashV2(targets) }) },
    { ...base, name: 'ack from another chat', ack: (id: string) => n('ack', { class: 'message', id, from: OTHER_GROUP }) },
    { ...base, name: 'ack with error 479', ack: ack({ error: '479' }) },
    { ...base, name: 'ack with code and error type', ack: ack({ code: '500', type: 'error' }) },
    { ...base, name: 'ack with error type only', ack: ack({ type: 'error' }) },
    { ...base, name: 'ack with a non-status error', ack: ack({ error: 'bad-request' }) },
    { ...base, name: 'ack for another device list', ack: ack({ phash: '2:AAAAAA' }) },
    { ...base, name: 'ack without phash', ack: (id: string) => n('ack', { class: 'message', id, from: GROUP }) },
    { ...base, name: 'notice rejected', noticeError: '421' }
  ];
  const out = [];
  for (const s of scenarios) out.push(await runShare(s));
  write('share.json', { now: NOW, group: GROUP, own: OWN, scenarios: out });
}

selectionFixture();
await audienceFixture();
await archivedFixture();
devicesFixture();
hashFixture();
stanzaIdFixture();
await messagesFixture();
contentFieldsFixture();
await shareFixture();
rmSync(tmp, { recursive: true, force: true });
console.log('wrote', OUT);
