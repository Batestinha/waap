// Check the executables and package database in the image that will run WABP.
'use strict';
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const manifestPath = path.join(__dirname, 'runtime-release.json');
const receipt = '/usr/local/share/wabp-runtime-inventory.json';
const hash = data => createHash('sha256').update(data).digest('hex');
const run = (program, args, cwd = root) => execFileSync(program, args, {
  cwd, encoding: 'utf8', timeout: 10000, env: { ...process.env, LC_ALL: 'C' }
}).trim();

function verify(expected, build) {
  const bytes = fs.readFileSync(manifestPath);
  assert.match(expected, /^[0-9a-f]{64}$/);
  assert.equal(hash(bytes), expected, 'runtime manifest digest');
  const spec = JSON.parse(bytes);
  assert.equal(spec.schemaVersion, 1);
  const arch = run('dpkg', ['--print-architecture']);
  assert.ok(['amd64', 'arm64'].includes(arch), 'supported image architecture');
  assert.equal(process.versions.node, spec.images.node.architectures[arch].version, 'Node.js');
  const docker = spec.images.docker.architectures[arch];
  assert.equal(run('docker', ['--version']).match(/^Docker version ([\d.]+),/)[1], docker.version, 'Docker CLI');
  assert.equal(run('docker', ['compose', 'version', '--short']).replace(/^v/, ''), docker.compose, 'Compose');

  const installed = run('dpkg-query', ['-W', '-f=${binary:Package}\t${Version}\t${db:Status-Status}\n'])
    .split('\n').filter(s => s.endsWith('\tinstalled')).sort();
  const packages = Object.fromEntries(installed.map(s => s.split('\t').slice(0, 2)));
  const checked = { ...spec.os.packages };
  for (const [key, version] of Object.entries(spec.os.archivePackages)) {
    const [pkg, target] = key.split(':');
    if (target === 'all' || target === arch) checked[pkg] = version;
  }
  for (const [name, version] of Object.entries(checked)) {
    assert.equal(packages[name] || packages[name + ':' + arch], version, name);
  }
  const chromium = run('chromium', ['--version']).match(/^Chromium ([\d.]+)/)[1];
  assert.equal(chromium, checked.chromium.split('-')[0], 'Chromium executable');
  for (const [name, version] of Object.entries(spec.npm)) {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'node_modules', name, 'package.json')));
    assert.equal(pkg.version, version, name);
  }
  for (const [file, sha] of Object.entries(spec.sourceHashes)) {
    assert.equal(hash(fs.readFileSync(path.join(root, file))), sha, file);
  }
  const proof = fs.readFileSync('/usr/local/share/wabp-runtime-go', 'utf8').trim().split('\n');
  assert.equal(proof.shift(), 'go' + spec.images.go.architectures[arch].version, 'native Go compiler');
  assert.deepEqual(proof.map(line => line.replace(/^[a-f0-9]{64}  /, '')).sort(), ['wabp-lifecycle-broker', 'wabp-whatsmeow-daemon']);
  if (build) {
    execFileSync('sha256sum', ['--check', '--status'], { cwd: '/usr/local/bin', input: proof.join('\n') + '\n' });
    assert.doesNotMatch(run('ldd', ['/usr/lib/chromium/chromium']), /not found/);
    run('pg_dump', ['--version']);
    run('redis-cli', ['--version']);
    run('ffmpeg', ['-version']);
  }
  const inventory = { manifestSha256: expected, architecture: arch, node: process.versions.node, chromium,
    go: spec.images.go.version, docker: docker.version, compose: docker.compose,
    debianPackages: installed.length, debianSha256: hash(installed.join('\n') + '\n'), nativeBinaries: proof };
  if (!build) assert.deepEqual(JSON.parse(fs.readFileSync(receipt)), inventory, 'qualified image inventory');
  return inventory;
}

const [mode, expected] = process.argv.slice(2);
assert.ok(mode === '--qualify' || mode === '--live', 'use --qualify or --live with the manifest SHA-256');
console.log(JSON.stringify(verify(expected, mode === '--qualify')));
