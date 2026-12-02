import { afterEach, describe, expect, it, vi } from 'vitest';

const processHadGetuid = typeof process.getuid === 'function';

describe('operator console LocalAuth permissions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    if (!processHadGetuid) Reflect.deleteProperty(process, 'getuid');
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
    expect(chownSync).toHaveBeenCalledWith('/app/tmp/runtime-home', 62003, 62003);
  });

  it('does not override child environment when no runtime user switch is needed', async () => {
    mockGetuid(1000);
    const { runtimeUserChildEnvironment } = await import('../src/platform/operatorConsole/localAuthPermissions');

    expect(runtimeUserChildEnvironment({ HOME: '/home/operator' })).toEqual({});
  });

  it('isolates the session linker from bot-only secret files and integration configuration', async () => {
    mockGetuid(1000);
    const { sessionLinkerChildEnvironment } = await import('../src/platform/operatorConsole/localAuthPermissions');

    expect(sessionLinkerChildEnvironment({
      BOT_ENV_FILE: '.env.selected-bot',
      TOPOMARE_MFA_WHATSAPP_CONFIG_GID: '2000',
      TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '/run/secrets/mfa-token',
      TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: '/run/secrets/mfa-fingerprint',
      TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '/run/secrets/mfa-receipt',
      WORKSPACE_CONNECTOR_BASE_URL: 'https://workspace.example.test',
      WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE: '/run/secrets/workspace',
      EVENT_CALENDAR_PUBLICATION_MODE: 'workspace',
      BOT_INTERNAL_ADMIN_TOKEN: 'not-for-the-linker'
    })).toMatchObject({
      BOT_ENV_FILE: '/dev/null',
      TOPOMARE_MFA_WHATSAPP_CONFIG_GID: '',
      TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '',
      TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: '',
      TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '',
      WORKSPACE_CONNECTOR_BASE_URL: '',
      WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE: '',
      EVENT_CALENDAR_PUBLICATION_MODE: 'legacy',
      BOT_INTERNAL_ADMIN_TOKEN: ''
    });
  });
});

function mockGetuid(uid: number): void {
  if (typeof process.getuid !== 'function') {
    Object.defineProperty(process, 'getuid', {
      configurable: true,
      value: () => uid
    });
    return;
  }
  vi.spyOn(process as NodeJS.Process & { getuid: () => number }, 'getuid').mockReturnValue(uid);
}
