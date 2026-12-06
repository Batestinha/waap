import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// The console speaks of an account's primary device, never of a phone (user, 12-05): the account the bot
// uses can live on any primary device. Everything the console can show is checked: JSX text, and strings
// or template parts that read as prose (a space in them, or a capital first letter). Lower-case single
// words such as the 'phone' layout key or `phoneNumber` fields are identifiers, and comments are skipped.
// The compatibility monitor's journeys and issues are shown on a console page too, and so are private-probe results.
const ROOTS = ['src/platform/operatorConsole', 'src/platform/webCompatibility', 'src/platform/transport/privateProbes'];
const PHONE = /\b(phones?|smartphones?|telem[oó]ve(l|is)|telefones?)\b/i;

function consoleSourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return consoleSourceFiles(full);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
  });
}

function phoneWording(file: string, text = readFileSync(file, 'utf8')): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    let value: string | undefined;
    if (ts.isJsxText(node)) {
      value = node.text;
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node)
      || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      value = /\s/.test(node.text.trim()) || /^[A-Z]/.test(node.text) ? node.text : undefined;
    }
    if (value && PHONE.test(value)) {
      found.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${value.trim()}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe('console wording', () => {
  it('says primary device, never phone', () => {
    const files = ROOTS.flatMap((root) => consoleSourceFiles(root));
    expect(files.length).toBeGreaterThan(100);
    expect(files.flatMap((file) => phoneWording(file))).toEqual([]);
  });

  it('finds phone wording in prose and JSX but not in identifiers', () => {
    const sample = [
      "const layout = state.layout === 'phone';",
      "const label = 'Link the phone again';",
      "const title = `Waiting on the phone since ${when}`;",
      'const help = <span>Unlink phone</span>;',
      "const field = { phoneNumber: '', label: 'Phone' };",
      "const pt = 'O número de telefone';",
      "const ok = 'Open WhatsApp on the iPhone menu';"
    ].join('\n');
    expect(phoneWording('sample.tsx', sample).map((line) => line.replace(/^sample\.tsx:\d+: /, ''))).toEqual([
      'Link the phone again',
      'Waiting on the phone since',
      'Unlink phone',
      'Phone',
      'O número de telefone'
    ]);
  });
});
