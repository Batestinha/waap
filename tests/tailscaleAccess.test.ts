import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadOperatorConsoleConfig } from '../src/platform/operatorConsole/config';
import { TailscaleAccessService, type CommandResult, type RunCommand } from '../src/platform/operatorConsole/tailscaleAccess';

const tempDirs: string[] = [];

describe('tailscale operator-console access', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('uses the preconfigured Tailscale alternate without mutating the central origin set', async () => {
    const repoRoot = makeTempDir();
    const canonicalOrigin = 'https://wabpconsole.topomare.de';
    const tailscaleOrigin = 'https://wa-bot-operator-console.example.ts.net';
    const initialEnvText = [
      'OPERATOR_CONSOLE_HOST=0.0.0.0',
      'OPERATOR_CONSOLE_PORT=3100',
      `TOPOMARE_OPERATOR_CONSOLE_ORIGIN=${canonicalOrigin}`,
      `TOPOMARE_OPERATOR_CONSOLE_TAILSCALE_ORIGIN=${tailscaleOrigin}`
    ].join('\n');
    writeFileSync(path.join(repoRoot, '.env'), initialEnvText, 'utf8');
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: {
        OPERATOR_CONSOLE_HOST: '0.0.0.0',
        TOPOMARE_OPERATOR_CONSOLE_ORIGIN: canonicalOrigin,
        TOPOMARE_OPERATOR_CONSOLE_TAILSCALE_ORIGIN: tailscaleOrigin,
        OPERATOR_CONSOLE_ALLOW_BROAD_BIND: 'true'
      } as NodeJS.ProcessEnv
    });
    const calls: string[] = [];
    const statusTimeouts: Array<number | undefined> = [];
    let statusCalls = 0;
    const runCommand: RunCommand = async (_command, args, options) => {
      const key = args.join(' ');
      calls.push(key);
      if (key === 'compose config --services') return ok('operator-console\ntailscale-operator-console\n');
      if (key === 'compose ps --status running tailscale-operator-console') return ok('tailscale-operator-console\n');
      if (key === 'compose logs --no-color --tail 80 tailscale-operator-console') return ok('');
      if (key.includes('tailscale --socket=/tmp/tailscaled.sock status --json')) {
        statusTimeouts.push(options.timeoutMs);
        statusCalls += 1;
        if (statusCalls <= 2) return fail('failed to connect to local tailscaled; socket not ready\n');
        return ok(JSON.stringify({
          BackendState: 'Running',
          Self: {
            Online: true,
            DNSName: 'wa-bot-operator-console.example.ts.net.',
            TailscaleIPs: ['100.64.0.10']
          }
        }));
      }
      if (key.includes('tailscale --socket=/tmp/tailscaled.sock serve status --json')) return ok('{"TCP":{"443":{"HTTPS":true}}}\n');
      if (key.includes('tailscale --socket=/tmp/tailscaled.sock serve --yes --bg --https=443 http://127.0.0.1:3100')) return ok('');
      if (key.includes('tailscale --socket=/tmp/tailscaled.sock serve --yes --http=80 off')) return ok('');
      if (key === 'compose up -d --force-recreate --no-deps tailscale-operator-console') return ok('');
      return ok('');
    };
    const sleep = vi.fn(async () => undefined);

    const service = new TailscaleAccessService(config, { runCommand, env: {} as NodeJS.ProcessEnv, sleep });
    await service.connect();
    const state = await service.connect();

    expect(state).toMatchObject({
      running: true,
      loggedIn: true,
      serving: true,
      startOnBoot: true,
      url: tailscaleOrigin,
      publicOrigin: tailscaleOrigin
    });
    expect(calls).toEqual(expect.arrayContaining([
      'compose up -d --force-recreate --no-deps tailscale-operator-console',
      'compose exec -T tailscale-operator-console tailscale --socket=/tmp/tailscaled.sock serve --yes --bg --https=443 http://127.0.0.1:3100',
      'compose exec -T tailscale-operator-console tailscale --socket=/tmp/tailscaled.sock serve --yes --http=80 off'
    ]));
    expect(calls.filter((call) => call.startsWith('compose up '))).toEqual([
      'compose up -d --force-recreate --no-deps tailscale-operator-console',
      'compose up -d --force-recreate --no-deps tailscale-operator-console'
    ]);
    expect(sleep.mock.calls).toEqual([[250], [250]]);
    expect(statusTimeouts.every((timeoutMs) => timeoutMs === 2_000)).toBe(true);
    const envText = readFileSync(path.join(repoRoot, '.env'), 'utf8');
    expect(envText).toBe(initialEnvText);
    expect(config.publicOrigin).toBe(canonicalOrigin);
    expect(config.allowedOrigins).toEqual([canonicalOrigin, tailscaleOrigin]);
  });

  it('fails connect after a bounded daemon-readiness timeout', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: {
        OPERATOR_CONSOLE_HOST: '127.0.0.1'
      } as NodeJS.ProcessEnv
    });
    const calls: string[] = [];
    const runCommand: RunCommand = async (_command, args) => {
      const key = args.join(' ');
      calls.push(key);
      if (key === 'compose up -d --force-recreate --no-deps tailscale-operator-console') return ok('');
      if (key === 'compose exec -T tailscale-operator-console tailscale --socket=/tmp/tailscaled.sock status --json') {
        return fail('failed to connect to local tailscaled; socket not ready\n');
      }
      return ok('');
    };
    const sleep = vi.fn(async () => undefined);
    const service = new TailscaleAccessService(config, {
      runCommand,
      env: {} as NodeJS.ProcessEnv,
      sleep
    });

    await expect(service.connect()).rejects.toThrow(
      'Tailscale sidecar did not become ready: failed to connect to local tailscaled; socket not ready'
    );
    expect(calls.filter((call) => call.endsWith('tailscale --socket=/tmp/tailscaled.sock status --json'))).toHaveLength(20);
    expect(sleep).toHaveBeenCalledTimes(19);
    expect(calls.some((call) => call.includes('tailscale --socket=/tmp/tailscaled.sock up'))).toBe(false);
  });

  it('does not report an older HTTP-only Serve config as HTTPS serving', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: {} as NodeJS.ProcessEnv
    });
    const runCommand: RunCommand = async (_command, args) => {
      const key = args.join(' ');
      if (key === 'compose config --services') return ok('operator-console\ntailscale-operator-console\n');
      if (key === 'compose ps --status running tailscale-operator-console') return ok('tailscale-operator-console\n');
      if (key === 'compose logs --no-color --tail 80 tailscale-operator-console') return ok('');
      if (key.includes('tailscale --socket=/tmp/tailscaled.sock status --json')) {
        return ok(JSON.stringify({
          BackendState: 'Running',
          Self: {
            Online: true,
            DNSName: 'wa-bot-operator-console.example.ts.net.'
          }
        }));
      }
      if (key.includes('tailscale --socket=/tmp/tailscaled.sock serve status --json')) return ok('{"TCP":{"80":{"HTTP":true}}}\n');
      return ok('');
    };

    const state = await new TailscaleAccessService(config, { runCommand, env: {} as NodeJS.ProcessEnv }).state();

    expect(state).toMatchObject({
      loggedIn: true,
      serving: false,
      url: null,
      publicOrigin: null
    });
    expect(state.message).toContain('HTTPS Serve is not configured');
  });

  it('fails closed when Serve uses a hostname other than the configured alternate', async () => {
    const repoRoot = makeTempDir();
    const configuredOrigin = 'https://wa-bot-operator-console.example.ts.net';
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: {
        TOPOMARE_OPERATOR_CONSOLE_ORIGIN: 'https://wabpconsole.topomare.de',
        TOPOMARE_OPERATOR_CONSOLE_TAILSCALE_ORIGIN: configuredOrigin,
        TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID: '018fd3dd-7f55-7c33-b2c7-66c6f7f14d2a',
        TOPOMARE_OPERATOR_CONSOLE_SESSION_URL:
          'https://topomare-api.example.invalid/v1/integrations/operator-console/session'
      } as NodeJS.ProcessEnv
    });
    const runCommand: RunCommand = async (_command, args) => {
      const key = args.join(' ');
      if (key === 'compose config --services') return ok('operator-console\ntailscale-operator-console\n');
      if (key === 'compose ps --status running tailscale-operator-console') return ok('tailscale-operator-console\n');
      if (key === 'compose logs --no-color --tail 80 tailscale-operator-console') return ok('');
      if (key.includes('tailscale --socket=/tmp/tailscaled.sock status --json')) {
        return ok(JSON.stringify({
          BackendState: 'Running',
          Self: {
            Online: true,
            DNSName: 'unexpected-console.example.ts.net.'
          }
        }));
      }
      if (key.includes('tailscale --socket=/tmp/tailscaled.sock serve status --json')) {
        return ok('{"TCP":{"443":{"HTTPS":true}}}\n');
      }
      return ok('');
    };

    const state = await new TailscaleAccessService(config, {
      runCommand,
      env: {} as NodeJS.ProcessEnv
    }).state();

    expect(state).toMatchObject({
      loggedIn: true,
      serving: false,
      url: null,
      publicOrigin: null,
      lastError: `Discovered Tailscale origin https://unexpected-console.example.ts.net does not match ${configuredOrigin}.`
    });
  });

  it('configures a calendar feed path through Funnel without changing the console public origin', async () => {
    const repoRoot = makeTempDir();
    writeFileSync(path.join(repoRoot, '.env'), [
      'OPERATOR_CONSOLE_HOST=0.0.0.0',
      'OPERATOR_CONSOLE_PORT=3100',
      'TOPOMARE_OPERATOR_CONSOLE_ORIGIN=https://wabpconsole.topomare.de'
    ].join('\n'), 'utf8');
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: {
        OPERATOR_CONSOLE_HOST: '0.0.0.0',
        OPERATOR_CONSOLE_ALLOW_BROAD_BIND: 'true'
      } as NodeJS.ProcessEnv
    });
    const feedPath = '/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics';
    const feedUrl = `http://localhost:3100${feedPath}?token=calendar-token`;
    const calls: string[] = [];
    let funnelStatusCalls = 0;
    const runCommand: RunCommand = async (_command, args) => {
      const key = args.join(' ');
      calls.push(key);
      if (key === 'compose config --services') return ok('operator-console\ntailscale-operator-console\ntailscale-calendar-funnel\n');
      if (key === 'compose ps --status running tailscale-calendar-funnel') return ok('tailscale-calendar-funnel\n');
      if (key === 'compose up -d --force-recreate --no-deps tailscale-calendar-funnel') return ok('');
      if (key.includes('tailscale --socket=/tmp/tailscaled.sock status --json')) {
        return ok(JSON.stringify({
          BackendState: 'Running',
          Self: {
            Online: true,
            DNSName: 'wa-bot-calendar.example.ts.net.',
            TailscaleIPs: ['100.64.0.10']
          }
        }));
      }
      if (key.includes('tailscale --socket=/tmp/tailscaled.sock funnel status --json')) {
        funnelStatusCalls += 1;
        return ok(JSON.stringify({
          TCP: { 443: { HTTPS: true } },
          Web: {
            'wa-bot-calendar.example.ts.net:443': {
              Handlers: funnelStatusCalls === 1
                ? { [feedPath]: { Proxy: 'http://127.0.0.1:3100' } }
                : { [feedPath]: { Proxy: `http://127.0.0.1:3100${feedPath}` } }
            }
          }
        }));
      }
      if (key.includes(`tailscale --socket=/tmp/tailscaled.sock funnel --yes --bg --https=443 --set-path=${feedPath} http://127.0.0.1:3100${feedPath}`)) return ok('');
      return ok('');
    };

    const state = await new TailscaleAccessService(config, { runCommand, env: {} as NodeJS.ProcessEnv }).ensureCalendarFunnel(feedUrl);

    expect(state).toMatchObject({
      available: true,
      running: true,
      loggedIn: true,
      funnel: true,
      configuredNow: true,
      privateUrl: feedUrl,
      publicUrl: `https://wa-bot-calendar.example.ts.net${feedPath}?token=calendar-token`,
      path: feedPath
    });
    expect(calls).toContain(`compose exec -T tailscale-calendar-funnel tailscale --socket=/tmp/tailscaled.sock funnel --yes --bg --https=443 --set-path=${feedPath} http://127.0.0.1:3100${feedPath}`);
    expect(calls.filter((call) => call.startsWith('compose up '))).toEqual([
      'compose up -d --force-recreate --no-deps tailscale-calendar-funnel'
    ]);
    expect(calls.some((call) => call.includes('serve --yes --bg --https=443 http://127.0.0.1:3100'))).toBe(false);
    expect(readFileSync(path.join(repoRoot, '.env'), 'utf8')).toContain('TOPOMARE_OPERATOR_CONSOLE_ORIGIN=https://wabpconsole.topomare.de');
  });

  it('recreates the sidecar without dependencies before configuring calendar Funnel when it is stopped', async () => {
    const repoRoot = makeTempDir();
    writeFileSync(path.join(repoRoot, '.env'), [
      'OPERATOR_CONSOLE_HOST=0.0.0.0',
      'OPERATOR_CONSOLE_PORT=3100',
      'TOPOMARE_OPERATOR_CONSOLE_ORIGIN=https://wabpconsole.topomare.de'
    ].join('\n'), 'utf8');
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: {
        OPERATOR_CONSOLE_HOST: '0.0.0.0',
        OPERATOR_CONSOLE_ALLOW_BROAD_BIND: 'true'
      } as NodeJS.ProcessEnv
    });
    const feedPath = '/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics';
    const feedUrl = `http://localhost:3100${feedPath}?token=calendar-token`;
    const calls: string[] = [];
    let running = false;
    const runCommand: RunCommand = async (_command, args) => {
      const key = args.join(' ');
      calls.push(key);
      if (key === 'compose config --services') return ok('operator-console\ntailscale-operator-console\ntailscale-calendar-funnel\n');
      if (key === 'compose ps --status running tailscale-calendar-funnel') return ok(running ? 'tailscale-calendar-funnel\n' : '');
      if (key === 'compose up -d --force-recreate --no-deps tailscale-calendar-funnel') {
        running = true;
        return ok('');
      }
      if (key.includes('tailscale --socket=/tmp/tailscaled.sock status --json')) {
        return ok(JSON.stringify({
          BackendState: 'Running',
          Self: {
            Online: true,
            DNSName: 'wa-bot-calendar.example.ts.net.',
            TailscaleIPs: ['100.64.0.10']
          }
        }));
      }
      if (key.includes('tailscale --socket=/tmp/tailscaled.sock funnel status --json')) {
        return ok(JSON.stringify({
          Web: {
            'wa-bot-calendar.example.ts.net:443': {
              Handlers: { [feedPath]: { Proxy: `http://127.0.0.1:3100${feedPath}` } }
            }
          }
        }));
      }
      return ok('');
    };

    const state = await new TailscaleAccessService(config, { runCommand, env: {} as NodeJS.ProcessEnv }).ensureCalendarFunnel(feedUrl);

    expect(state).toMatchObject({
      available: true,
      running: true,
      loggedIn: true,
      funnel: true,
      privateUrl: feedUrl,
      publicUrl: `https://wa-bot-calendar.example.ts.net${feedPath}?token=calendar-token`
    });
    expect(calls.filter((call) => call.startsWith('compose up '))).toEqual([
      'compose up -d --force-recreate --no-deps tailscale-calendar-funnel'
    ]);
  });

  it('reports a bounded daemon-readiness timeout when ensuring calendar Funnel', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: {
        OPERATOR_CONSOLE_HOST: '127.0.0.1'
      } as NodeJS.ProcessEnv
    });
    const feedPath = '/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics';
    const feedUrl = `http://localhost:3100${feedPath}?token=calendar-token`;
    const calls: string[] = [];
    const runCommand: RunCommand = async (_command, args) => {
      const key = args.join(' ');
      calls.push(key);
      if (key === 'compose config --services') return ok('operator-console\ntailscale-calendar-funnel\n');
      if (key === 'compose up -d --force-recreate --no-deps tailscale-calendar-funnel') return ok('');
      if (key === 'compose ps --status running tailscale-calendar-funnel') return ok('tailscale-calendar-funnel\n');
      if (key === 'compose exec -T tailscale-calendar-funnel tailscale --socket=/tmp/tailscaled.sock status --json') {
        return fail('failed to connect to local tailscaled; socket not ready\n');
      }
      return ok('');
    };
    const sleep = vi.fn(async () => undefined);

    const state = await new TailscaleAccessService(config, {
      runCommand,
      env: {} as NodeJS.ProcessEnv,
      sleep
    }).ensureCalendarFunnel(feedUrl);

    expect(state).toMatchObject({
      available: true,
      running: true,
      funnel: false,
      message: 'Tailscale sidecar did not become ready for calendar Funnel.',
      lastError: 'failed to connect to local tailscaled; socket not ready'
    });
    expect(calls.filter((call) => call.endsWith('tailscale --socket=/tmp/tailscaled.sock status --json'))).toHaveLength(20);
    expect(sleep).toHaveBeenCalledTimes(19);
    expect(calls.some((call) => call.includes(' funnel --yes '))).toBe(false);
  });

  it('reads calendar Funnel state without starting or configuring the sidecar', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: {
        OPERATOR_CONSOLE_HOST: '0.0.0.0',
        OPERATOR_CONSOLE_ALLOW_BROAD_BIND: 'true'
      } as NodeJS.ProcessEnv
    });
    const feedPath = '/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics';
    const feedUrl = `http://localhost:3100${feedPath}?token=calendar-token`;
    const calls: string[] = [];
    const runCommand: RunCommand = async (_command, args) => {
      const key = args.join(' ');
      calls.push(key);
      if (key === 'compose config --services') return ok('operator-console\ntailscale-operator-console\ntailscale-calendar-funnel\n');
      if (key === 'compose ps --status running tailscale-calendar-funnel') return ok('tailscale-calendar-funnel\n');
      if (key.includes('tailscale --socket=/tmp/tailscaled.sock status --json')) {
        return ok(JSON.stringify({
          BackendState: 'Running',
          Self: {
            Online: true,
            DNSName: 'wa-bot-calendar.example.ts.net.',
            TailscaleIPs: ['100.64.0.10']
          }
        }));
      }
      if (key.includes('tailscale --socket=/tmp/tailscaled.sock funnel status --json')) {
        return ok(JSON.stringify({
          Web: {
            'wa-bot-calendar.example.ts.net:443': {
              Handlers: { [feedPath]: { Proxy: `http://127.0.0.1:3100${feedPath}` } }
            }
          }
        }));
      }
      return ok('');
    };

    const state = await new TailscaleAccessService(config, { runCommand, env: {} as NodeJS.ProcessEnv }).calendarFunnelState(feedUrl);

    expect(state).toMatchObject({
      available: true,
      running: true,
      loggedIn: true,
      funnel: true,
      configuredNow: false,
      publicUrl: `https://wa-bot-calendar.example.ts.net${feedPath}?token=calendar-token`
    });
    expect(calls).not.toContain('compose up -d tailscale-calendar-funnel');
    expect(calls.some((call) => call.includes(' funnel --yes '))).toBe(false);
  });

  it('disables calendar Funnel through the dedicated calendar sidecar', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: {
        OPERATOR_CONSOLE_HOST: '0.0.0.0',
        OPERATOR_CONSOLE_ALLOW_BROAD_BIND: 'true'
      } as NodeJS.ProcessEnv
    });
    const feedPath = '/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics';
    const feedUrl = `http://localhost:3100${feedPath}?token=calendar-token`;
    const calls: string[] = [];
    const runCommand: RunCommand = async (_command, args) => {
      const key = args.join(' ');
      calls.push(key);
      if (key === 'compose config --services') return ok('operator-console\ntailscale-operator-console\ntailscale-calendar-funnel\n');
      if (key === 'compose ps --status running tailscale-calendar-funnel') return ok('tailscale-calendar-funnel\n');
      if (key.includes('tailscale --socket=/tmp/tailscaled.sock status --json')) {
        return ok(JSON.stringify({
          BackendState: 'Running',
          Self: {
            Online: true,
            DNSName: 'wa-bot-calendar.example.ts.net.',
            TailscaleIPs: ['100.64.0.10']
          }
        }));
      }
      if (key.includes('tailscale --socket=/tmp/tailscaled.sock funnel reset')) return ok('');
      return ok('');
    };

    const state = await new TailscaleAccessService(config, { runCommand, env: {} as NodeJS.ProcessEnv }).disableCalendarFunnel(feedUrl);

    expect(state).toMatchObject({
      available: true,
      running: true,
      loggedIn: true,
      funnel: false,
      publicUrl: null,
      publicOrigin: null,
      path: feedPath
    });
    expect(calls).toContain('compose exec -T tailscale-calendar-funnel tailscale --socket=/tmp/tailscaled.sock funnel reset');
  });

  it('passes selected env file values to Compose commands', async () => {
    const repoRoot = makeTempDir();
    writeFileSync(path.join(repoRoot, '.env'), [
      'PIWIGO_WABP_NETWORK=wabp-integration',
      'WABP_BOT_NETWORK_ALIAS=wabp-whatsapp-bot-platform-bot',
      'WABP_POSTGRES_NETWORK_ALIAS=wabp-whatsapp-bot-platform-postgres',
      'WABP_REDIS_NETWORK_ALIAS=wabp-whatsapp-bot-platform-redis',
      'PIWIGO_WABP_CONFIG_DIR=/from-env-file',
      'TAILSCALE_AUTHKEY=tskey-shared'
    ].join('\n'), 'utf8');
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: {
        OPERATOR_CONSOLE_HOST: '127.0.0.1'
      } as NodeJS.ProcessEnv
    });
    const commandEnvs: NodeJS.ProcessEnv[] = [];
    const runCommand: RunCommand = async (_command, args, options) => {
      commandEnvs.push(options.env);
      const key = args.join(' ');
      if (key === 'compose config --services') return ok('operator-console\ntailscale-operator-console\n');
      if (key === 'compose ps --status running tailscale-operator-console') return ok('tailscale-operator-console\n');
      if (key === 'compose logs --no-color --tail 80 tailscale-operator-console') return ok('');
      return ok('');
    };

    await new TailscaleAccessService(config, {
      runCommand,
      env: {
        PIWIGO_WABP_CONFIG_DIR: '/from-process-env'
      } as NodeJS.ProcessEnv
    }).state();

    expect(commandEnvs.length).toBeGreaterThan(0);
    expect(commandEnvs.every((env) => env.PIWIGO_WABP_NETWORK === 'wabp-integration')).toBe(true);
    expect(commandEnvs.every((env) => env.WABP_BOT_NETWORK_ALIAS === 'wabp-whatsapp-bot-platform-bot')).toBe(true);
    expect(commandEnvs.every((env) => env.PIWIGO_WABP_CONFIG_DIR === '/from-process-env')).toBe(true);
    expect(commandEnvs.every((env) => env.TAILSCALE_CALENDAR_AUTHKEY === 'tskey-shared')).toBe(true);
  });

  it('reports Compose config errors instead of only marking the sidecar missing', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: {
        OPERATOR_CONSOLE_HOST: '127.0.0.1'
      } as NodeJS.ProcessEnv
    });
    const runCommand: RunCommand = async (_command, args) => {
      const key = args.join(' ');
      if (key === 'compose config --services') {
        return fail('error while interpolating services.operator-console.volumes.[]: required variable PIWIGO_WABP_CONFIG_DIR is missing a value\n');
      }
      if (key === 'compose ps --status running tailscale-operator-console') return ok('tailscale-operator-console\n');
      if (key === 'compose logs --no-color --tail 80 tailscale-operator-console') return ok('relay connectivity warning\n');
      return ok('');
    };

    const state = await new TailscaleAccessService(config, { runCommand, env: {} as NodeJS.ProcessEnv }).state();

    expect(state).toMatchObject({
      available: false,
      running: true,
      message: 'Tailscale sidecar availability check failed. Check Docker Compose configuration and required environment variables.'
    });
    expect(state.lastError).toContain('PIWIGO_WABP_CONFIG_DIR');
    expect(state.logs).toContain('relay connectivity warning');
  });

  it('returns a login URL when the sidecar still needs tailnet approval', async () => {
    const repoRoot = makeTempDir();
    writeFileSync(path.join(repoRoot, '.env'), 'UNRELATED_SETTING=preserved\n', 'utf8');
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: {
        OPERATOR_CONSOLE_HOST: '127.0.0.1'
      } as NodeJS.ProcessEnv
    });
    const runCommand: RunCommand = async (_command, args) => {
      const key = args.join(' ');
      if (key === 'compose config --services') return ok('operator-console\ntailscale-operator-console\n');
      if (key === 'compose ps --status running tailscale-operator-console') return ok('tailscale-operator-console\n');
      if (key === 'compose logs --no-color --tail 80 tailscale-operator-console') return ok('login at https://login.tailscale.com/a/example\n');
      if (key.includes('tailscale --socket=/tmp/tailscaled.sock status --json')) {
        return ok(JSON.stringify({ BackendState: 'NeedsLogin', AuthURL: 'https://login.tailscale.com/a/example' }));
      }
      if (key.includes('tailscale --socket=/tmp/tailscaled.sock up')) return fail('To authenticate, visit https://login.tailscale.com/a/example\n');
      return ok('');
    };

    const state = await new TailscaleAccessService(config, { runCommand, env: {} as NodeJS.ProcessEnv }).connect();

    expect(state).toMatchObject({
      running: true,
      loggedIn: false,
      serving: false,
      loginUrl: 'https://login.tailscale.com/a/example',
      lastError: null
    });
    expect(state.message).toContain('Open the Tailscale login URL');
  });

  it('does not depend on a local operator-console token when connecting', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: {
        OPERATOR_CONSOLE_HOST: '127.0.0.1'
      } as NodeJS.ProcessEnv
    });
    const service = new TailscaleAccessService(config, { runCommand: async () => ok('') });

    await expect(service.connect()).resolves.toMatchObject({
      mode: 'compose-sidecar',
      serving: false
    });
  });

  it('persists the Tailscale start-on-boot setting', async () => {
    const repoRoot = makeTempDir();
    writeFileSync(path.join(repoRoot, '.env'), 'UNRELATED_SETTING=preserved\n', 'utf8');
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: {
        OPERATOR_CONSOLE_HOST: '127.0.0.1'
      } as NodeJS.ProcessEnv
    });
    const runCommand: RunCommand = async (_command, args) => {
      const key = args.join(' ');
      if (key === 'compose config --services') return ok('operator-console\ntailscale-operator-console\n');
      if (key === 'compose ps --status running tailscale-operator-console') return ok('');
      if (key === 'compose logs --no-color --tail 80 tailscale-operator-console') return ok('');
      return ok('');
    };

    const state = await new TailscaleAccessService(config, { runCommand, env: {} as NodeJS.ProcessEnv }).setStartOnBoot(false);

    expect(state.startOnBoot).toBe(false);
    const envText = readFileSync(path.join(repoRoot, '.env'), 'utf8');
    expect(envText).toContain('TAILSCALE_OPERATOR_START_ON_BOOT=false');
    expect(envText).toContain('TAILSCALE_OPERATOR_RESTART_POLICY=no');
  });

  it('recreates only the Tailscale sidecar when start-on-boot is enabled', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: {
        OPERATOR_CONSOLE_HOST: '127.0.0.1'
      } as NodeJS.ProcessEnv
    });
    const calls: string[] = [];
    const runCommand: RunCommand = async (_command, args) => {
      const key = args.join(' ');
      calls.push(key);
      if (key === 'compose config --services') return ok('postgres\nredis\noperator-console\ntailscale-operator-console\n');
      if (key === 'compose up -d --force-recreate --no-deps tailscale-operator-console') return ok('');
      return ok('');
    };

    const result = await new TailscaleAccessService(config, {
      runCommand,
      env: { TAILSCALE_OPERATOR_START_ON_BOOT: 'true' } as NodeJS.ProcessEnv
    }).startOnBootIfEnabled();

    expect(result).toEqual({
      enabled: true,
      started: true,
      message: 'Tailscale sidecar started on operator-console boot.'
    });
    expect(calls.filter((call) => call.startsWith('compose up '))).toEqual([
      'compose up -d --force-recreate --no-deps tailscale-operator-console'
    ]);
  });

  it('does not report start-on-boot success when the Tailscale daemon stays unavailable', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: {
        OPERATOR_CONSOLE_HOST: '127.0.0.1'
      } as NodeJS.ProcessEnv
    });
    const runCommand: RunCommand = async (_command, args) => {
      const key = args.join(' ');
      if (key === 'compose config --services') return ok('operator-console\ntailscale-operator-console\n');
      if (key === 'compose up -d --force-recreate --no-deps tailscale-operator-console') return ok('');
      if (key === 'compose exec -T tailscale-operator-console tailscale --socket=/tmp/tailscaled.sock status --json') {
        return fail('failed to connect to local tailscaled; socket not ready\n');
      }
      return ok('');
    };
    const sleep = vi.fn(async () => undefined);

    const result = await new TailscaleAccessService(config, {
      runCommand,
      env: { TAILSCALE_OPERATOR_START_ON_BOOT: 'true' } as NodeJS.ProcessEnv,
      sleep
    }).startOnBootIfEnabled();

    expect(result).toEqual({
      enabled: true,
      started: false,
      message: 'Tailscale sidecar did not become ready: failed to connect to local tailscaled; socket not ready'
    });
    expect(sleep).toHaveBeenCalledTimes(19);
  });
});

function ok(stdout: string): CommandResult {
  return { status: 0, stdout, stderr: '' };
}

function fail(stderr: string): CommandResult {
  return { status: 1, stdout: '', stderr };
}

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-tailscale-access-'));
  tempDirs.push(dir);
  return dir;
}
