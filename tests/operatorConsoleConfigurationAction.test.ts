import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { OPERATOR_CONSOLE_SESSION_URL, loadOperatorConsoleConfig } from '../src/platform/operatorConsole/config';
import { ControlCatalogService } from '../src/platform/operatorConsole/controlCatalog';

describe('plugin configuration-changed action', () => {
  it('runs a plugin\'s configuration-changed action once settings are quiet, not at every autosave (12-08)', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-08T15:05:00.000Z') });
    try {
      const config = loadOperatorConsoleConfig({ repoRoot: mkdtempSync(path.join(tmpdir(), 'wa-config-quiet-')), env: {
        OPERATOR_CONSOLE_HOST: '127.0.0.1',
        TOPOMARE_OPERATOR_CONSOLE_ORIGIN: 'https://wabp.topomare.de',
        TOPOMARE_OPERATOR_CONSOLE_TAILSCALE_ORIGIN: 'https://wa-bot-operator-console.example.ts.net',
        TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID: '018fd3dd-7f55-7c33-b2c7-66c6f7f14d2a',
        TOPOMARE_OPERATOR_CONSOLE_SESSION_URL: OPERATOR_CONSOLE_SESSION_URL
      } as NodeJS.ProcessEnv });
      const runs: string[] = [];
      const running: Array<() => void> = [];
      const runPluginConfigurationAction = vi.fn(async (_runtimeBindingId: string, pluginId: string) => {
        runs.push(`${new Date().toISOString().slice(11, 19)} ${pluginId}`);
        await new Promise<void>((resolve) => { running.push(resolve); });
      });
      const service = new ControlCatalogService(config, {} as never, undefined, {
        operations: { commandInventory: vi.fn(async () => []), runPluginConfigurationAction } as never
      });
      const save = (pluginId = 'official.event-manager') => (service as unknown as {
        schedulePluginConfigurationAction(runtime: { runtimeBindingId: string }, pluginId: string): void;
      }).schedulePluginConfigurationAction({ runtimeBindingId: 'runtime-1' }, pluginId);
      const advance = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); };
      const finishRuns = async () => { running.splice(0).forEach((finish) => finish()); await advance(0); };

      // Typing: a save every 10 s for a minute. Nothing runs while the operator types.
      for (let index = 0; index < 6; index += 1) {
        save();
        await advance(10_000);
      }
      expect(runs).toEqual([]);
      // 30 s after the last save, one run takes all of them.
      await advance(20_000);
      expect(runs).toEqual(['15:06:20 official.event-manager']);
      // Saves while it runs give exactly one more run, again once settings are quiet; another plugin waits on its own.
      save(); await advance(5_000); save(); save('official.onboarding');
      await finishRuns();
      await advance(29_000);
      expect(runs).toHaveLength(1);
      await advance(1_000);
      expect(runs.slice(1).sort()).toEqual(['15:06:55 official.event-manager', '15:06:55 official.onboarding']);
      await finishRuns();
      await advance(60_000);
      expect(runs).toHaveLength(3);

      // Saves that never stop still apply within two minutes of the first unapplied one.
      for (let index = 0; index < 20; index += 1) {
        save();
        await advance(10_000);
      }
      expect(runs.slice(3)).toEqual(['15:09:55 official.event-manager']);
      await finishRuns();
      await advance(60_000);
      expect(runs.slice(3)).toEqual(['15:09:55 official.event-manager', '15:11:35 official.event-manager']);
      await finishRuns();
      expect(runPluginConfigurationAction).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });
});
