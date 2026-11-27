"""Qualify the exact source tree on the guarded build host; operator credentials stay local."""
import base64
from contextlib import contextmanager
import hashlib
import json
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import tarfile
import tempfile
import time

from candidate import go_source, npm_source, tree_digest
from releases import NATIVE, NPM, PROVENANCE, read_json, read_url

HERE = Path(__file__).resolve().parent
HOST = "strongsidecar"
REGISTRY = "169.254.74.1:5055/topomare/wabp-transport-updates"
QUALIFY = r"""
FROM updated AS verified
COPY --chown=62003:62003 tests/ /app/tests/
COPY --chown=62003:62003 src/ /app/src/
COPY --chown=62003:62003 packages/ /app/packages/
COPY --chown=62003:62003 tsconfig*.json /app/
COPY --chown=62003:62003 scripts/test-whatsapp-web-compact.ts /app/scripts/
RUN --network=none NODE_OPTIONS=--max-old-space-size=1792 ./node_modules/.bin/tsc --noEmit -p tsconfig.build.json
RUN --network=none npm run deps:verify:baileys && npm run deps:verify:whatsapp-web \
 && DATABASE_URL=postgresql://fixture:fixture@127.0.0.1:1/fixture REDIS_URL=redis://127.0.0.1:1 \
    SECRET_ENCRYPTION_KEY=0000000000000000000000000000000000000000000000000000000000000000 \
    NODE_OPTIONS=--max-old-space-size=1280 ./node_modules/.bin/vitest run --maxWorkers=1 \
    tests/whatsappWebCompatibility.test.ts \
 && HOME=/tmp node -e "require('./dist/src/platform/webCompatibility/suites.js').runWebCompatibilitySuites(new AbortController().signal).then(f=>{if(f.length){console.error('Failed compatibility suites',f);process.exitCode=1}})" \
 && node -e "for (const file of ['dist/src/runtime/accountRuntime/main.js','dist/src/platform/operatorConsole/server.js','/usr/local/bin/wabp-whatsmeow-daemon']) if (!require('fs').statSync(file).isFile()) process.exit(1)" \
 && touch /tmp/transport-qualified
FROM updated AS release
COPY --from=verified /tmp/transport-qualified /usr/local/share/wabp-transport-qualified
"""
DB_FIXTURE = r"""
FROM {builder} AS {prefix}migration-test
RUN CGO_ENABLED=0 go test -c -o /out/migration-test ./internal/storecheck
FROM {postgres} AS {prefix}migration-fixture
COPY --from={prefix}migration-test /out/migration-test /usr/local/bin/migration-test
USER postgres
RUN --network=none --mount=type=tmpfs,target=/tmp initdb -A trust -D /tmp/pgdata >/dev/null \
 && pg_ctl -w -D /tmp/pgdata -o "-k /tmp -c listen_addresses=''" -l /tmp/pg.log start \
 && createdb -h /tmp wabp_sqlstore_test \
 && migration-test -test.list '^TestContactUsernameUpgradePostgres$' | grep -Fx TestContactUsernameUpgradePostgres \
 && WABP_SQLSTORE_TEST_URL='postgresql:///wabp_sqlstore_test?host=/tmp&sslmode=disable' migration-test -test.v -test.run '^TestContactUsernameUpgradePostgres$' \
 && pg_ctl -w -D /tmp/pgdata stop && touch /var/lib/postgresql/migration-qualified
"""

NODE_WITNESSES = {
    "addressbook": ("^address-book deletion", 1), "forwarding": ("forwarding", 3),
    "contact-actions": ("^(block|unblock) resolves", 4), "missing-contact-lid": ("stops before mutation", 2),
    "identifiers": ("^(Node message identifiers|chat inspection|unknown last-message|legacy identifiers)", 6),
    "pairing": ("^(pairing code|an IQ result|an acknowledged pairing|WABP notification|upstream custom pairing)", 7),
    "version-cache": ("^version resolution", 5),
}


def postgres_ref(ctx):
    match = re.search(r'WABP_POSTGRES_IMAGE:-([^}]+@sha256:[a-f0-9]{64})', (ctx / "docker-compose.yml").read_text())
    if not match:
        raise ValueError("disposable PostgreSQL fixture needs the repository's pinned image")
    return match.group(1)


def pristine_proof(source, ctx, name, proofs):
    """Test an upstream implementation before any WABP patch can mask the issue."""
    if not proofs:
        return ""
    pristine = ctx / "transport-upstream"
    if name in NPM:
        package = NPM[name]
        info = read_json(source / "package-lock.json")["packages"]["node_modules/" + package]
        npm_source(package, info["version"], pristine, info)
        test = "baileys" if name == "baileys" else "whatsapp-web"
        stage = f"""
FROM updated AS upstream-proof
USER root
RUN rm -rf /app/node_modules/{package}
COPY transport-upstream/ /app/node_modules/{package}/
COPY ops/dependencies/ /app/ops/dependencies/
USER 62003:62003
"""
        for issue in sorted(proofs):
            pattern, count = NODE_WITNESSES[issue]
            stage += (f"RUN --network=none node --test --test-reporter=tap --test-name-pattern={shlex.quote(pattern)} "
                      f"ops/dependencies/{test}-regression.test.mjs > /tmp/upstream-tests "
                      f"|| {{ cat /tmp/upstream-tests; exit 1; }}; cat /tmp/upstream-tests "
                      f"&& grep -Fx '# pass {count}' /tmp/upstream-tests\n")
    else:
        if not proofs <= {"event-response", "checksums", "contact-migration", "handler-queue"}:
            raise ValueError("unknown native upstream regression")
        meta = read_json(source / PROVENANCE)
        with tempfile.TemporaryDirectory(prefix="wabp-transport-module-") as scratch:
            archive = go_source(Path(scratch) / "gomod", meta["version"])
            if archive["Sum"] != meta["upstream"]["sum"] or tree_digest(Path(archive["Dir"])) != meta["upstream"]["treeSha256"]:
                raise ValueError("pristine regression module differs from candidate provenance")
            shutil.copytree(archive["Dir"], pristine)
        stage = """
FROM whatsmeow-daemon AS upstream-proof
COPY transport-upstream/ /upstream-whatsmeow/
WORKDIR /upstream-whatsmeow
"""
        if "checksums" in proofs:
            stage += ("RUN sha256sum go.sum > /tmp/upstream-sums && go mod download all "
                      "&& go mod verify && sha256sum -c /tmp/upstream-sums\n")
        for issue, fixture, test in (
                ("event-response", "msgsecret_event_response_test.go", "TestDecryptEventResponseUsesOriginalEventSecret"),
                ("handler-queue", "handler_queue_wabp_test.go", "TestSlowNodeReleasesQueueAfterTenSeconds")):
            if issue in proofs:
                stage += (f"COPY {NATIVE}/internal/third_party/whatsmeow/{fixture} ./{fixture}\n"
                          "RUN go mod download\n"
                          f"RUN --network=none go test -mod=readonly -count=1 -v -run '^{test}$' . "
                          f"> /tmp/go-test && grep '^--- PASS: {test} ' /tmp/go-test\n")
        stage += "WORKDIR /src\nRUN go mod edit -replace=go.mau.fi/whatsmeow=/upstream-whatsmeow\n"
    stage += "RUN --network=none touch /tmp/upstream-qualified\n"
    if "contact-migration" in proofs:
        stage += DB_FIXTURE.format(builder="upstream-proof", prefix="pristine-", postgres=postgres_ref(ctx))
    stage += "\nFROM release AS witnessed-release\nCOPY --from=upstream-proof /tmp/upstream-qualified /usr/local/share/wabp-upstream-qualified\n"
    if "contact-migration" in proofs:
        stage += ("COPY --from=pristine-migration-fixture /var/lib/postgresql/migration-qualified "
                  "/usr/local/share/wabp-upstream-migration-qualified\n")
    return stage


def command(args, **kwargs):
    return subprocess.check_output(args, text=True, **kwargs).strip()


def remote(script):
    return command(["ssh", "-o", "BatchMode=yes", HOST, script])


def live_images():
    script = """sudo -n python3 - <<'PY_REMOTE'
from pathlib import Path
import json, subprocess
verified=json.loads(subprocess.check_output(["node","/usr/local/libexec/topomare-host-portability/cli.mjs","verify-service",
                                            "--profile","/etc/topomare/host-profile.json","--service","wabp"],timeout=90))
store=Path("/etc/topomare/release-sets")/verified["releaseSetSha256"]/"release.json"
if Path("/etc/topomare/enabled-release-set.json").resolve() != store:
    raise ValueError("enabled WABP release changed during verification")
inventory=next(s for s in json.loads(store.read_bytes())["services"] if s["name"]=="wabp")
images={i["name"]:i["reference"] for i in inventory["images"]}
print(json.dumps({"application":images["WABP_APPLICATION_IMAGE"],"console":images["WABP_OPERATOR_CONSOLE_IMAGE"]}))
PY_REMOTE"""
    images = json.loads(remote(script))
    if not all(re.fullmatch(r"[\w.:/-]+@sha256:[0-9a-f]{64}", ref) for ref in images.values()):
        raise ValueError("production roles must have immutable image references")
    return images


def isolated_npm_change(root, base, package):
    """An overlay is valid only when the entire remaining npm graph is identical."""
    old = json.loads(command(["git", "show", base + ":package-lock.json"], cwd=root))
    new = read_json(root / "package-lock.json")
    module = "node_modules/" + package
    for lock in (old, new):
        if lock["packages"][module].get("hasInstallScript"):
            return False
        for key in ("version", "resolved", "integrity"):
            del lock["packages"][module][key]
        del lock["packages"][""]["dependencies"][package]
    return old == new


RUNTIME_MANIFEST = Path("ops/dependencies/runtime-release.json")


def qualify_inventory(source, docker, *, check_sdk=False):
    manifest = source / RUNTIME_MANIFEST
    if not manifest.is_file():
        return docker + QUALIFY
    sha = hashlib.sha256(manifest.read_bytes()).hexdigest()
    docker += f"RUN --network=none node ops/dependencies/runtime-verify.cjs --qualify {sha} > /tmp/runtime-inventory.json\n"
    checks = QUALIFY
    if check_sdk:
        checks = checks.replace("FROM updated AS verified", "FROM updated AS verified\n"
                    "RUN npm ci --include=dev --ignore-scripts --prefix packages/plugin-sdk\n"
                    "RUN --network=none NODE_OPTIONS=--max-old-space-size=1280 npm --prefix packages/plugin-sdk run build\n"
                    "RUN --network=none NODE_OPTIONS=--max-old-space-size=1792 npm run operator-console:typecheck")
    return (docker + checks + "COPY --from=verified /tmp/runtime-inventory.json /usr/local/share/wabp-runtime-inventory.json\n"
            + f"RUN --network=none node ops/dependencies/runtime-verify.cjs --live {sha}\n")


def small_context(source, ctx, name, base, bases):
    package = NPM[name]
    info = read_json(source / "package-lock.json")["packages"]["node_modules/" + package]
    payload = read_url(info["resolved"], limit=48*1024*1024)
    if info["integrity"] != "sha512-" + base64.b64encode(hashlib.sha512(payload).digest()).decode():
        raise ValueError("npm payload differs from candidate lock")
    (ctx / "package.tgz").write_bytes(payload)
    base_lock = subprocess.check_output(["git", "show", base + ":package-lock.json"], cwd=source)
    for file in ("package.json", "package-lock.json"):
        shutil.copyfile(source / file, ctx / file)
    for directory in ("patches", "ops/dependencies", "tests", "src", "packages"):
        shutil.copytree(source / directory, ctx / directory)
    for config in source.glob("tsconfig*.json"):
        shutil.copyfile(config, ctx / config.name)
    (ctx / "scripts").mkdir()
    shutil.copyfile(source / "scripts/test-whatsapp-web-compact.ts", ctx / "scripts/test-whatsapp-web-compact.ts")
    shutil.copyfile(source / "scripts/update-dependencies.mjs", ctx / "scripts/update-dependencies.mjs")
    (ctx / "selected").mkdir()
    (ctx / "selected/.keep").touch()
    for patch in (ctx / "patches").glob(package.replace("/", "+") + "+" + info["version"] + "*.patch"):
        shutil.copyfile(patch, ctx / "selected" / patch.name)
    for role, ref in bases.items():
        (ctx / ("base-" + role)).write_text(ref)
    (ctx / "previous-lock.json").write_bytes(base_lock)
    docker = rf"""ARG BASE_IMAGE
FROM $BASE_IMAGE AS updated
USER root
WORKDIR /app
COPY previous-lock.json /tmp/wabp-previous-lock.json
RUN node -e "require('node:assert/strict').deepEqual(require('/app/package-lock.json').packages, require('/tmp/wabp-previous-lock.json').packages)" && rm /tmp/wabp-previous-lock.json
COPY package.tgz /tmp/wabp-release.tgz
RUN echo '{hashlib.sha512(payload).hexdigest()}  /tmp/wabp-release.tgz' | sha512sum -c - \
 && rm -rf /app/node_modules/{package} /app/patches && mkdir -p /app/node_modules/{package} \
 && tar --no-same-owner -xzf /tmp/wabp-release.tgz --strip-components=1 -C /app/node_modules/{package} && rm /tmp/wabp-release.tgz
COPY --chown=62003:62003 package*.json /app/
COPY --chown=62003:62003 patches/ /app/patches/
COPY --chown=62003:62003 selected/ /app/transport-selected-patches/
COPY --chown=62003:62003 ops/dependencies/ /app/ops/dependencies/
COPY --chown=62003:62003 scripts/update-dependencies.mjs /app/scripts/
RUN --network=none ./node_modules/.bin/patch-package --error-on-fail --patch-dir transport-selected-patches && rm -rf /app/transport-selected-patches
USER 62003:62003
"""
    return qualify_inventory(source, docker)


NATIVE_EVIDENCE_COPY = "COPY ops/vendor/whatsmeow/ /app/ops/vendor/whatsmeow/"


def native_stages(docker):
    # Only split the repository's known multi-stage layout.
    start = re.search(r"^FROM \S+ AS docker-cli$", docker, re.MULTILINE)
    if not start or not re.search(r"^FROM \S+ AS whatsmeow-daemon$", docker[:start.start()], re.MULTILINE):
        return "", docker
    return docker[:start.start()], docker[start.start():]


def isolated_native_change(source, base):
    paths = command(["git", "diff", "--name-only", base, "HEAD"], cwd=source).splitlines()
    if any(p not in ("Dockerfile", str(RUNTIME_MANIFEST)) and not p.startswith((str(NATIVE) + "/", "ops/vendor/whatsmeow/", "ops/transport-updates/"))
           for p in paths):
        return False
    if any(p.startswith(str(NATIVE) + "/") and p.endswith((".ts", ".tsx", ".js", ".mjs", ".cjs")) for p in paths):
        return False
    # The first native rollout also adds the verified patch and metadata files to normal image builds.
    # Other changes to the application stages require a complete image build.
    def runtime_instructions(docker):
        native, runtime = native_stages(docker)
        if not native:
            return None
        return [line for line in runtime.splitlines() if line.strip() and not line.lstrip().startswith("#")
                and line != NATIVE_EVIDENCE_COPY]
    before = runtime_instructions(command(["git", "show", base + ":Dockerfile"], cwd=source))
    after = runtime_instructions((source / "Dockerfile").read_text())
    return before is not None and before == after


def full_context(source, ctx, name, native_bases=None):
    with subprocess.Popen(["git", "archive", "HEAD"], cwd=source, stdout=subprocess.PIPE) as git:
        with tarfile.open(fileobj=git.stdout, mode="r|") as files:
            files.extractall(ctx, filter="data")
        if git.wait():
            raise RuntimeError("could not archive candidate")
    rules = (ctx / ".dockerignore").read_text() + "\n!tests/\n!tests/**\n"
    (ctx / "Transport.Dockerfile.dockerignore").write_text(rules)
    docker = (ctx / "Dockerfile").read_text().replace("NODE_OPTIONS=--max-old-space-size=3072",
                                                       "NODE_OPTIONS=--max-old-space-size=1792")
    if native_bases:
        for role, ref in native_bases.items():
            (ctx / ("base-" + role)).write_text(ref)
        (ctx / "native-overlay").touch()
        native, runtime = native_stages(docker)
        copies = [line for line in runtime.splitlines() if line.startswith("COPY --from=whatsmeow-daemon ")]
        docker = "ARG BASE_IMAGE\n" + native
    runtime_update = name == "runtime-dependencies"
    if name == "whatsmeow" or runtime_update:
        docker += DB_FIXTURE.format(builder="whatsmeow-daemon", prefix="", postgres=postgres_ref(ctx))
    has_inventory = (source / RUNTIME_MANIFEST).is_file()
    if has_inventory:
        docker += r"""
FROM whatsmeow-daemon AS runtime-proof
RUN --network=none go mod verify && cd /out && go env GOVERSION > go-runtime-proof \
 && for binary in wabp-whatsmeow-daemon wabp-lifecycle-broker; do \
      test "$(go version -m "$binary" | head -1 | awk '{print $2}')" = "$(go env GOVERSION)" \
      && sha256sum "$binary" >> go-runtime-proof || exit 1; done
"""
    if native_bases:
        docker += (f"\nFROM $BASE_IMAGE AS updated\nUSER root\nWORKDIR /app\n"
                   f"RUN --network=none rm -rf /app/{NATIVE} /app/ops/vendor/whatsmeow\n"
                   f"COPY --chown=62003:62003 {NATIVE}/ /app/{NATIVE}/\n"
                   "COPY --chown=62003:62003 Dockerfile /app/Dockerfile\n" +
                   "\n".join([*copies, NATIVE_EVIDENCE_COPY, "USER 62003:62003", ""]))
    else:
        docker += "\nFROM app AS updated\n"
    if name == "whatsmeow" or runtime_update:
        docker += "COPY --from=migration-fixture /var/lib/postgresql/migration-qualified /usr/local/share/wabp-migration-qualified\n"
        digest = hashlib.sha256((source / PROVENANCE).read_bytes()).hexdigest()
        docker += f"RUN --network=none echo '{digest}  /app/{PROVENANCE}' | sha256sum -c -\n"
    if has_inventory:
        docker += "COPY --from=runtime-proof /out/go-runtime-proof /usr/local/share/wabp-runtime-go\n"
        if native_bases:
            docker += "COPY --chown=62003:62003 ops/dependencies/ /app/ops/dependencies/\n"
    docker = qualify_inventory(source, docker, check_sdk=runtime_update)
    if runtime_update:
        sha = hashlib.sha256((source / RUNTIME_MANIFEST).read_bytes()).hexdigest()
        # Identifiable BuildKit records let operators retire this inventory's private
        # cache by exact ID while shared content keeps its normal cache keys.
        stages = re.findall(r"(?m)^FROM \S+ AS ([a-z][a-z0-9-]*)$", docker)
        aliases = {s: f"wabp-{sha[:12]}-{s}" for s in stages}
        return re.sub(r"(?m)(^FROM | AS |--from=)(" + "|".join(sorted(stages, key=len, reverse=True)) +
                      r")(?=\s|$)", lambda m: m[1] + aliases[m[2]], docker)
    return docker


@contextmanager
def qualification(source, base, name, proofs=()):
    revision = command(["git", "rev-parse", "HEAD"], cwd=source)
    tree = command(["git", "rev-parse", "HEAD^{tree}"], cwd=source)
    bases = live_images()
    # An overlay may only identify this source revision when it inherits the
    # application code that was qualified. Do not deploy other pending features.
    for ref in set(bases.values()):
        installed = remote(shlex.join(["sudo", "-n", "docker", "image", "inspect", "-f",
                                       '{{index .Config.Labels "org.opencontainers.image.revision"}}', ref]))
        if not re.fullmatch("[0-9a-f]{40}", installed):
            raise ValueError("live WABP image has no source revision")
        if installed != base:
            pending = command(["git", "diff", "--name-only", installed, base], cwd=source).splitlines()
            test_files = {"ops/dependencies/baileys-regression.test.mjs", "ops/dependencies/whatsapp-web-regression.test.mjs"}
            if name == "runtime-dependencies":
                test_files.update({"ops/dependencies/runtime-verify.cjs", "scripts/update-dependencies.mjs",
                                   "scripts/check-plugin-bundle.mjs"})
            if any(not (p.startswith(("ops/transport-updates/", ".github/", "docs/")) or
                        p.endswith(".md") or p in test_files) for p in pending):
                raise ValueError("source and live release differ outside transport maintenance; requalify on a common base")
    with tempfile.TemporaryDirectory(prefix="wabp-transport-context-") as scratch:
        ctx = Path(scratch)
        small = name in NPM and isolated_npm_change(source, base, NPM[name])
        native = name == "whatsmeow" and isolated_native_change(source, base)
        docker = small_context(source, ctx, name, base, bases) if small else full_context(source, ctx, name, bases if native else None)
        docker += pristine_proof(source, ctx, name, set(proofs))
        (ctx / "Transport.Dockerfile").write_text(docker)
        (ctx / "source-tree").write_text(tree)
        shutil.copy(HERE / "host-check.sh", ctx / "host-check.sh")
        stage = remote('umask 077; mktemp -d "$HOME/wabp-transport-build.XXXXXXXX"')
        if not re.fullmatch(r"/home/strongsidecar/wabp-transport-build\.[A-Za-z0-9]{8}", stage):
            raise ValueError("unexpected remote staging path")
        print("Remote build directory", stage, flush=True)
        try:
            subprocess.run(["rsync", "-az", "--bwlimit=4096", str(ctx) + "/", HOST + ":" + stage + "/"], check=True)
            def build(mode, role):
                cmd = shlex.join(["bash", "./host-check.sh", mode, role, revision])
                args = ["ssh", "-o", "BatchMode=yes", HOST, "cd " + shlex.quote(stage) + " && " + cmd]
                deadline = time.monotonic() + 1800
                while True:
                    result = subprocess.run(args)
                    if result.returncode != 75 or time.monotonic() >= deadline:
                        result.check_returncode()
                        return
                    print("Build admission deferred. Rechecking host conditions in 60 seconds.", flush=True)
                    time.sleep(60)
            roles = ["application", "console"] if (source / RUNTIME_MANIFEST).is_file() or ((small or native) and bases["application"] != bases["console"]) else ["application"]
            for role in roles:
                build("check", role)
            def publish():
                refs = {}
                for role in roles:
                    build("publish", role)
                    metadata = json.loads(remote("sudo -n cat " + shlex.quote(stage + "/image-" + role + ".json")))
                    digest = metadata["containerimage.digest"]
                    if not re.fullmatch("sha256:[0-9a-f]{64}", digest):
                        raise ValueError("invalid image digest")
                    refs[role] = REGISTRY + "@" + digest
                refs.setdefault("console", refs["application"])
                return refs
            yield bases, publish
        finally:
            remote("sudo -n rm -rf -- " + shlex.quote(stage))
