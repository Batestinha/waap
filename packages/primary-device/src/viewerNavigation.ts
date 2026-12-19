import type { ViewportChatPanel, ViewportChatTarget } from '../../primary-device-protocol/src';
import { Adb, shellQuote } from './adb';
import { onScreen, type Ui, type UiNode } from './ui';

type WhatsAppPackage = 'com.whatsapp' | 'com.whatsapp.w4b';
type Display = { width: number; height: number };
type CheckControl = () => Promise<string>;

const CHAT_TITLE = ['conversation_contact_name'];
const CHAT_INFO = ['contact_info_root', 'contact_info_container', 'group_chat_info_layout_root', 'group_chat_info_layout'];
const CHAT_INFO_ACTIVITIES = new Set(['com.whatsapp.chatinfo.ContactInfoActivity', 'com.whatsapp.chatinfo.group.GroupChatInfoActivity']);
const SEARCH_PANEL = ['conversation_search_fragment_holder', 'improved_conversation_search_view', 'search_src_text'];
const OVERFLOW = ['More options', 'Mais opções', 'Más opciones', 'المزيد من الخيارات'];
const SEARCH = ['Search', 'Pesquisar', 'Buscar', 'بحث'];
const INFO_CONTROLS = {
  media: { ids: ['chat_info_media_card_view', 'media_card_title'], labels: ['Media, links, and docs', 'Media, links and docs', 'Multimédia, ligações e documentos', 'Archivos, enlaces y docs.', 'الوسائط والروابط والمستندات'] },
  starred: { ids: ['starred_messages_count'], labels: ['Starred messages', 'Mensagens com estrela', 'Mensajes destacados', 'الرسائل المميزة بنجمة'] },
  privacy: { ids: ['advanced_privacy_preference'], labels: ['Advanced chat privacy', 'Privacidade avançada da conversa', 'Privacidad avanzada del chat', 'خصوصية الدردشة المتقدمة'] },
  security: { ids: ['encryption_info', 'contact_info_security_card'], labels: ['Encryption', 'Encriptação', 'Cifrado', 'التشفير'] },
  report: { ids: ['report_group_btn', 'report_contact_btn', 'unified_report_contact_btn', 'block_and_report_contact_card'], labels: ['Report group', 'Report contact', 'Denunciar grupo', 'Denunciar contacto', 'الإبلاغ عن المجموعة', 'الإبلاغ عن جهة الاتصال'] },
  lock: { ids: ['chat_lock_view', 'chat_lock_privacy_preference'], labels: ['Chat lock', 'Bloqueio da conversa', 'Bloquear chat', 'قفل الدردشة'] }
} satisfies Record<Exclude<ViewportChatPanel, 'chat' | 'info' | 'search'>, { ids: readonly string[]; labels: readonly string[] }>;

function visible(nodes: UiNode[], pkg: WhatsAppPackage, display: Display): UiNode[] {
  return nodes.filter(node => node.pkg === pkg && node.enabled && onScreen(node, display.width, display.height));
}

function findNode(nodes: UiNode[], pkg: WhatsAppPackage, ids: readonly string[], labels: readonly string[] = []): UiNode | undefined {
  for (const id of ids) {
    const matches = nodes.filter(node => node.id === pkg + ':id/' + id);
    if (matches.length === 1) return matches[0];
  }
  const matches = nodes.filter(node => labels.includes(node.text.trim()) || labels.includes(node.desc.trim()));
  return matches.length === 1 ? matches[0] : undefined;
}

function normalizedTitle(title: string): string {
  return title.normalize('NFC').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/gu, ' ').trim();
}

function isChatInfoActivity(component: string, app: WhatsAppPackage): boolean {
  const activity = component.slice(app.length + 1);
  return CHAT_INFO_ACTIVITIES.has(activity.startsWith('.') ? app + activity : activity);
}

export class AndroidViewerNavigation {
  constructor(private readonly adb: Adb, private readonly ui: Ui) {}

  async openChat(user: number, app: WhatsAppPackage, number: string): Promise<void> {
    if (!/^[1-9]\d{6,14}$/.test(number)) throw new Error('This Android chat requires a verified phone number.');
    // Pass the phone number over stdin, and restrict resolution to the verified WhatsApp app.
    const uri = shellQuote('whatsapp://send?phone=' + number);
    await this.start(user, app, '-a android.intent.action.VIEW -d ' + uri + ' -p ' + app);
  }

  async openPanel(user: number, app: WhatsAppPackage, target: ViewportChatTarget, display: Display,
    check: CheckControl): Promise<ViewportChatPanel> {
    const phone = /^([1-9]\d{6,14})@(s\.whatsapp\.net|c\.us)$/.exec(target.chatId)?.[1];
    if (!phone && !target.title) throw new Error('The requested Android chat could not be verified.');
    const foreground = await check();
    if (target.panel === 'search' && isChatInfoActivity(foreground, app)) {
      // Reopening the same conversation can reuse its task while the information screen is still on top.
      await this.ui.key('KEYCODE_BACK');
      await check();
    }
    if (phone) {
      await this.openChat(user, app, phone);
    } else {
      // The app exports its launcher conversation activity. Use the exact account-scoped chat ID.
      await this.start(user, app, '-a com.whatsapp.Conversation -n ' + app +
        '/com.whatsapp.Conversation --es jid ' + shellQuote(target.chatId));
    }

    const snapshot = (nodes: UiNode[]) => visible(nodes, app, display);
    const chatHeader = (nodes: UiNode[]) => {
      const title = findNode(nodes, app, CHAT_TITLE);
      if (!title) return undefined;
      if (target.title && normalizedTitle(title.text || title.desc) !== normalizedTitle(target.title)) return undefined;
      return title;
    };
    const search = target.panel === 'search';
    const header = await this.ui.waitFor(nodes => chatHeader(snapshot(nodes)), 5_000, 'the requested WhatsApp conversation', search);
    await check();
    if (target.panel === 'chat') return 'chat';

    if (target.panel === 'search') {
      const control = await this.ui.waitFor(nodes => {
        const controls = snapshot(nodes);
        if (!chatHeader(controls)) return undefined;
        const button = findNode(controls, app, ['menuitem_search'], SEARCH);
        if (button) return { button, overflow: false };
        const more = findNode(controls, app, [], OVERFLOW);
        return more ? { button: more, overflow: true } : undefined;
      }, 3_000, 'the Android conversation search control', true);
      let button = control.button;
      if (control.overflow) {
        await this.click(app, button, display, check, true);
        button = await this.ui.waitFor(nodes => findNode(snapshot(nodes), app, ['menuitem_search'], SEARCH), 2_500, 'the conversation search control', true);
      }
      await this.click(app, button, display, check, true);
      await this.ui.waitFor(nodes => findNode(snapshot(nodes), app, SEARCH_PANEL), 3_000, 'the Android conversation search panel', true);
      return 'search';
    }

    await this.click(app, header, display, check);
    const info = await this.ui.waitFor(async nodes => {
      const visibleNodes = snapshot(nodes);
      const foreground = await check();
      return isChatInfoActivity(foreground, app) || findNode(visibleNodes, app, CHAT_INFO) ? visibleNodes : undefined;
    }, 4_000, 'the Android chat information panel');
    if (target.panel === 'info') return 'info';

    const control = INFO_CONTROLS[target.panel];
    let nodes = info;
    for (let attempt = 0; attempt < 4; attempt++) {
      const foreground = await check();
      if (findNode(nodes, app, control.ids, control.labels)) return target.panel;
      const pane = findNode(nodes, app, CHAT_INFO);
      if ((!pane && !isChatInfoActivity(foreground, app)) || attempt === 3) break;
      const [left, top, right, bottom] = pane?.bounds ?? [0, 0, display.width, display.height];
      if (bottom - top < 200) break;
      await this.ui.swipe(Math.floor((left + right) / 2), Math.round(top + (bottom - top) * 0.8), Math.round(top + (bottom - top) * 0.25));
      nodes = snapshot(await this.ui.snapshot());
    }
    return 'info';
  }

  private async click(app: WhatsAppPackage, node: UiNode, display: Display, check: CheckControl, activeOnly = false): Promise<void> {
    await check();
    const outcome = await this.ui.act(app, node.id ? 'id' : node.desc ? 'desc' : 'text', node.id || node.desc || node.text, 'click', undefined, activeOnly);
    if (outcome === 'done') return;
    let target = node;
    if (activeOnly || outcome !== 'refused') {
      // WhatsApp Business can expose the same resource ID in an off-screen accessibility node.
      // Only use coordinates when a fresh snapshot still contains one visible instance of the control.
      const current = visible(await this.ui.snapshot(activeOnly), app, display).filter(candidate =>
        candidate.id === node.id && candidate.text === node.text && candidate.desc === node.desc);
      if (current.length !== 1) throw new Error('The requested Android control changed.');
      target = current[0]!;
    }
    await check();
    await this.ui.tap(target);
  }

  private async start(user: number, app: WhatsAppPackage, intent: string): Promise<void> {
    const command = 'am start -W --user ' + user + ' ' + intent;
    const result = await this.adb.shell(['sh'], { input: command + '\n', timeoutMs: 8000 });
    if (result.code !== 0 || !/^Status: ok\s*$/m.test(result.stdout) ||
        !result.stdout.split('\n').some(line => line.startsWith('Activity: ' + app + '/'))) {
      throw new Error('WhatsApp could not open this chat on the Primary device.');
    }
  }
}
