import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { attachWhatsAppWebClipboard } from '../src/platform/operatorConsole/whatsappWebClipboard';

it('accepts bounded clipboard text only from the current main-frame world', async () => {
  const cdp = Object.assign(new EventEmitter(), { send: vi.fn(async (method: string) => method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'main' } } } : {}) });
  const copied = vi.fn();
  await attachWhatsAppWebClipboard(cdp as never, copied);
  cdp.emit('Runtime.executionContextCreated', { context: { id: 1, auxData: { isDefault: true, frameId: 'main' } } });
  cdp.emit('Runtime.executionContextCreated', { context: { id: 2, auxData: { isDefault: true, frameId: 'child' } } });
  cdp.emit('Runtime.executionContextCreated', { context: { id: 3, auxData: { isDefault: false, frameId: 'main' } } });
  for (const executionContextId of [2, 3, 99]) cdp.emit('Runtime.bindingCalled', { name: '__wabpViewerCopy', executionContextId, payload: 'wrong frame' });
  cdp.emit('Runtime.bindingCalled', { name: '__wabpViewerCopy', executionContextId: 1, payload: 'x'.repeat(65537) });
  expect(copied).not.toHaveBeenCalled();
  cdp.emit('Runtime.bindingCalled', { name: '__wabpViewerCopy', executionContextId: 1, payload: 'café' });
  expect(copied).toHaveBeenCalledExactlyOnceWith('café');
  cdp.emit('Runtime.executionContextsCleared');
  cdp.emit('Runtime.bindingCalled', { name: '__wabpViewerCopy', executionContextId: 1, payload: 'stale document' });
  expect(copied).toHaveBeenCalledTimes(1);
});
