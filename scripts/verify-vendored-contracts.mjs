import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const contractDirectories = ['src/platform/integrations/piwigoGalleryCallback/contracts'];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export async function verifyVendoredContract(directory) {
  const provenance = JSON.parse(await readFile(path.join(directory, 'provenance.json'), 'utf8'));
  if (provenance.schemaVersion !== 1 || !/^[a-f0-9]{40}$/.test(provenance.upstreamCommit) ||
    !provenance.upstreamRepository.startsWith('https://github.com/') || !provenance.files?.length) {
    throw new Error('Invalid vendored contract provenance');
  }
  const seen = new Set();
  for (const file of provenance.files) {
    if (!/^[A-Za-z0-9_.-]+$/.test(file.path) || ['.', '..'].includes(file.path) || seen.has(file.path)) {
      throw new Error('Invalid or duplicate vendored contract path');
    }
    seen.add(file.path);
    const pristine = await readRegular(path.join(directory, '.source', `${file.path}.source`));
    if (sha256(pristine) !== file.upstreamSha256) throw new Error(`Upstream provenance mismatch: ${file.path}`);
    let reconstructed = pristine;
    for (const patch of file.importReplacements) {
      if (!patch.from || typeof patch.to !== 'string') throw new Error('Invalid import patch');
      const text = reconstructed.toString('utf8');
      if (text.split(patch.from).length !== 2) throw new Error(`Import patch conflict: ${file.path}`);
      reconstructed = Buffer.from(text.replace(patch.from, patch.to), 'utf8');
    }
    const actual = await readRegular(path.join(directory, file.path));
    if (!actual.equals(reconstructed) || sha256(actual) !== file.vendoredSha256) {
      throw new Error(`Vendor reconstruction mismatch: ${file.path}`);
    }
  }
  return { repository: provenance.upstreamRepository, commit: provenance.upstreamCommit, files: seen.size };
}

async function readRegular(filename) {
  const info = await lstat(filename);
  if (!info.isFile() || info.nlink !== 1) throw new Error('Contract input must be a regular single-link file');
  return readFile(filename);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const directory of contractDirectories) {
    const result = await verifyVendoredContract(path.join(repository, directory));
    console.log(`${directory}: ${result.files} files reconstructed from ${result.commit}`);
  }
}
