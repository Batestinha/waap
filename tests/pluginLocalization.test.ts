import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// A key inside a string literal (for example `startsWith('prompt:')`) is not an object property.
const BOT_VISIBLE_LITERAL_PATTERN =
  /(?<![\w'"`])(?:text|question|label|prompt|completionReply):\s*(['"`])|sendText\([^,]+,\s*(['"`])/;

const EXCLUDED_SUFFIXES = [
  '/config.ts',
  '/controls.ts',
  '/manifest.ts',
  '/messages.ts',
  '/templateVariables.ts'
];

describe('official plugin localization', () => {
  it('does not add hard-coded bot-visible text outside message catalogs', async () => {
    const root = path.resolve(process.cwd(), 'src/plugins/official');
    const files = (await listTypeScriptFiles(root)).filter((file) =>
      !EXCLUDED_SUFFIXES.some((suffix) => file.replaceAll('\\', '/').endsWith(suffix))
    );
    const offenders: string[] = [];

    for (const file of files) {
      const source = await readFile(file, 'utf8');
      const sampleLines = operatorConsoleSampleLines(file, source);
      const lines = source.split(/\r?\n/);
      lines.forEach((line, index) => {
        if (!BOT_VISIBLE_LITERAL_PATTERN.test(line) || isEmptyTextLiteral(line) || sampleLines.has(index)) {
          return;
        }
        offenders.push(`${path.relative(process.cwd(), file)}:${index + 1}: ${line.trim()}`);
      });
    }

    expect(offenders).toEqual([]);
  });
});

function operatorConsoleSampleLines(file: string, source: string): Set<number> {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const lines = new Set<number>();
  for (const statement of parsed.statements) {
    if (!ts.isVariableStatement(statement) || !ts.getJSDocTags(statement).some((tag) => tag.tagName.text === 'operatorConsoleSamples')) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!declaration.initializer || !ts.isObjectLiteralExpression(declaration.initializer)) continue;
      const start = parsed.getLineAndCharacterOfPosition(declaration.initializer.getStart(parsed)).line;
      const end = parsed.getLineAndCharacterOfPosition(declaration.initializer.getEnd()).line;
      for (let line = start; line <= end; line++) lines.add(line);
    }
  }
  return lines;
}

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
