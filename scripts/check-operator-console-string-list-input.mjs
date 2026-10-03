import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const clientRoot = join(process.cwd(), 'src/platform/operatorConsole/client/src');
const exceptionMarker = 'StringListInput exception:';

function walk(dir) {
  const entries = readdirSync(dir);
  return entries.flatMap((entry) => {
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      return walk(path);
    }
    return /\.(tsx|ts)$/.test(entry) ? [path] : [];
  });
}

function openingTag(lines, index) {
  const result = [];
  for (let cursor = index; cursor < lines.length; cursor += 1) {
    const line = lines[cursor] ?? '';
    result.push(line);
    if (line.includes('>')) {
      break;
    }
  }
  return result.join('\n');
}

const findings = [];

for (const file of walk(clientRoot)) {
  const source = readFileSync(file, 'utf8');
  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index]?.includes('<Select')) {
      continue;
    }
    const selectBlock = openingTag(lines, index);
    const modeMatch = selectBlock.match(/<Select\b[\s\S]*?\bmode\s*=\s*["'](multiple|tags)["']/);
    if (!modeMatch) {
      continue;
    }
    const exceptionContext = lines.slice(Math.max(0, index - 4), Math.min(lines.length, index + 3)).join('\n');
    if (exceptionContext.includes(exceptionMarker)) {
      continue;
    }
    findings.push({
      file: relative(process.cwd(), file),
      line: index + 1,
      mode: modeMatch[1] ?? 'unknown'
    });
  }
}

if (findings.length > 0) {
  console.error('Direct operator-console Ant Design multi-value Select usage is not allowed by default.');
  console.error('Use StringListInput / SchemaValueInput for string[] selectors, or add a nearby "StringListInput exception:" comment with the specific UX reason.');
  for (const finding of findings) {
    console.error(`- ${finding.file}:${finding.line} uses <Select mode="${finding.mode}">`);
  }
  process.exit(1);
}
