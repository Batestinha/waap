import { describe, expect, it } from 'vitest';
import { LatestRequestController, type LatestRequestHandle } from './latestRequest';

describe('LatestRequestController', () => {
  it('prevents an old group response from overwriting the newest selection', async () => {
    const controller = new LatestRequestController();
    let resolveFirst!: (value: string) => void;
    let resolveSecond!: (value: string) => void;
    const firstResponse = new Promise<string>((resolve) => {
      resolveFirst = resolve;
    });
    const secondResponse = new Promise<string>((resolve) => {
      resolveSecond = resolve;
    });
    let rendered = '';
    const apply = async (request: LatestRequestHandle, response: Promise<string>) => {
      const value = await response;
      if (request.isCurrent()) {
        rendered = value;
      }
    };

    const first = controller.begin();
    const firstWork = apply(first, firstResponse);
    const second = controller.begin();
    const secondWork = apply(second, secondResponse);

    expect(first.signal.aborted).toBe(true);
    resolveSecond('new group');
    await secondWork;
    resolveFirst('old group');
    await firstWork;

    expect(rendered).toBe('new group');
    expect(first.isCurrent()).toBe(false);
    expect(second.isCurrent()).toBe(true);
  });
});
