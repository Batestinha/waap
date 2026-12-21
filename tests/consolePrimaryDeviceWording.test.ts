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
// A number and a viewport size describe different things from the device holding a registration.
const PHONE = /\b(phones?(?!\s+(?:numbers?\b|or tablet layout\b))|smartphones?|telem[oó]ve(l|is)|telefones?)\b/i;
// Dovecote, the phone-number platform (12-07, named 12-09), is telephony: a bot's number sits on its eSIM card or
// moves into a physical phone that keeps a prepaid number alive. That phone is not an account's primary device, so
// Dovecote's own page and module, and its notification titles, rightly say phone.
const TELEPHONY_SOURCES = [
  'src/platform/operatorConsole/client/src/pages/dovecote/',
  'src/platform/operatorConsole/dovecoteModule.ts'
];
const TELEPHONY_TEXTS = [
  { file: 'src/platform/operatorConsole/notificationPolicy.ts', text: 'A number in a phone needs activity' }
];

function telephonyWording(found: string): boolean {
  const normalized = found.split(path.sep).join('/');
  return TELEPHONY_SOURCES.some((source) => normalized.startsWith(source))
    || TELEPHONY_TEXTS.some(({ file, text }) => normalized.startsWith(`${file}:`) && normalized.endsWith(`: ${text}`));
}

// CSS and script the console injects into WhatsApp Web are strings, but their comments are never shown.
function withoutCodeComments(value: string): string {
  return value.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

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
    if (value && PHONE.test(withoutCodeComments(value))) {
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
    expect(files.flatMap((file) => phoneWording(file)).filter((found) => !telephonyWording(found))).toEqual([]);
  });

  it('finds phone wording in prose and JSX but not in identifiers', () => {
    const sample = [
      "const contact = 'Phone number unavailable';",
      "const viewport = 'Use a phone or tablet layout';",
      "const primary = 'Primary phone';",
      "const layout = state.layout === 'phone';",
      "const label = 'Link the phone again';",
      "const title = `Waiting on the phone since ${when}`;",
      'const help = <span>Unlink phone</span>;',
      "const field = { phoneNumber: '', label: 'Phone' };",
      "const pt = 'O número de telefone';",
      "const ok = 'Open WhatsApp on the iPhone menu';",
      'const css = `/* a phone-width pane */ a { color: red }`;',
      'const script = `run();\n    // outside a phone-width pane\n    done();`;'
    ].join('\n');
    expect(phoneWording('sample.tsx', sample).map((line) => line.replace(/^sample\.tsx:\d+: /, ''))).toEqual([
      'Primary phone',
      'Link the phone again',
      'Waiting on the phone since',
      'Unlink phone',
      'Phone',
      'O número de telefone'
    ]);
  });
});
