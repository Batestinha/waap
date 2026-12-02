#!/usr/bin/env python3
"""Export the public WABP tree from this private repository.

  python3 ops/public-export/export.py --rev <commit> --out <empty dir> [--deny <file>]

The private repository (Batestinha/wabp) keeps the maintainers' release and deployment tooling. The public
repository (Batestinha/whatsapp-bot-platform) gets everything else, exported from a released commit:

1. `git archive <rev>` into --out, then the private paths below are removed.
2. Transforms: the vendored whatsmeow test (hash-pinned here) gets synthetic identifiers, with its patch and
   provenance hashes recomputed; package.json loses scripts that run private tooling.
3. Checks, any failure aborts: no public file names a private path outside the allowlist, no static private
   marker (hosts, private paths, personal e-mail), and nothing from the --deny file (one identifier or full name per
   line, generated from the live database by deny-from-live.sh, kept outside every repository).
"""
import argparse, hashlib, io, json, re, shutil, subprocess, sys, tarfile
from pathlib import Path

PRIVATE_PATHS = [
    'ops/transport-updates', 'ops/release', 'ops/portability', 'ops/identity-cutover', 'ops/historical', 'ops/docs',
    'ops/wabp-backup-restore-rehearsal', 'ops/dependency-maintenance', 'ops/public-export', 'ops/AGENTS.production.md',
    '.github/workflows/dependency-qualification.yml', '.github/workflows/release-candidate-image.yml',
    '.github/workflows/topomare-mfa-image.yml',
    # Tests and scripts of the private tooling above.
    'scripts/update-dependencies.mjs', 'scripts/check-production-container-contract.mjs', 'scripts/check-topomare-port-plan.mjs',
    'scripts/tests/coordinated-backup.test.py', 'scripts/tests/host-evidence-file.test.mjs',
    'scripts/tests/release-image-manifest.test.mjs', 'scripts/tests/sqlite-row-contract.test.mjs',
    'tests/hostPortabilityContract.test.ts', 'tests/legacyPiwigoGalleryCutover.test.ts',
    'tests/wabpBackupRestoreRehearsal.test.ts', 'tests/topomarePortPlan.test.ts',
]
# Public files that may mention a private path in prose (they describe the maintainers' deployment); docs/*.md
# and AGENTS.md likewise.
MENTION_ALLOWED = {
    '.dockerignore', 'docker-compose.production.yml', '.env.docker.example', 'docs/docker.md',
    'docs/operations-reference.md', 'docs/README.md', 'docs/topomare-mfa-whatsapp-delivery.md',
    'docs/wabp-backup-restore-rehearsal.md', 'docs/phone-ui-testing.md', 'scripts/check-plugin-bundle.mjs',
    'docs/official-plugins.md', 'docs/plugin-store.md', 'ops/dependencies/README.md',
}
STATIC_DENY = [r'strongsidecar', r'topomare-private', r'169\.254\.74\.1', r'/home/(?:sidecar|strongsidecar)\b',
               r'disroot\.org', r'simplelogin', r'Diogo', r'Magn[eé]lson', r'Giz\.ela']
VENDOR = 'src/platform/transport/whatsmeow/internal/third_party/whatsmeow'
VENDOR_TEST = VENDOR + '/msgsecret_event_response_test.go'
VENDOR_PATCH = 'ops/vendor/whatsmeow/patches/0001-topomare-protocol-and-contact-support.patch'
PROVENANCE = 'ops/vendor/whatsmeow/provenance.json'


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def tree_hash(root: Path) -> str:
    """verify.go's treeHash: sorted [{path, sha256}] as compact Go JSON."""
    files = sorted((p.relative_to(root).as_posix(), sha(p.read_bytes())) for p in root.rglob('*') if p.is_file())
    encoded = json.dumps([{'path': n, 'sha256': h} for n, h in files], separators=(',', ':'), ensure_ascii=False)
    return sha(encoded.replace('<', '\\u003c').replace('>', '\\u003e').replace('&', '\\u0026').encode())


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--rev', required=True)
    parser.add_argument('--out', required=True, type=Path)
    parser.add_argument('--deny', type=Path)
    args = parser.parse_args()
    repo = Path(subprocess.check_output(['git', 'rev-parse', '--show-toplevel'], text=True).strip())
    out = args.out
    if out.exists() and any(out.iterdir()):
        sys.exit(f'{out} is not empty')
    out.mkdir(parents=True, exist_ok=True)
    rev = subprocess.check_output(['git', '-C', str(repo), 'rev-parse', args.rev + '^{commit}'], text=True).strip()
    archive = subprocess.check_output(['git', '-C', str(repo), 'archive', '--format=tar', rev])
    with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
        tar.extractall(out, filter='data')
    scrub = json.loads((repo / 'ops/public-export/vendor-scrub.json').read_text())['replace']

    for private in PRIVATE_PATHS:
        target = out / private
        if target.is_dir(): shutil.rmtree(target)
        elif target.exists(): target.unlink()

    # Vendored whatsmeow test: same substitution in the installed file and in the patch that produces it.
    vendor_root = out / VENDOR
    before = tree_hash(vendor_root)
    provenance = json.loads((out / PROVENANCE).read_text())
    if before != provenance['vendoredTreeSha256']:
        sys.exit('vendored whatsmeow tree does not match its provenance before the export transform')
    for relative in (VENDOR_TEST, VENDOR_PATCH):
        path = out / relative
        text = path.read_text()
        for real, public in scrub.items():
            text = text.replace(real, public)
        path.write_text(text)
    for patch in provenance['patches']:
        patch['sha256'] = sha((out / 'ops/vendor/whatsmeow' / patch['path']).read_bytes())
    provenance['vendoredTreeSha256'] = tree_hash(vendor_root)
    (out / PROVENANCE).write_text(json.dumps(provenance, indent=2) + '\n')

    package = json.loads((out / 'package.json').read_text())
    # Only the vendored packages the lockfile installs; older builds stay with the private release tooling.
    lock = (out / 'package-lock.json').read_text()
    for tarball in (out / 'vendor/topomare').glob('*.tgz'):
        if tarball.name not in lock: tarball.unlink()
    private_ref = re.compile('|'.join(re.escape(p) for p in PRIVATE_PATHS))
    package['scripts'] = {k: v for k, v in package['scripts'].items() if not private_ref.search(v)}
    (out / 'package.json').write_text(json.dumps(package, indent=2) + '\n')

    problems = []
    texts = {}
    for path in out.rglob('*'):
        if not path.is_file(): continue
        relative = path.relative_to(out).as_posix()
        try: texts[relative] = path.read_text(encoding='utf-8')
        except UnicodeDecodeError: continue
    for relative, text in texts.items():
        if relative not in MENTION_ALLOWED and not relative.startswith('docs/') and relative != 'AGENTS.md' and private_ref.search(text):
            problems.append(f'{relative}: names a private path ({private_ref.search(text).group(0)})')
        for pattern in STATIC_DENY:
            if re.search(pattern, text):
                problems.append(f'{relative}: private marker /{pattern}/')
    if args.deny:
        deny = [line.strip() for line in args.deny.read_text(encoding='utf-8').splitlines() if line.strip()]
        for relative, text in texts.items():
            for value in deny:
                hit = re.search(r'(?<!\d)' + re.escape(value) + r'(?!\d)', text) if value.isdigit() else (value in text)
                if hit: problems.append(f'{relative}: live identifier or name (deny entry {deny.index(value) + 1})')
    if problems:
        print('\n'.join(sorted(set(problems))), file=sys.stderr)
        print(f'{len(set(problems))} problem(s); nothing to publish.', file=sys.stderr)
        return 1
    (out / '.public-export.json').write_text(json.dumps({'sourceRevision': rev}, indent=2) + '\n')
    print(f'exported {rev[:12]} to {out}: {len(texts)} text files checked')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
