// The operator console's stylesheet as the browser gets it (Tailwind + the @topomare/ui kit + styles.css), for fixtures
// that bundle console code with esbuild instead of Vite. Prints the CSS, or writes it to the file given.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { compile } from '@tailwindcss/node';
import { Scanner } from '@tailwindcss/oxide';

const base = path.resolve('src/platform/operatorConsole/client/src');
const compiler = await compile(readFileSync(path.join(base, 'ui.css'), 'utf8'), { base, onDependency: () => undefined });
const root = compiler.root === 'none' ? [] : compiler.root === null ? [{ base, pattern: '**/*', negated: false }] : [{ ...compiler.root, negated: false }];
const candidates = new Scanner({ sources: [...root, ...compiler.sources] }).scan();
const css = compiler.build(candidates) + '\n' + readFileSync(path.join(base, 'styles.css'), 'utf8');
if (process.argv[2]) writeFileSync(process.argv[2], css); else process.stdout.write(css);
