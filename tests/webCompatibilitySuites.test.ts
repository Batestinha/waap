import { describe, expect, it, vi } from 'vitest';
import { outputTail, runWebCompatibilitySuites, webCompatibilitySuites } from '../src/platform/webCompatibility/suites';

const names = Object.keys(webCompatibilitySuites);
const signal = new AbortController().signal;

describe('offline WhatsApp Web compatibility suites', () => {
  it('retries a failed suite once and reports it only when the retry fails too', async () => {
    const flaky = webCompatibilitySuites[names[0]!]!;
    const broken = webCompatibilitySuites[names[1]!]!;
    const calls: string[][] = [];
    let flakyRuns = 0;
    const run = vi.fn(async (args: string[]) => {
      calls.push(args);
      if (args === flaky) return { ok: ++flakyRuns > 1, output: 'timeout' };
      if (args === broken) return { ok: false, output: 'still broken' };
      return { ok: true, output: '' };
    });
    const failures = await runWebCompatibilitySuites(signal, run);
    expect(failures).toEqual([{ name: names[1], output: 'still broken' }]);
    expect(calls.filter((args) => args === flaky)).toHaveLength(2);
    expect(calls.filter((args) => args === broken)).toHaveLength(2);
    expect(run).toHaveBeenCalledTimes(names.length + 2);
  });

  it('keeps the last lines of output within the bound, without terminal colours', () => {
    const long = Array.from({ length: 200 }, (_, index) => `line ${index}`).join('\n');
    const tail = outputTail(`\u001b[31m${long}\u001b[0m\n\n`);
    expect(tail.length).toBeLessThanOrEqual(600);
    expect(tail.endsWith('line 199')).toBe(true);
    expect(tail).not.toContain('\u001b');
    expect(outputTail('')).toBe('');
    expect(outputTail('x'.repeat(2000))).toHaveLength(600);
  });
});
