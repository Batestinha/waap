import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('plugin platform path migration', () => {
  it('does not leave old plugin platform directories', () => {
    expect(existsSync(path.join(process.cwd(), 'src', 'plugins', 'official'))).toBe(true);
    expect(existsSync(path.join(process.cwd(), 'src', 'platform', 'plugins'))).toBe(false);
    expect(existsSync(path.join(process.cwd(), 'src', 'core', 'pluginManager'))).toBe(false);
  });

  it('does not import old plugin platform paths', () => {
    const oldFragments = [
      ['core', 'pluginManager'].join('/'),
      ['src', 'platform', 'plugins'].join('/'),
      ['..', 'platform', 'plugins'].join('/'),
      ['..', '..', 'platform', 'plugins'].join('/')
    ];
    const files = sourceFiles([
      path.join(process.cwd(), 'src'),
      path.join(process.cwd(), 'tests'),
      path.join(process.cwd(), 'scripts')
    ]);
    const matches = files.flatMap((file) => {
      const content = readFileSync(file, 'utf8');
      return oldFragments
        .filter((fragment) => content.includes(fragment))
        .map((fragment) => `${path.relative(process.cwd(), file)}:${fragment}`);
    });

    expect(matches).toEqual([]);
  });
});

function sourceFiles(roots: string[]): string[] {
  const result: string[] = [];
  for (const root of roots) {
    if (!existsSync(root)) {
      continue;
    }
    visit(root, result);
  }
  return result;
}

function visit(current: string, result: string[]): void {
  const stat = statSync(current);
  if (stat.isDirectory()) {
    for (const child of readdirSync(current)) {
      if (child === 'node_modules' || child === 'dist') {
        continue;
      }
      visit(path.join(current, child), result);
    }
    return;
  }
  if (/\.(ts|tsx|js|mjs|cjs)$/.test(current)) {
    result.push(current);
  }
}
