import type { CDPSession } from 'puppeteer';

const binding = '__wabpWorkspaceEvent';
const source = `(() => {
  if (window !== top || location.origin !== 'https://web.whatsapp.com' || window.__wabpExternalLinks) return;
  window.__wabpExternalLinks = true;
  const send = data => window.${binding}(JSON.stringify(data));
  document.addEventListener('click', e => {
    if (!e.isTrusted) return;
    const link = e.composedPath().find(el => el instanceof HTMLAnchorElement);
    if (!link?.href) return;
    const url = new URL(link.href, location.href);
    if (url.origin === location.origin || !['http:','https:'].includes(url.protocol)) return;
    e.preventDefault(); e.stopImmediatePropagation(); send({kind:'external',url:url.href.slice(0,2048)});
  }, true);
})();`;

export async function attachViewerEvents(cdp: CDPSession, receive: (data: unknown) => void) {
  const frame = (await cdp.send('Page.getFrameTree')).frameTree.frame.id;
  let context: number | undefined;
  cdp.on('Runtime.executionContextCreated', event => {
    if (event.context.origin === 'https://web.whatsapp.com' && event.context.auxData?.frameId === frame && event.context.auxData.isDefault) context = event.context.id;
  });
  cdp.on('Runtime.executionContextsCleared', () => { context = undefined; });
  cdp.on('Runtime.bindingCalled', event => {
    if (event.executionContextId !== context || event.name !== binding || event.payload.length > 4096) return;
    try { receive(JSON.parse(event.payload)); } catch { /* Unknown browser event. */ }
  });
  await cdp.send('Runtime.enable');
  await cdp.send('Runtime.addBinding', { name: binding });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source });
  await cdp.send('Runtime.evaluate', { expression: source });
}
