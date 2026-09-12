import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { isPluginServiceNotInvokedError, PluginServiceNotInvokedError } from '../../../src/platform/pluginRuntime/pluginServices';

describe('independently bundled plugin SDK', () => {
  it('recognizes a pre-invocation failure across package copies without class identity', async () => {
    const plugin = await isolatedBundle(`
      export { PluginServiceNotInvokedError } from './packages/plugin-sdk/src/services';
    `) as { PluginServiceNotInvokedError: typeof PluginServiceNotInvokedError };
    const error = new plugin.PluginServiceNotInvokedError('Provider unavailable');
    expect(error).not.toBeInstanceOf(PluginServiceNotInvokedError);
    expect(isPluginServiceNotInvokedError(error)).toBe(true);
    expect(isPluginServiceNotInvokedError(new Error('Provider was invoked'))).toBe(false);
    expect(isPluginServiceNotInvokedError({ name: 'PluginServiceNotInvokedError' })).toBe(false);
  });

  it('keeps validation and timezone helpers self-contained with an independent Zod copy', async () => {
    const plugin = await isolatedBundle(`
      import { z } from 'zod';
      export const input = z.object({ value: z.string().min(1) }).strict();
      export { canonicalTimezone, scopeClockMetadataSchema } from './packages/plugin-sdk/src/clock';
    `) as {
      input: z.ZodTypeAny;
      canonicalTimezone: (value: string) => string;
      scopeClockMetadataSchema: z.ZodTypeAny;
    };
    const result = plugin.input.safeParse({ value: 1 });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).not.toBeInstanceOf(z.ZodError);
    expect(plugin.input.parse({ value: 'ready' })).toEqual({ value: 'ready' });
    expect(plugin.canonicalTimezone(' Europe/Lisbon ')).toBe('Europe/Lisbon');
    expect(plugin.scopeClockMetadataSchema.safeParse({ timezoneConfigPaths: ['__proto__.timezone'] }).success).toBe(false);
  });
});

async function isolatedBundle(contents: string): Promise<unknown> {
  const result = await build({
    stdin: { contents, resolveDir: process.cwd(), loader: 'ts' },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    metafile: true
  });
  // An extracted helper must not pull in host configuration or implementation.
  expect(Object.keys(result.metafile.inputs).filter((file) => file.replaceAll('\\', '/').startsWith('src/'))).toEqual([]);
  const module = { exports: {} };
  runInNewContext(result.outputFiles[0]!.text, { module, exports: module.exports }, { timeout: 5_000 });
  return module.exports;
}
