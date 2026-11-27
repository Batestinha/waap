// Run inside the immutable WABP baseline without service volumes or credentials.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { snapshot, packages, pgMajor } = JSON.parse(process.argv[2]);
if (!/^\d{8}T000000Z$/.test(snapshot) || !packages.every(p => /^[a-z0-9][a-z0-9+.-]+$/.test(p)) ||
    !/^\d{2}$/.test(pgMajor)) throw Error('Invalid snapshot or package selection');
const run = (program, args) => execFileSync(program, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
fs.writeFileSync('/tmp/resolver-apt.conf', 'Dir::Etc::Parts "-";\n');
process.env.APT_CONFIG = '/tmp/resolver-apt.conf';
function repository(name, entries) {
  const root = '/tmp/' + name;
  fs.mkdirSync(root + '/lists/partial', { recursive: true });
  fs.mkdirSync(root + '/cache/archives/partial', { recursive: true });
  fs.writeFileSync(root + '/sources.list', entries.join('\n') + '\n');
  const opts = ['-o', 'Dir::Etc::sourcelist=' + root + '/sources.list', '-o', 'Dir::Etc::sourceparts=-',
    '-o', 'Dir::State::lists=' + root + '/lists', '-o', 'Dir::Cache=' + root + '/cache',
    '-o', 'APT::Architectures::=amd64', '-o', 'APT::Architectures::=arm64',
    '-o', 'APT::Sandbox::User=root', '-o', 'Acquire::Languages=none', '-o', 'Acquire::Retries=2',
    '-o', 'Acquire::http::Timeout=25', '-o', 'Acquire::https::Timeout=25',
    '-o', 'APT::Update::Error-Mode=any', '-o', 'Debug::NoLocking=1'];
  run('apt-get', [...opts, 'update']);
  return (tool, ...args) => run(tool, [...opts, ...args]);
}
const suite = 'bookworm';
const base = 'https://snapshot.debian.org/archive/';
const debian = repository('debian', [['debian', suite], ['debian', suite + '-updates'],
  ['debian-security', suite + '-security']].map(([archive, component]) =>
  'deb [check-valid-until=no signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] ' +
  base + archive + '/' + snapshot + '/ ' + component + ' main'));
const pins = {};
for (const pkg of packages) {
  const common = /^Architecture: all$/m.test(debian('apt-cache', '--no-all-versions', 'show', pkg));
  const versions = ['amd64', 'arm64'].map(arch => {
    const result = debian('apt-cache', 'policy', common ? pkg : pkg + ':' + arch);
    const version = result.match(/^\s*Candidate: (\S+)$/m)?.[1];
    if (!version || !/^[0-9][0-9A-Za-z.+:~-]*$/.test(version)) throw Error('Missing Debian candidate for ' + pkg + ':' + arch);
    return version;
  });
  if (versions[0] !== versions[1]) throw Error('Package architectures disagree for ' + pkg);
  pins[pkg] = versions[0];
}
const simulated = debian('apt-get', '-s', '--with-new-pkgs', '--no-remove', 'upgrade');
const upgrades = Object.fromEntries([...simulated.matchAll(/^Inst (\S+) (?:\[[^\]]+\] )?\((\S+)/gm)].map(m => [m[1], m[2]]));
fs.rmSync('/tmp/debian', { recursive: true });
const archive = 'https://apt-archive.postgresql.org/pub/repos/apt/';
const pg = repository('pgdg', ['deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.gpg] ' +
  archive + ' ' + suite + '-pgdg-archive main']);
const pgFiles = {};
for (const [pkg, arch] of [['postgresql-client-common','all'], ...['libpq5','postgresql-client-' + pgMajor].flatMap(p =>
  ['amd64','arm64'].map(a => [p, a]))]) {
  const binary = arch === 'all' ? pkg : pkg + ':' + arch;
  const version = pg('apt-cache', 'madison', binary).split('\n').map(l => l.split('|')[1]?.trim())
    .find(v => v && (pkg === 'postgresql-client-common' || v.startsWith(pgMajor + '.')) && v.includes('pgdg12'));
  if (!version || !/^[0-9][0-9A-Za-z.+:~-]*$/.test(version)) throw Error('Missing verified PGDG version for ' + binary);
  const installed = run('dpkg-query', ['-W', '-f=${Version}', pkg]);
  run('dpkg', ['--compare-versions', version, 'ge', installed]);
  const paragraph = pg('apt-cache', 'show', binary + '=' + version).split(/\n\s*\n/).find(p => /^Filename: /m.test(p));
  const fields = Object.fromEntries((paragraph || '').split('\n').filter(l => /^[A-Za-z][\w-]*: /.test(l)).map(l => {
    const n = l.indexOf(': '); return [l.slice(0,n), l.slice(n+2)];
  }));
  if (fields.Package !== pkg || fields.Version !== version || fields.Architecture !== arch ||
      !/^pool\/[A-Za-z0-9+_.~%/-]+\.deb$/.test(fields.Filename || '') || fields.Filename.includes('..') ||
      !/^[0-9a-f]{64}$/.test(fields.SHA256 || '')) throw Error('Unexpected PGDG package evidence for ' + binary);
  pgFiles[pkg + ':' + arch] = {version, url: archive + fields.Filename, sha256: fields.SHA256};
}
console.log(JSON.stringify({ snapshot, pins, upgrades, pgFiles }));
