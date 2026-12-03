// Shared by the boundary checks: count rule matches per source file and compare them with a
// recorded baseline that may only shrink.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** Non-test TypeScript sources below the given roots, as sorted repository-relative POSIX paths. */
export function sourceFiles(root, scannedRoots) {
  const walk = (dir) => readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      return entry === 'node_modules' || entry === 'dist' ? [] : walk(path);
    }
    return /\.(ts|tsx|mts|cts)$/.test(entry) && !/\.test\.(ts|tsx)$/.test(entry) ? [path] : [];
  });
  return scannedRoots.flatMap((scanRoot) => walk(join(root, scanRoot)))
    .map((path) => relative(root, path).split(sep).join('/'))
    .sort();
}

/** Compare counts ({ file: { rule: n } }) with a baseline of the same shape. */
export function compareCounts(baseline, counts) {
  const grown = [];
  const shrunk = [];
  for (const [file, fileCounts] of Object.entries(counts)) {
    for (const [rule, count] of Object.entries(fileCounts)) {
      const allowed = baseline[file]?.[rule] ?? 0;
      if (count > allowed) grown.push(`${file}: ${rule} ${allowed} → ${count}`);
      else if (count < allowed) shrunk.push(`${file}: ${rule} ${allowed} → ${count}`);
    }
  }
  for (const [file, fileCounts] of Object.entries(baseline)) {
    for (const [rule, allowed] of Object.entries(fileCounts)) {
      if (!counts[file]?.[rule]) shrunk.push(`${file}: ${rule} ${allowed} → 0`);
    }
  }
  return { grown, shrunk };
}

/** Run the ratchet as a command: `--update` rewrites the baseline, anything else checks it. */
export function enforceRatchet({ root, baselinePath, counts, grownHelp, shrunkHelp, success }) {
  const sorted = Object.fromEntries(Object.keys(counts).sort().map((file) => [file, counts[file]]));
  if (process.argv.includes('--update')) {
    writeFileSync(baselinePath, `${JSON.stringify(sorted, null, 2)}\n`);
    console.log(`Wrote ${relative(root, baselinePath)} (${Object.keys(sorted).length} files).`);
    return;
  }
  const { grown, shrunk } = compareCounts(JSON.parse(readFileSync(baselinePath, 'utf8')), sorted);
  const [help, lines] = grown.length > 0 ? [grownHelp, grown] : [shrunkHelp, shrunk];
  if (lines.length > 0) {
    for (const line of help) console.error(line);
    for (const line of lines) console.error(`  ${line}`);
    process.exit(1);
  }
  console.log(success(Object.keys(sorted).length));
}
