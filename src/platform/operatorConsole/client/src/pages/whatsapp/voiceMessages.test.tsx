import { beforeEach, expect, it, vi } from 'vitest';
import { api } from '../../api/client';
import { prepareVoiceSend } from './voiceMessages';

vi.mock('../../api/client', async importOriginal => ({ ...await importOriginal<object>(), api: vi.fn() }));

const apiMock = vi.mocked(api);
const target = { runtimeBindingId: 'sender', chatId: 'chat@s.whatsapp.net' };
const audio = new Blob(['voice'], { type: 'audio/webm;codecs=opus' });
const delivery = (status: string, operatorRetrySafe?: boolean) => [{ id: 'outbox', status, lastError: 'The send failed.', operatorRetrySafe }];
const sendRequests = () => apiMock.mock.calls.filter(([url]) => url === '/api/v1/whatsapp/messages');
const uploadRequests = () => apiMock.mock.calls.filter(([url]) => url.includes('/attachments'));

beforeEach(() => apiMock.mockReset());

it('uploads as voice, retries a rejected send with one request ID, and waits for delivery', async () => {
  apiMock.mockResolvedValueOnce({ id: 'attachment' }).mockRejectedValueOnce(new Error('Send API failed'))
    .mockResolvedValueOnce({ outboxId: 'outbox' }).mockResolvedValueOnce(delivery('SENT'));
  const signal = new AbortController().signal;
  const queued = vi.fn();
  const send = prepareVoiceSend(target, { quotedMessageId: 'quote' }, false);
  await expect(send(audio, signal, queued, true)).rejects.toThrow('Send API failed');
  await send(audio, signal, queued, true);
  expect(queued).toHaveBeenCalledOnce();
  expect(apiMock).toHaveBeenLastCalledWith(expect.stringContaining('outboxId=outbox'), { signal });
  expect(uploadRequests()).toHaveLength(1);
  expect(uploadRequests()[0]).toEqual([
    expect.stringContaining('voice=true'), expect.objectContaining({ body: audio, signal }),
  ]);
  const [first, retry] = sendRequests();
  expect(first?.[1]?.bodyJson).toMatchObject({
    ...target, content: { kind: 'media', attachmentId: 'attachment', voice: true, viewOnce: true, quotedMessageId: 'quote' }
  });
  expect(retry?.[1]?.bodyJson).toEqual(first?.[1]?.bodyJson);
});

it('resumes checking a queued send after a status error and retries the same outbox message after a safe delivery failure', async () => {
  apiMock.mockResolvedValueOnce({ id: 'attachment' }).mockResolvedValueOnce({ outboxId: 'outbox' })
    .mockRejectedValueOnce(new Error('Status unavailable')).mockResolvedValueOnce(delivery('FAILED', true))
    .mockResolvedValueOnce({ outboxId: 'outbox' }).mockResolvedValueOnce(delivery('SENT'));
  const signal = new AbortController().signal;
  const queued = vi.fn();
  const send = prepareVoiceSend(target, {}, false);
  await expect(send(audio, signal, queued, false)).rejects.toThrow('Status unavailable');
  await expect(send(audio, signal, queued, false)).rejects.toThrow('The send failed.');
  expect(sendRequests()).toHaveLength(1);
  await send(audio, signal, queued, false);
  expect(uploadRequests()).toHaveLength(1);
  expect(sendRequests()).toHaveLength(2);
  expect(sendRequests()[0]?.[1]?.bodyJson).not.toHaveProperty('content.viewOnce');
  expect(sendRequests()[1]?.[1]?.bodyJson).toEqual({ ...(sendRequests()[0]?.[1]?.bodyJson as object), retryFailedVoice: true });
});

it.each([false, undefined])('checks delivery again without resending when operatorRetrySafe is %s', async operatorRetrySafe => {
  apiMock.mockResolvedValueOnce({ id: 'attachment' }).mockResolvedValueOnce({ outboxId: 'outbox' })
    .mockResolvedValue(delivery('FAILED', operatorRetrySafe));
  const signal = new AbortController().signal;
  const queued = vi.fn();
  const send = prepareVoiceSend(target, {}, false);
  await expect(send(audio, signal, queued, false)).rejects.toThrow('The send failed.');
  await expect(send(audio, signal, queued, false)).rejects.toThrow('The send failed.');
  expect(sendRequests()).toHaveLength(1);
  expect(uploadRequests()).toHaveLength(1);
  expect(apiMock).toHaveBeenLastCalledWith(expect.stringContaining('outboxId=outbox'), { signal });
});
