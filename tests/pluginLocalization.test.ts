import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const BOT_VISIBLE_LITERAL_PATTERN =
  /\b(?:text|question|label|prompt|completionReply):\s*(['"`])|sendText\([^,]+,\s*(['"`])/;

const EXCLUDED_SUFFIXES = [
  '/config.ts',
  '/controls.ts',
  '/manifest.ts',
  '/messages.ts'
];

describe('official plugin localization', () => {
  it('does not add hard-coded bot-visible text outside message catalogs', async () => {
    const root = path.resolve(process.cwd(), 'src/plugins/official');
    const files = (await listTypeScriptFiles(root)).filter((file) =>
      !EXCLUDED_SUFFIXES.some((suffix) => file.endsWith(suffix))
    );
    const offenders: string[] = [];

    for (const file of files) {
      const source = await readFile(file, 'utf8');
      const lines = source.split(/\r?\n/);
      lines.forEach((line, index) => {
        if (!BOT_VISIBLE_LITERAL_PATTERN.test(line) || isEmptyTextLiteral(line)) {
          return;
        }
        offenders.push(`${path.relative(process.cwd(), file)}:${index + 1}: ${line.trim()}`);
      });
    }

    expect(offenders).toEqual([]);
  });
});

async function listTypeScriptFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      return listTypeScriptFiles(fullPath);
    }
    return entry.isFile() && entry.name.endsWith('.ts') ? [fullPath] : [];
  }));
  return files.flat().sort();
}

function isEmptyTextLiteral(line: string): boolean {
  return /\btext:\s*(?:''|""|``)(?:\s|,|;|$)/.test(line);
}
