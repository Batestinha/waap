import type { CDPSession } from 'puppeteer';

const BINDING = '__wabpViewerCopy';
const SOURCE = `(() => {
  if (window.top !== window || location.origin !== 'https://web.whatsapp.com' || window.__wabpViewerCopyInstalled) return;
  window.__wabpViewerCopyInstalled = true;
  const emit = text => {
    if (document.hasFocus() && navigator.userActivation.isActive && typeof text === 'string' && text.length && text.length <= 65536) window.${BINDING}(text);
  };
  if (navigator.clipboard?.writeText) {
    const original = navigator.clipboard.writeText.bind(navigator.clipboard);
    navigator.clipboard.writeText = text => { emit(String(text)); return original(text); };
  }
  document.addEventListener('copy', event => queueMicrotask(() => emit(event.clipboardData?.getData('text/plain') || window.getSelection()?.toString() || '')));
})();`;

/** Forward explicit native Copy actions; never poll or read the host clipboard. */
export async function attachWhatsAppWebClipboard(cdp: CDPSession, copied: (text: string) => void): Promise<void> {
  const { frameTree } = await cdp.send('Page.getFrameTree');
  let contextId: number | undefined;
  cdp.on('Runtime.executionContextCreated', ({ context }) => {
    if (context.auxData?.isDefault && context.auxData.frameId === frameTree.frame.id) contextId = context.id;
  });
  cdp.on('Runtime.executionContextsCleared', () => { contextId = undefined; });
  cdp.on('Runtime.bindingCalled', event => {
    if (event.name === BINDING && event.executionContextId === contextId && event.payload.length > 0 && event.payload.length <= 65536) copied(event.payload);
  });
  await cdp.send('Runtime.enable');
  await cdp.send('Runtime.addBinding', { name: BINDING });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: SOURCE });
  await cdp.send('Runtime.evaluate', { expression: SOURCE });
}
