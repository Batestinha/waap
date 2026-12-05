import { readFile } from 'node:fs/promises';
import type { PrivateProbePage } from './privateProbes';
import type { ChatMessageFetchOptions } from './transportTypes';

// Puppeteer runs the callbacks below in the linked browser, where the pinned WA-JS bundle exports WPP.
declare const WPP: typeof import('@wppconnect/wa-js');
let bundle: Promise<string> | undefined;
const installing = new WeakMap<PrivateProbePage, Promise<void>>();

async function install(page: PrivateProbePage): Promise<void> {
  const present = await page.evaluate(() => {
    if (typeof WPP !== 'undefined') return true;
    Object.assign(window, { WPPConfig: { ...(window as any).WPPConfig, disableGoogleAnalytics: true } });
    return false;
  });
  if (present) return;
  bundle ??= readFile(require.resolve('@wppconnect/wa-js'), 'utf8').catch(error => { bundle = undefined; throw error; });
  // Puppeteer also accepts a script string. Installing through evaluate works under the viewer's page CSP.
  const browser = page as unknown as { evaluate(source: string): Promise<void> };
  await browser.evaluate(await bundle + '\n;void 0;');
}

async function ready(page: PrivateProbePage, timeoutMs = 30_000, pairing = false): Promise<void> {
  const pending = installing.get(page) ?? install(page);
  installing.set(page, pending);
  try { await pending; } finally { if (installing.get(page) === pending) installing.delete(page); }
  await page.evaluate(async (timeout: number, beforeLogin: boolean) => {
    const deadline = Date.now() + timeout;
    while (!(beforeLogin ? WPP.isInjected : WPP.isReady)) {
      if (Date.now() >= deadline) throw new Error('WA-JS was unavailable before the WhatsApp page readiness deadline.');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }, timeoutMs, pairing);
}

export interface WebParticipantAdd {
  code: number;
  message: string;
  invite_code: string | null;
  invite_code_exp: number | null;
}

type WebMutation =
  | { kind: 'pair'; phone: string; notify: boolean }
  | { kind: 'add'; group: string; participant: string }
  | { kind: 'invite'; group: string; participant: string; code: string; expiration: number; caption: string };

// Preserve numeric provider rejections across Puppeteer's serialization boundary, including thrown plain objects.
async function mutate(page: PrivateProbePage, input: WebMutation): Promise<string | WebParticipantAdd | boolean> {
  const result = await page.evaluate(async (action: WebMutation) => {
    try {
      if (action.kind === 'pair') {
        return { value: await WPP.conn.genLinkDeviceCodeForPhoneNumber(action.phone, action.notify) };
      }
      if (action.kind === 'add') {
        if (!await WPP.group.iAmAdmin(action.group)) throw new Error('The linked WhatsApp account is not a group admin.');
        const ids = new Set([action.participant]);
        const aliases = await WPP.contact.getPnLidEntry(action.participant);
        if (aliases.lid) ids.add(aliases.lid._serialized);
        if (aliases.phoneNumber) ids.add(aliases.phoneNumber._serialized);
        const members = await WPP.group.getParticipants(action.group);
        if (members.some(member => ids.has(member.id.toString()))) {
          return { value: { code: 409, message: 'Already a group participant.', invite_code: null, invite_code_exp: null } };
        }
        const rows = await WPP.group.addParticipants(action.group, action.participant);
        const match = Object.values(rows).find(row => ids.has(row.wid));
        if (!match || !Number.isSafeInteger(match.code) || match.code <= 0) throw new Error('Missing WhatsApp participant add receipt.');
        return { value: match };
      }
      if (!action.code || !Number.isSafeInteger(action.expiration) || action.expiration <= Date.now() / 1000) {
        throw new Error('The private invitation has no current recipient invitation code and expiry.');
      }
      const sent = await WPP.chat.sendGroupInviteMessage(action.participant, { groupId: action.group, inviteCode: action.code,
        inviteCodeExpiration: action.expiration, caption: action.caption, waitForAck: true });
      return { value: Boolean(sent.id && (sent.ack >= 1 || sent.sendMsgResult?.messageSendResult === 'OK')) };
    } catch (error) {
      const e = error as any;
      const status = Number(e?.statusCode ?? e?.status ?? e?.type?.code ?? e?.type?.value?.code ?? e?.code);
      return { error: String(e?.message || e?.type?.text || e?.type?.value?.text || e?.text || e?.name || 'WhatsApp rejected the request'),
        status: Number.isSafeInteger(status) && status > 0 ? status : undefined };
    }
  }, input);
  if ('error' in result) {
    const prefix = input.kind === 'pair' ? 'WhatsApp rejected pairing code request' : 'WhatsApp rejected the group request';
    const detail = result.status ? `${result.error} (${result.status}).` : result.error;
    throw Object.assign(new Error(`${prefix}: ${detail}${result.status === 429 ? ' Wait before trying again.' : ''}`), { statusCode: result.status });
  }
  return result.value;
}

export const whatsappWebLibrary = {
  async nativeAccount(page: PrivateProbePage, operation: import('../whatsappControls/accountOperations').NativeAccountOperation) {
    await ready(page);
    return page.evaluate(async (op: typeof operation) => {
      const account = WPP.whatsapp.functions;
      if (op.kind === 'about.legacySet') {
        if (!await WPP.profile.setMyStatus(op.text)) throw new Error('Legacy About update was declined.');
        return {requested:true};
      }
      if (op.kind === 'status.audience.saved') {
        const mode = await account.getStatusPrivacySetting();
        return {savedMode:mode,effectiveAudienceVerified:false};
      }
      if (op.kind === 'status.audience.set') {
        const list = op.contacts.map(id => WPP.whatsapp.WidFactory.createWid(id));
        await account.setStatusPrivacyConfig({setting:op.mode,list});
        return {requestedMode:op.mode,effectiveAudienceVerified:false};
      }
      throw new Error('Unsupported Web account operation.');
    }, operation);
  },
  async carouselImagesAvailable(page: PrivateProbePage, chatId: string, imageIds: string[]): Promise<boolean> {
    await ready(page);
    return page.evaluate((chat: string, ids: string[]) => ids.every(id => {
      const image = WPP.whatsapp.MsgStore.get(WPP.whatsapp.MsgKey.fromString(id));
      return image?.type === 'image' && image.id.remote.toString() === chat;
    }), chatId, imageIds);
  },
  async carousel(page: PrivateProbePage, chatId:string, operation: Extract<import('../whatsappControls/nativeWebMessages').NativeWebMessage,{kind:'carousel'}>, stanzaId?: string) {
    await ready(page);
    return page.evaluate(async (chat:string, op:typeof operation, stanza?: string) => {
      const cards = op.cards.map(card => {
        const image=WPP.whatsapp.MsgStore.get(WPP.whatsapp.MsgKey.fromString(card.imageId));
        if (!image || image.id.remote.toString()!==chat || image.type!=='image')
          throw new Error('Choose a loaded image message from this conversation.');
        return {image,description:card.description,buttons:card.choices.map(b=>({id:b.id,text:b.title}))};
      });
      const result=await WPP.chat.sendCarouselMessage(chat,{body:op.body,cards,
        ...(stanza ? { messageId: WPP.whatsapp.MsgKey.fromString('true_' + chat + '_' + stanza) } : {}) });
      return {messageId:result.id};
    },chatId,operation,stanzaId);
  },
  async pairingCode(page: PrivateProbePage, phone: string, notify: boolean, timeoutMs: number): Promise<string> {
    await ready(page, timeoutMs, true);
    const code = await mutate(page, { kind: 'pair', phone, notify });
    if (typeof code !== 'string' || !code.trim()) throw new Error('WhatsApp returned an empty pairing code.');
    return code;
  },
  async addParticipant(page: PrivateProbePage, group: string, participant: string): Promise<WebParticipantAdd> {
    await ready(page);
    const row = await mutate(page, { kind: 'add', group, participant });
    if (typeof row !== 'object') throw new Error('Invalid WhatsApp participant add receipt.');
    return row;
  },
  async inviteParticipant(page: PrivateProbePage, group: string, participant: string, code: string, expiration: number, caption = '') {
    await ready(page);
    return await mutate(page, { kind: 'invite', group, participant, code, expiration, caption }) === true;
  },
  async keepMessage(page: PrivateProbePage, chatId: string, messageId: string, keep: boolean): Promise<void> {
    await ready(page);
    await page.evaluate(async (input: { chatId: string; messageId: string; keep: boolean }) => {
      const message = await WPP.chat.getMessageById(input.messageId);
      if (!message || message.id.remote.toString() !== input.chatId || !message.isEphemeral || message.isViewOnce) {
        throw new Error('Choose an eligible disappearing message from this conversation.');
      }
      await WPP.chat.keepMessage(message.id, input.keep);
    }, { chatId, messageId, keep });
  },
  async pollVotes(page: PrivateProbePage, id: string) {
    await ready(page);
    return page.evaluate(async (pollId: string) => {
      const result = await WPP.chat.getVotes(pollId);
      return result.votes.map(vote => ({ parentMessage: { id: { _serialized: result.msgId.toString(), remote: result.chatId.toString() } },
        voter: vote.sender.toString(), timestamp: vote.timestamp,
        selectedOptions: vote.selectedOptions.filter(option => option != null).map(option =>
          typeof option === 'number' ? { localId: option } : option) }));
    }, id);
  },
  async chats(page: PrivateProbePage) {
    await ready(page);
    return page.evaluate(async () => (await WPP.chat.list()).map(chat => ({ id: { _serialized: chat.id.toString() },
      isGroup: chat.id.isGroup(), name: chat.formattedTitle || chat.name || chat.contact?.name, timestamp: chat.t })));
  },
  async messages(page: PrivateProbePage, chatId: string, options: ChatMessageFetchOptions) {
    await ready(page);
    return page.evaluate(async (group: string, limit: number | undefined, fromMe: boolean | undefined) => {
      const messages = new Map<string, any>();
      const seen = new Set<string>();
      let anchor: string | undefined;
      // WA-JS pages before a message ID. Keep paging when filtering removes newer messages.
      do {
        const count = limit ? Math.min(100, Math.max(20, limit - messages.size)) : -1;
        const page = await WPP.chat.getMessages(group, { count, direction: 'before', ...(anchor ? { id: anchor } : {}) });
        if (!page.length) break;
        const ordered = [...page].sort((a, b) => Number(a.t) - Number(b.t));
        let oldest: string | undefined;
        for (const msg of ordered) {
          const id = msg.id?._serialized;
          if (!id || seen.has(id)) continue;
          seen.add(id);
          oldest ??= id;
          if (msg.isNotification || (fromMe !== undefined && msg.id?.fromMe !== fromMe)) continue;
          // WA-JS can return a cached MsgModel. Its body and timestamp live behind accessors.
          const model = msg as typeof msg & { serialize?: () => Record<string, unknown>; attributes?: Record<string, unknown> };
          const data = typeof model.serialize === 'function' ? model.serialize() : model.attributes ?? msg;
          messages.set(id, { ...data, t: msg.t, body: msg.body, type: msg.type, ack: msg.ack,
            id: { id: msg.id?.id, fromMe: msg.id?.fromMe, _serialized: id, remote: msg.id?.remote?.toString(),
              ...(msg.id?.participant ? { participant: msg.id.participant.toString() } : {}) },
            from: msg.from?.toString(), to: msg.to?.toString(), author: msg.author?.toString() });
        }
        if (!oldest || page.length < count) break;
        anchor = oldest;
      } while (limit && messages.size < limit);
      const result = [...messages.values()].sort((a, b) => Number(a.t) - Number(b.t));
      return limit ? result.slice(-limit) : result;
    }, chatId, options.limit, options.fromMe);
  }
};
