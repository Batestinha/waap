import { randomUUID } from 'node:crypto';
import type { CDPSession, Page } from 'puppeteer';
import { z } from 'zod';

/** These are the public interface controller and helpers shipped by the pinned client. */
export async function openWhatsAppWebChat(
  page: Page,
  chatId: string,
  panel: 'chat' | 'info' | 'search',
  check: () => void
): Promise<void> {
  const hasHelpers = await page.evaluate(() => {
    const helpers = (window as unknown as { WWebJS?: { getChat?: unknown } }).WWebJS;
    return typeof helpers?.getChat === 'function';
  });
  check();
  if (!hasHelpers) {
    const { LoadUtils } = require('whatsapp-web.js/src/util/Injected/Utils') as { LoadUtils: () => void };
    await page.evaluate(LoadUtils);
    check();
  }
  const InterfaceController = require('whatsapp-web.js/src/util/InterfaceController') as new (options: { pupPage: Page }) => {
    openChatWindow(chatId: string): Promise<unknown>;
    openChatDrawer(chatId: string): Promise<unknown>;
    openChatSearch(chatId: string): Promise<unknown>;
  };
  const id = chatId.replace(/@s\.whatsapp\.net$/, '@c.us');
  const controller = new InterfaceController({ pupPage: page });
  await controller.openChatWindow(id);
  check();
  if (panel === 'info') await controller.openChatDrawer(id);
  if (panel === 'search') await controller.openChatSearch(id);
  check();
}

// Runs in either browser. Build a tree with formatting elements and text only.
// Parsing into a template keeps loading and scripting disabled.
export function sanitizeViewerHtml(input: string): string {
  const template = document.createElement('template');
  template.innerHTML = input.slice(0, 65536);
  const allowed = new Set(['P', 'DIV', 'BR', 'STRONG', 'B', 'EM', 'I', 'U', 'S', 'CODE', 'PRE', 'OL', 'UL', 'LI', 'BLOCKQUOTE', 'SPAN']);
  for (const el of Array.from(template.content.querySelectorAll('*')).reverse()) {
    if (['STYLE', 'SCRIPT', 'IFRAME', 'TEMPLATE', 'SVG', 'MATH', 'OBJECT'].includes(el.tagName)) el.remove();
    else if (!allowed.has(el.tagName)) el.replaceWith(...Array.from(el.childNodes));
    else for (const name of el.getAttributeNames()) el.removeAttribute(name);
  }
  return template.innerHTML;
}

export const pasteSchema = z.object({ text: z.string().max(65536), html: z.string().max(65536) });
export async function pasteFormatted(page: Page, raw: unknown, authorize: () => void) {
  const { text, html } = pasteSchema.parse(raw);
  const clean = await page.evaluate(sanitizeViewerHtml, html);
  authorize();
  await page.evaluate(async payload => {
    if (location.origin !== 'https://web.whatsapp.com') throw new Error('Wrong clipboard origin');
    await navigator.clipboard.write([new ClipboardItem({ 'text/plain': new Blob([payload.text], { type: 'text/plain' }),
      'text/html': new Blob([payload.html], { type: 'text/html' }) })]);
  }, { text, html: clean });
  authorize();
  await page.keyboard.down('Control');
  try {
    authorize();
    await page.keyboard.press('v');
  } finally {
    await page.keyboard.up('Control').catch(() => undefined);
  }
}

export async function copyFormatted(page: Page, authorize: () => void) {
  const selection = await page.evaluate(() => {
    if (location.origin !== 'https://web.whatsapp.com') return { text: '', html: '' };
    const active = document.activeElement;
    if (active instanceof HTMLTextAreaElement || (active instanceof HTMLInputElement && ['text', 'search'].includes(active.type))) {
      const text = active.value.slice(active.selectionStart ?? 0, active.selectionEnd ?? 0).slice(0, 65536);
      const span = document.createElement('span'); span.textContent = text;
      return { text, html: span.innerHTML };
    }
    const range = window.getSelection();
    if (!range?.rangeCount || range.isCollapsed) return { text: '', html: '' };
    const div = document.createElement('div');
    div.append(range.getRangeAt(0).cloneContents());
    return { text: (range.toString() || '').slice(0, 65536), html: div.innerHTML.slice(0, 65536) };
  });
  const html = await page.evaluate(sanitizeViewerHtml, selection.html);
  authorize();
  return { text: selection.text, html };
}

export async function copyClipboardImage(page: Page, authorize: () => void) {
  const encoded = await page.evaluate(async () => {
    if (location.origin !== 'https://web.whatsapp.com') throw new Error('Clipboard unavailable.');
    const items = await navigator.clipboard.read();
    const item = items.find(entry => entry.types.includes('image/png'));
    if (!item) throw new Error('Copy an image in WhatsApp first.');
    const blob = await item.getType('image/png');
    if (blob.size > 8 * 1024 * 1024) throw new Error('This image exceeds the clipboard limit.');
    return new Promise<string>((resolve, reject) => {
      const read = new FileReader();
      read.onload = () => resolve(String(read.result).split(',')[1] ?? '');
      read.onerror = () => reject(new Error('Image clipboard unavailable.'));
      read.readAsDataURL(blob);
    });
  });
  authorize();
  return Buffer.from(encoded, 'base64');
}

export class WhatsAppWebSemantics {
  private snapshots = new WeakMap<object, { cdp: CDPSession; nodes: Map<string, number> }>();
  async tree(viewer: object, cdp: CDPSession, authorize: () => void) {
    const { nodes } = await cdp.send('Accessibility.getFullAXTree', { depth: 16 });
    authorize();
    const actions = new Map<string, number>();
    const items = [];
    for (const node of nodes) {
      if (items.length >= 300) break;
      const role = node.role?.value;
      const name = node.name?.value;
      if (node.ignored || typeof role !== 'string' || typeof name !== 'string' || !name) continue;
      const id = randomUUID();
      const states: Record<string, string | boolean> = {};
      for (const prop of node.properties ?? []) {
        if (['focused', 'focusable', 'checked', 'disabled', 'expanded', 'selected', 'pressed'].includes(prop.name) &&
            ['boolean', 'string'].includes(typeof prop.value.value)) states[prop.name] = prop.value.value;
      }
      if (node.backendDOMNodeId && !states.disabled && (states.focusable || ['button', 'link', 'tab', 'menuitem'].includes(role))) {
        actions.set(id, node.backendDOMNodeId);
      }
      items.push({ id, role, name: name.slice(0, 512), states, actionable: actions.has(id) });
    }
    this.snapshots.set(viewer, { cdp, nodes: actions });
    return { items };
  }
  async act(viewer: object, page: Page, cdp: CDPSession, raw: unknown, authorize: () => void) {
    const { id, action } = z.object({ id: z.string().uuid(), action: z.enum(['focus', 'activate']) }).parse(raw);
    const snapshot = this.snapshots.get(viewer);
    const node = snapshot?.nodes.get(id);
    if (!node || snapshot?.cdp !== cdp) throw new Error('Refresh the semantic view to use this control.');
    authorize();
    await cdp.send('DOM.focus', { backendNodeId: node });
    authorize();
    if (action === 'activate') await page.keyboard.press('Enter');
    return { accepted: true };
  }
}
