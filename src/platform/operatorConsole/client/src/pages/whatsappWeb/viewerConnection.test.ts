import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../api/client';
import { setViewerCredential, viewerInput } from './viewerConnection';

vi.mock('../../api/client', () => ({ api: vi.fn() }));

afterEach(() => {
  setViewerCredential('test-viewer');
  vi.restoreAllMocks();
});

it('gives each queued viewer input a deadline and the current connection credential', async () => {
  const { signal } = new AbortController();
  const deadline = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(signal);
  vi.mocked(api).mockResolvedValue({ accepted: true });

  setViewerCredential('test-viewer', 'connection-credential');
  await expect(viewerInput('test-viewer', { kind: 'touch', type: 'end' })).resolves.toEqual({ accepted: true });

  expect(deadline).toHaveBeenCalledWith(8_000);
  expect(api).toHaveBeenCalledWith('/api/v1/whatsapp-web/input', {
    method: 'POST',
    bodyJson: { viewerId: 'test-viewer', kind: 'touch', type: 'end' },
    headers: new Headers({ 'x-wabp-viewer': 'connection-credential' }),
    signal
  });
});
