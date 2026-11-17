import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { WhatsAppWebFiles, WHATSAPP_WEB_FILE_LIMIT } from '../src/platform/operatorConsole/whatsappWebFiles';

async function fixture() {
  let owner: string | null = 'one';
  const cdp = Object.assign(new EventEmitter(), { send: vi.fn(async (method: string) => method === 'DOM.describeNode' ? { node: { attributes: ['type', 'file', 'accept', 'text/plain'] } } : {}) });
  const bridge = await WhatsAppWebFiles.attach(cdp as never, () => owner, () => undefined);
  const directory = (cdp.send.mock.calls.find(c => c[0] === 'Browser.setDownloadBehavior') as any)[1].downloadPath as string;
  async function choose(multiple = true) {
    cdp.emit('Page.fileChooserOpened', { backendNodeId: 42, mode: multiple ? 'selectMultiple' : 'selectSingle' });
    await vi.waitFor(() => expect(bridge.status().chooser?.accept).toBe('text/plain'));
    return bridge.status().chooser!.id;
  }
  return { cdp, bridge, directory, choose, handoff: () => { owner = 'two'; bridge.controlChanged(); } };
}

describe('WhatsApp Web file bridge', () => {
  it('uses the original filename inside a private directory, rejects other controllers, and removes files on shutdown', async () => {
    const f = await fixture();
    try {
      const id = await f.choose();
      await expect(f.bridge.upload('two', id, 'no.txt', Readable.from(['secret']))).rejects.toThrow('no longer active');
      await f.bridge.upload('one', id, '../../café.txt', Readable.from(['test document']));
      await f.bridge.finish('one', id);
      const call = f.cdp.send.mock.calls.find(c => c[0] === 'DOM.setFileInputFiles') as any;
      expect(call[1].backendNodeId).toBe(42);
      expect(path.basename(call[1].files[0])).toBe('café.txt');
      expect(call[1].files[0]).toMatch(new RegExp(`^${path.dirname(f.directory)}/`));
      expect(readFileSync(call[1].files[0], 'utf8')).toBe('test document');
      await expect(f.bridge.finish('one', id)).rejects.toThrow('no longer active');
    } finally { await f.bridge.close(); }
    expect(existsSync(path.dirname(f.directory))).toBe(false);
  });

  it('cancels stale selections on control handoff and refuses more than one file for a single input', async () => {
    const f = await fixture();
    try {
      const id = await f.choose(false);
      await f.bridge.upload('one', id, 'first.txt', Readable.from(['one']));
      await expect(f.bridge.upload('one', id, 'second.txt', Readable.from(['two']))).rejects.toThrow('Too many files');
      f.handoff();
      await expect(f.bridge.finish('one', id)).rejects.toThrow('no longer active');
      expect(f.cdp.send).toHaveBeenCalledWith('DOM.setFileInputFiles', { backendNodeId: 42, files: [] });
    } finally { await f.bridge.close(); }
  });

  it('rejects an oversized stream before accepting it into Chromium', async () => {
    const f = await fixture();
    try {
      const id = await f.choose();
      await expect(f.bridge.upload('one', id, 'oversized.bin', Readable.from([Buffer.alloc(WHATSAPP_WEB_FILE_LIMIT + 1)]))).rejects.toThrow('100 MB');
      await expect(f.bridge.finish('one', id)).rejects.toThrow('Choose a file');
      expect(f.cdp.send.mock.calls.some(c => c[0] === 'DOM.setFileInputFiles')).toBe(false);
    } finally { await f.bridge.close(); }
  });

  it('serves only a completed download to its controller and revokes it on handoff', async () => {
    const f = await fixture();
    const id = 'be6f97b4-e1a3-44c2-9485-f45daf49cab9';
    try {
      f.cdp.emit('Browser.downloadWillBegin', { guid: id, suggestedFilename: '../document.txt' });
      expect(() => f.bridge.download('one', id)).toThrow('no longer available');
      writeFileSync(path.join(f.directory, id), 'downloaded');
      f.cdp.emit('Browser.downloadProgress', { guid: id, totalBytes: 10, receivedBytes: 10, state: 'completed' });
      expect(() => f.bridge.download('two', id)).toThrow('no longer available');
      const file = f.bridge.download('one', id);
      expect(file.name).toBe('document.txt');
      let content = '';
      for await (const chunk of file.body) content += chunk.toString();
      expect(content).toBe('downloaded');
      f.handoff();
      expect(() => f.bridge.download('one', id)).toThrow('no longer available');
      expect(f.bridge.status().downloads).toEqual([]);
    } finally { await f.bridge.close(); }
  });
});
