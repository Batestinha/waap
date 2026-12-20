// Console entry styles for offline fixtures. Prints the CSS, or writes it to the file given.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import { compile } from '@tailwindcss/node';
import { Scanner } from '@tailwindcss/oxide';

const base = path.resolve('src/platform/operatorConsole/client/src');
const entry = path.join(base, 'main.tsx');
const source = ts.createSourceFile(entry, readFileSync(entry, 'utf8'), ts.ScriptTarget.Latest);
const styles = source.statements.flatMap(node => {
  if (!ts.isImportDeclaration(node) || node.importClause || !ts.isStringLiteral(node.moduleSpecifier)) return [];
  const file = node.moduleSpecifier.text;
  return file.endsWith('.css') ? [file] : [];
});
if (!styles.length) throw new Error('No stylesheet imports found in ' + entry);

const require = createRequire(import.meta.url);
const kitStyles = require.resolve('@topomare/ui/styles.css');
const css = [];
for (const file of styles) {
  const fullPath = path.resolve(base, file);
  const stylesheet = readFileSync(fullPath, 'utf8');
  if (file !== './ui.css') {
    css.push(stylesheet);
    continue;
  }
  const compiler = await compile(stylesheet, { base: path.dirname(fullPath), onDependency: () => undefined });
  const root = compiler.root === 'none' ? [] : compiler.root === null ? [{ base, pattern: '**/*', negated: false }] : [{ ...compiler.root, negated: false }];
  const candidates = new Scanner({ sources: [...root, ...compiler.sources] }).scan();
  // These URLs are relative to the UI kit. Inline the local fonts so both stdout consumers and file consumers can serve them.
  css.push(compiler.build(candidates).replace(/url\(["']?(\.\/fonts\/[\w.-]+\.ttf)["']?\)/gu, (_, font) => {
    const bytes = readFileSync(path.resolve(path.dirname(kitStyles), font));
    return `url("data:font/ttf;base64,${bytes.toString('base64')}")`;
  }));
}

const output = css.join('\n');
if (process.argv[2]) writeFileSync(process.argv[2], output); else process.stdout.write(output);
