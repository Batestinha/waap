import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

const clientRoot = join(process.cwd(), 'src/platform/operatorConsole/client/src');
const exceptionMarker = 'StringListInput exception:';
const sharedInput = 'components/SchemaForm.tsx';
const findings = [];

function check(file) {
  const relativePath = relative(clientRoot, file);
  const text = readFileSync(file, 'utf8');
  if (relativePath === sharedInput || !text.includes('ComboBox')) return;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const lines = text.split(/\r?\n/);

  function visit(node) {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(source) === 'ComboBox') {
      const multiple = node.attributes.properties.some(attribute =>
        ts.isJsxAttribute(attribute) && attribute.name.getText(source) === 'multiple');
      if (multiple) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        const context = lines.slice(Math.max(0, line - 4), line + 3).join('\n');
        if (!context.includes(exceptionMarker)) findings.push(`${relativePath}:${line + 1}`);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(source);
}

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (entry.name.endsWith('.tsx')) check(path);
  }
}

walk(clientRoot);
if (findings.length) {
  console.error('Use StringListInput for multiple strings or add a nearby StringListInput exception comment.');
  for (const location of findings) console.error(`- ${location}`);
  process.exitCode = 1;
}
