import { afterEach, describe, expect, it, vi } from 'vitest';

describe('operator console LocalAuth permissions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    vi.doUnmock('node:fs');
  });

  it('prepares a runtime-user home when the console drops child privileges', async () => {
    const mkdirSync = vi.fn();
    const chownSync = vi.fn();
    const lstatSync = vi.fn(() => ({
      isSymbolicLink: () => false,
      isDirectory: () => true
    }));
    const readdirSync = vi.fn(() => []);
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs')>();
      return {
        ...actual,
        chownSync,
        lstatSync,
        mkdirSync,
        readdirSync
      };
    });
    mockGetuid(0);

    const { runtimeUserChildEnvironment } = await import('../src/platform/operatorConsole/localAuthPermissions');

    expect(runtimeUserChildEnvironment({ WA_BOT_RUNTIME_HOME: '/app/tmp/runtime-home' })).toEqual({
      HOME: '/app/tmp/runtime-home',
      XDG_CONFIG_HOME: '/app/tmp/runtime-home/.config',
      XDG_CACHE_HOME: '/app/tmp/runtime-home/.cache',
      PUPPETEER_CACHE_DIR: '/app/tmp/runtime-home/.cache/puppeteer'
    });
    expect(mkdirSync).toHaveBeenCalledWith('/app/tmp/runtime-home/.config', { recursive: true });
    expect(mkdirSync).toHaveBeenCalledWith('/app/tmp/runtime-home/.cache/puppeteer', { recursive: true });
    expect(chownSync).toHaveBeenCalledWith('/app/tmp/runtime-home', 1000, 1000);
  });

  it('does not override child environment when no runtime user switch is needed', async () => {
    mockGetuid(1000);
    const { runtimeUserChildEnvironment } = await import('../src/platform/operatorConsole/localAuthPermissions');

    expect(runtimeUserChildEnvironment({ HOME: '/home/sidecar' })).toEqual({});
  });
});

function mockGetuid(uid: number): void {
  vi.spyOn(process as NodeJS.Process & { getuid: () => number }, 'getuid').mockReturnValue(uid);
}
