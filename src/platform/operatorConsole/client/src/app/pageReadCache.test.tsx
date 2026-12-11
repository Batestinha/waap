import { describe, expect, it, vi } from 'vitest';
import { clearPageReads, loadPageRead, previousRead } from './pageReadCache';

describe('authenticated console page reads', () => {
  it('reuses an in-flight read and immediately exposes only the matching account after navigation', async () => {
    clearPageReads();
    let finish!: (value: string) => void;
    const fetch = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
    const first = loadPageRead('inbox?account=MAG', fetch);
    const second = loadPageRead('inbox?account=MAG', fetch);
    expect(fetch).toHaveBeenCalledTimes(1);
    finish('MAG inbox'); await Promise.all([first, second]);
    expect(previousRead('inbox?account=MAG')).toBe('MAG inbox');
    expect(previousRead('inbox?account=GIZ')).toBeNull();
    const refreshing = loadPageRead('inbox?account=MAG', fetch);
    clearPageReads(); finish('previous session'); await refreshing;
    expect(previousRead('inbox?account=MAG')).toBeNull();
  });
});
