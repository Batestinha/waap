import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const sourceRoot = fileURLToPath(new URL('../../', import.meta.url));
const tool = path.join(sourceRoot, 'ops/release/image_manifest.py');
const sourceCommit = 'a'.repeat(40);
const imageId = `sha256:${'b'.repeat(64)}`;
const otherImageId = `sha256:${'c'.repeat(64)}`;
const productionRef = `registry.example.test/topomare/wabp@sha256:${'d'.repeat(64)}`;
const externalRefs = {
  postgres: 'docker.io/library/postgres@sha256:cf78e76683b9ca8c5733cbbdce6c9262b45b6767934dd0a95e671f9a0fc20685',
  redis: 'docker.io/library/redis@sha256:e7723ff73d963f5cc6d9c4643ea3d989527a402a319239054e9472a7fb9219a2',
  tailscale: 'docker.io/tailscale/tailscale@sha256:25cde9ad76020b0e29229136d0c38b5962e9a0e1774ffac9b0df68e4a37d6cf0'
};

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'wabp-release-manifest-test-'));
  const repo = path.join(root, 'repo');
  const evidence = path.join(root, 'evidence');
  const bin = path.join(root, 'bin');
  await Promise.all([mkdir(repo), mkdir(evidence), mkdir(bin)]);
  const runtimeBoundaryDir = path.join(repo, 'src/plugins/official/piwigo-gallery');
  const catalogBoundaryDir = path.join(repo, 'src/plugins/official-catalog/piwigo-gallery');
  await Promise.all([
    mkdir(runtimeBoundaryDir, { recursive: true }),
    mkdir(catalogBoundaryDir, { recursive: true })
  ]);
  const galleryBoundaryBytes = await readFile(path.join(
    sourceRoot,
    'src/plugins/official/piwigo-gallery/upload-only-boundary.v1.json'
  ));
  await Promise.all([
    writeFile(path.join(runtimeBoundaryDir, 'upload-only-boundary.v1.json'), galleryBoundaryBytes),
    writeFile(path.join(catalogBoundaryDir, 'upload-only-boundary.v1.json'), galleryBoundaryBytes)
  ]);

  const git = path.join(bin, 'git');
  const docker = path.join(bin, 'docker');
  await writeFile(git, `#!/bin/sh
set -eu
case "$1" in
  rev-parse) printf '%s\\n' "$FAKE_GIT_HEAD" ;;
  status) printf '%s' "$FAKE_GIT_STATUS" ;;
  *) printf 'unexpected fake git command: %s\\n' "$*" >&2; exit 9 ;;
esac
`);
  await writeFile(docker, `#!/usr/bin/env python3
import json
import os
import sys

arguments = sys.argv[1:]
if arguments[:2] == ["image", "inspect"]:
    print(os.environ.get("FAKE_DOCKER_ID_OVERRIDE") or os.environ["FAKE_DOCKER_DEFAULT_ID"])
    raise SystemExit(0)
if arguments[:1] != ["compose"]:
    raise SystemExit("unexpected fake docker command: " + " ".join(arguments))
expected_prefix = [
    "compose",
    "--file",
    os.path.join(os.getcwd(), "docker-compose.yml"),
    "--file",
    os.path.join(os.getcwd(), "docker-compose.production.yml"),
    "--project-name",
    "whatsapp-bot-platform",
]
account_prefix = [
    "compose",
    "--file",
    os.path.join(os.getcwd(), "docker-compose.yml"),
    "--file",
    os.path.join(os.getcwd(), "docker-compose.production.yml"),
    "--file",
    os.path.join(os.getcwd(), "docker-compose.external-infra.yml"),
    "--env-file",
    os.path.join(os.getcwd(), ".env.bot-account-a"),
    "--project-name",
    "wa-bot-binding-a",
]
account_render = arguments[:len(account_prefix)] == account_prefix
if account_render:
    remaining = arguments[len(account_prefix):]
elif arguments[:len(expected_prefix)] == expected_prefix:
    remaining = arguments[len(expected_prefix):]
else:
    raise SystemExit("compose did not use the canonical file/project: " + " ".join(arguments))
if "config" in remaining:
    expected_config = ([
        "--profile", "tools",
        "--profile", "account-runtime",
        "config", "--format", "json",
    ] if account_render else [
        "--profile", "tools",
        "--profile", "account-runtime",
        "--profile", "worker",
        "config", "--format", "json",
    ])
    if remaining != expected_config:
        raise SystemExit("compose config did not enable the canonical profiles: " + " ".join(remaining))
    application = os.environ.get("FAKE_COMPOSE_APPLICATION_IMAGE", os.environ["WABP_APPLICATION_IMAGE"])
    console = os.environ["WABP_OPERATOR_CONSOLE_IMAGE"]
    release_environment = {
        "WABP_APPLICATION_IMAGE": os.environ["WABP_APPLICATION_IMAGE"],
        "WABP_OPERATOR_CONSOLE_IMAGE": os.environ["WABP_OPERATOR_CONSOLE_IMAGE"],
        "WABP_MANAGED_RUNTIME_LAUNCH_MODE": os.environ["WABP_MANAGED_RUNTIME_LAUNCH_MODE"],
        "WABP_RELEASE_MODE": os.environ["WABP_RELEASE_MODE"],
        "WABP_RELEASE_SOURCE_COMMIT": os.environ["WABP_RELEASE_SOURCE_COMMIT"],
        "WABP_RELEASE_IMAGE_MANIFEST_SHA256": os.environ["WABP_RELEASE_IMAGE_MANIFEST_SHA256"],
    }
    operator_environment = {
        **release_environment,
        "WABP_MANAGED_RUNTIME_LAUNCH_MODE": "observe-only",
        "START_ON_OPERATOR_CONSOLE_BOOT": "false",
        "TAILSCALE_OPERATOR_START_ON_BOOT": "false",
        "TAILSCALE_OPERATOR_RESTART_POLICY": "no",
    }
    bot_environment = dict(release_environment)
    bot_volumes = []
    if account_render:
        bot_environment.update({
            "WHATSAPP_SESSION_ID": os.environ["WHATSAPP_SESSION_ID"],
            "RUNTIME_BINDING_ID": os.environ["RUNTIME_BINDING_ID"],
            "WHATSAPP_ACCOUNT_ID": os.environ["WHATSAPP_ACCOUNT_ID"],
        })
        bot_environment.update({
            name: value for name, value in os.environ.items()
            if name.startswith("TOPOMARE_MFA_WHATSAPP_")
            and not name.endswith("_HOST_FILE")
        })
        for source_name, target in (
            ("TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_HOST_FILE", "/run/wabp-topomare-mfa/bearer-token"),
            ("TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_HOST_FILE", "/run/wabp-topomare-mfa/fingerprint-key"),
            ("TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE", "/run/wabp-topomare-mfa/runtime-release-receipt.json"),
        ):
            if os.environ.get(source_name):
                bot_volumes.append({
                    "type": "bind",
                    "source": os.environ[source_name],
                    "target": target,
                    "read_only": not bool(os.environ.get("FAKE_MFA_MOUNT_WRITABLE")),
                    "bind": {"create_host_path": False},
                })
    services = {
        "postgres": {"image": ${JSON.stringify(externalRefs.postgres)}, "pull_policy": "never"},
        "redis": {"image": os.environ.get("FAKE_COMPOSE_REDIS_IMAGE", ${JSON.stringify(externalRefs.redis)}), "pull_policy": "never"},
        "migrate": {"image": application, "environment": release_environment, "pull_policy": "never"},
        "bot": {
            "image": application,
            "environment": bot_environment,
            "group_add": [os.environ.get("TOPOMARE_MFA_WHATSAPP_CONFIG_GID", "1000")],
            "pull_policy": "never",
            "volumes": bot_volumes,
        },
        "operator-console": {
            "image": console,
            "environment": operator_environment,
            "pull_policy": "never",
            "user": "1000:1000",
            "cap_drop": ["ALL"],
            "security_opt": ["label=disable", "no-new-privileges:true"],
            "volumes": [{"type": "volume", "source": "app-logs", "target": "/app/logs"}],
        },
        "tailscale-operator-console": {"image": ${JSON.stringify(externalRefs.tailscale)}, "pull_policy": "never"},
        "worker": {"image": application, "environment": release_environment, "pull_policy": "never"},
    }
    if os.environ.get("FAKE_COMPOSE_BUILD_SERVICE"):
        services[os.environ["FAKE_COMPOSE_BUILD_SERVICE"]]["build"] = {"context": "."}
    if os.environ.get("FAKE_COMPOSE_HOST_DEPENDENCY"):
        services["bot"]["extra_hosts"] = ["host.docker.internal:host-gateway"]
        services["bot"]["environment"]["APP_BASE_URL"] = "http://host.docker.internal:3220"
    if os.environ.get("FAKE_COMPOSE_LOOPBACK_DEPENDENCY"):
        services["bot"]["environment"]["APP_BASE_URL"] = "http://127.0.0.1:3220"
    if os.environ.get("FAKE_COMPOSE_DOCKER_SOCKET"):
        services["operator-console"]["volumes"].append({
            "type": "bind",
            "source": "/var/run/docker.sock",
            "target": "/var/run/docker.sock",
        })
    if account_render and os.environ.get("FAKE_MFA_LEAK_SERVICE"):
        services[os.environ["FAKE_MFA_LEAK_SERVICE"]]["environment"][
            "TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE"
        ] = os.environ["TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE"]
    if account_render and os.environ.get("FAKE_MFA_EXTRA_ENV"):
        services["bot"]["environment"]["TOPOMARE_MFA_WHATSAPP_UNEXPECTED"] = "present"
    if account_render and os.environ.get("FAKE_MFA_DUPLICATE_MOUNT"):
        services["bot"]["volumes"].append(dict(services["bot"]["volumes"][0]))
    rendered = {"name": "whatsapp-bot-platform", "services": services}
    if os.environ.get("FAKE_RENDER_VARIANT"):
        rendered["services"]["operator-console"]["labels"] = {"variant": os.environ["FAKE_RENDER_VARIANT"]}
    print(json.dumps(rendered))
    raise SystemExit(0)
if "up" in remaining:
    print(json.dumps({
        "application": os.environ["WABP_APPLICATION_IMAGE"],
        "operatorConsole": os.environ["WABP_OPERATOR_CONSOLE_IMAGE"],
        "manifestSha256": os.environ["WABP_RELEASE_IMAGE_MANIFEST_SHA256"],
        "mode": os.environ["WABP_RELEASE_MODE"],
        "managedRuntimeLaunchMode": os.environ["WABP_MANAGED_RUNTIME_LAUNCH_MODE"],
        "sourceCommit": os.environ["WABP_RELEASE_SOURCE_COMMIT"],
        "arguments": remaining,
    }, sort_keys=True))
    raise SystemExit(0)
if account_render and remaining == ["--profile", "account-runtime", "ps", "bot"]:
    print(json.dumps({
        "account": os.environ["WHATSAPP_ACCOUNT_ID"],
        "arguments": remaining[2:],
        "binding": os.environ["RUNTIME_BINDING_ID"],
        "mode": os.environ["WABP_MANAGED_RUNTIME_LAUNCH_MODE"],
        "session": os.environ["WHATSAPP_SESSION_ID"],
    }, sort_keys=True))
    raise SystemExit(0)
raise SystemExit("unexpected fake compose command: " + " ".join(arguments))
`);
  await Promise.all([
    writeFile(path.join(repo, 'docker-compose.yml'), [
      'services: {}',
      '# ${TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_HOST_FILE:-}',
      '# ${TOPOMARE_MFA_WHATSAPP_CONFIG_GID:-}',
      '# ${TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_HOST_FILE:-}',
      '# ${TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE:-}',
      '# ${TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE:-}',
      '# ${TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE:-}',
      '# ${TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE:-}',
      '# ${TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT:-5}',
      '# ${TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT:-60}',
      '# ${TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS:-600}',
      '# ${TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS:-2500}',
      ''
    ].join('\n')),
    writeFile(path.join(repo, 'docker-compose.production.yml'), 'services: {}\n'),
    writeFile(path.join(repo, 'docker-compose.external-infra.yml'), 'services: {}\n')
  ]);
  await Promise.all([git, docker].map((file) => chmod(file, 0o755)));

  const environment = { ...process.env };
  for (const name of [
    'COMPOSE_FILE',
    'COMPOSE_PROFILES',
    'COMPOSE_PROJECT_NAME',
    'DOCKER_API_VERSION',
    'DOCKER_CERT_PATH',
    'DOCKER_CLI_PLUGIN_EXTRA_DIRS',
    'DOCKER_CONFIG',
    'DOCKER_CONTEXT',
    'DOCKER_DEFAULT_PLATFORM',
    'DOCKER_HOST',
    'DOCKER_TLS_VERIFY',
    'WABP_APPLICATION_IMAGE',
    'WABP_OPERATOR_CONSOLE_IMAGE',
    'WABP_RELEASE_IMAGE_MANIFEST_SHA256',
    'WABP_MANAGED_RUNTIME_LAUNCH_MODE',
    'WABP_RELEASE_MODE',
    'WABP_RELEASE_SOURCE_COMMIT'
  ]) {
    delete environment[name];
  }
  Object.assign(environment, {
    PATH: `${bin}:${environment.PATH}`,
    FAKE_GIT_HEAD: sourceCommit,
    FAKE_GIT_STATUS: '',
    FAKE_DOCKER_DEFAULT_ID: imageId
  });
  return {
    root,
    repo,
    manifest: path.join(evidence, 'release-images.json'),
    environment
  };
}

function invoke(testFixture, args, environment = {}) {
  return spawnSync('python3', [tool, ...args], {
    cwd: testFixture.repo,
    encoding: 'utf8',
    env: { ...testFixture.environment, ...environment }
  });
}

function recordArgs(testFixture, mode, applicationRef, consoleRef = applicationRef) {
  return [
    'record',
    '--mode', mode,
    '--repo-root', testFixture.repo,
    '--output', testFixture.manifest,
    '--application-ref', applicationRef,
    '--operator-console-ref', consoleRef
  ];
}

function runArgs(testFixture, extraCommand = []) {
  return [
    'run',
    '--manifest', testFixture.manifest,
    '--mode', 'local-rehearsal',
    '--repo-root', testFixture.repo,
    '--',
    'docker',
    'compose',
    ...extraCommand,
    'up', '-d', '--no-build', '--pull', 'never'
  ];
}

function canonicalSha256(value) {
  const sort = (entry) => {
    if (Array.isArray(entry)) return entry.map(sort);
    if (entry && typeof entry === 'object') {
      return Object.fromEntries(Object.entries(entry)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, sort(nested)]));
    }
    return entry;
  };
  return createHash('sha256').update(JSON.stringify(sort(value))).digest('hex');
}

test('records exact application, console, external, source, and rendered-model evidence', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));

  const recorded = invoke(f, recordArgs(f, 'local-rehearsal', imageId));
  assert.equal(recorded.status, 0, recorded.stderr);

  const recordEnvBypass = await fixture();
  t.after(() => rm(recordEnvBypass.root, { recursive: true, force: true }));
  const rejectedRecordEnv = invoke(
    recordEnvBypass,
    recordArgs(recordEnvBypass, 'local-rehearsal', imageId),
    { WABP_APPLICATION_IMAGE: 'mutable:override' }
  );
  assert.notEqual(rejectedRecordEnv.status, 0);
  assert.match(rejectedRecordEnv.stderr, /WABP_APPLICATION_IMAGE/u);
  const manifest = JSON.parse(await readFile(f.manifest, 'utf8'));
  assert.equal(manifest.schemaVersion, 2);
  assert.equal(manifest.mode, 'local-rehearsal');
  assert.equal(manifest.sourceCommit, sourceCommit);
  assert.deepEqual(Object.keys(manifest.images).sort(), ['application', 'operatorConsole']);
  assert.deepEqual(manifest.images.application.services, ['migrate', 'bot', 'worker']);
  assert.deepEqual(manifest.images.operatorConsole.services, ['operator-console']);
  assert.equal(manifest.images.application.configuredRef, imageId);
  assert.equal(manifest.images.operatorConsole.imageId, imageId);
  assert.deepEqual(Object.keys(manifest.externalImages).sort(), [
    'postgres', 'redis', 'tailscaleOperatorConsole'
  ]);
  assert.equal(manifest.externalImages.postgres.configuredRef, externalRefs.postgres);
  assert.equal(manifest.externalImages.redis.configuredRef, externalRefs.redis);
  assert.equal(manifest.externalImages.tailscaleOperatorConsole.configuredRef, externalRefs.tailscale);
  assert.deepEqual(manifest.compose.files, ['docker-compose.yml', 'docker-compose.production.yml']);
  assert.match(manifest.compose.fileSha256s['docker-compose.yml'], /^sha256:[0-9a-f]{64}$/u);
  assert.match(manifest.compose.fileSha256s['docker-compose.production.yml'], /^sha256:[0-9a-f]{64}$/u);
  assert.match(manifest.compose.modelSha256, /^sha256:[0-9a-f]{64}$/u);
  assert.match(manifest.integrity.payloadSha256, /^sha256:[0-9a-f]{64}$/u);
  assert.equal((await stat(f.manifest)).mode & 0o777, 0o600);

  const detachedDigest = JSON.parse(recorded.stdout).manifestSha256;
  const verified = invoke(f, [
    'verify', '--manifest', f.manifest, '--manifest-sha256', detachedDigest,
    '--mode', 'local-rehearsal', '--repo-root', f.repo
  ]);
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(JSON.parse(verified.stdout).sourceCommit, sourceCommit);

  const launched = invoke(f, runArgs(f));
  assert.equal(launched.status, 0, launched.stderr);
  const launch = JSON.parse(launched.stdout);
  assert.equal(launch.application, imageId);
  assert.equal(launch.operatorConsole, imageId);
  assert.equal(launch.mode, 'local-rehearsal');
  assert.equal(launch.managedRuntimeLaunchMode, 'release');
  assert.equal(launch.sourceCommit, sourceCommit);
  assert.match(launch.manifestSha256, /^sha256:[0-9a-f]{64}$/u);
  assert.deepEqual(launch.arguments, ['up', '-d', '--no-build', '--pull', 'never']);

  const profiled = invoke(f, runArgs(f, ['--profile', 'account-runtime']).concat('bot'));
  assert.equal(profiled.status, 0, profiled.stderr);
  assert.deepEqual(JSON.parse(profiled.stdout).arguments, [
    '--profile', 'account-runtime', 'up', '-d', '--no-build', '--pull', 'never', 'bot'
  ]);
});

test('runs named production account lifecycle only through a reviewed env file', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const recorded = invoke(f, recordArgs(f, 'local-rehearsal', imageId));
  assert.equal(recorded.status, 0, recorded.stderr);
  const detachedDigest = JSON.parse(recorded.stdout).manifestSha256;
  const envPath = path.join(f.repo, '.env.bot-account-a');
  const validEnv = [
    'COMPOSE_INFRA_MODE=external',
    'WHATSAPP_SESSION_ID=session-a',
    'RUNTIME_BINDING_ID=binding-a',
    'WHATSAPP_ACCOUNT_ID=account-a',
    'APP_PORT=3210',
    'ACCOUNT_RUNTIME_HOST_PORT=3210',
    'WABP_BOT_NETWORK_ALIAS=wabp-binding-a-bot',
    'APP_BASE_URL=http://wabp-binding-a-bot:3210',
    'DATABASE_URL=postgresql://wa_bot:secret@wabp-shared-postgres:5432/wa_bot',
    'REDIS_URL=redis://wabp-shared-redis:6379'
  ].join('\n') + '\n';
  await writeFile(envPath, validEnv, { mode: 0o600 });

  const status = invoke(f, [
    'account-run',
    '--manifest', f.manifest,
    '--manifest-sha256', detachedDigest,
    '--mode', 'local-rehearsal',
    '--repo-root', f.repo,
    '--env-file', '.env.bot-account-a',
    '--action', 'status'
  ]);
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout), {
    account: 'account-a',
    arguments: ['ps', 'bot'],
    binding: 'binding-a',
    mode: 'release',
    session: 'session-a'
  });

  await writeFile(envPath, validEnv.replace(
    'DATABASE_URL=postgresql://wa_bot:secret@wabp-shared-postgres:5432/wa_bot',
    'DATABASE_URL=postgresql://wa_bot:secret@host.docker.internal:5432/wa_bot'
  ));
  const hostDependency = invoke(f, [
    'account-run', '--manifest', f.manifest, '--manifest-sha256', detachedDigest,
    '--mode', 'local-rehearsal', '--repo-root', f.repo,
    '--env-file', '.env.bot-account-a', '--action', 'status'
  ]);
  assert.notEqual(hostDependency.status, 0);
  assert.match(hostDependency.stderr, /forbidden host dependency/iu);

  await writeFile(envPath, `${validEnv}WABP_APPLICATION_IMAGE=mutable:override\n`);
  const releaseOverride = invoke(f, [
    'account-run', '--manifest', f.manifest, '--manifest-sha256', detachedDigest,
    '--mode', 'local-rehearsal', '--repo-root', f.repo,
    '--env-file', '.env.bot-account-a', '--action', 'status'
  ]);
  assert.notEqual(releaseOverride.status, 0);
  assert.match(releaseOverride.stderr, /release image reference variable WABP_APPLICATION_IMAGE/iu);
});

test('emits only an exact account-scoped Topomare MFA release receipt and Compose mount contract', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const recorded = invoke(f, recordArgs(f, 'local-rehearsal', imageId));
  assert.equal(recorded.status, 0, recorded.stderr);
  const detachedDigest = JSON.parse(recorded.stdout).manifestSha256;
  const envPath = path.join(f.repo, '.env.bot-account-a');
  const configGid = process.getgid?.() ?? 1_000;
  const bearerPath = path.join(f.root, 'receiver-bearer');
  const fingerprintPath = path.join(f.root, 'receiver-fingerprint');
  const fingerprintKey = 'stable_fingerprint_key_abcdefghijklmnopqrstuvwxyz';
  await writeFile(bearerPath, 'dedicated_receiver_bearer_abcdefghijklmnopqrstuvwxyz', { mode: 0o440 });
  await writeFile(fingerprintPath, fingerprintKey, { mode: 0o440 });
  await Promise.all([chmod(bearerPath, 0o440), chmod(fingerprintPath, 0o440)]);

  const writeMfaEnv = async (receiptPath, receiverGid = configGid) => {
    await writeFile(envPath, [
      'COMPOSE_INFRA_MODE=external',
      'WHATSAPP_SESSION_ID=session-a',
      'RUNTIME_BINDING_ID=binding-a',
      'WHATSAPP_ACCOUNT_ID=account-a',
      'APP_PORT=3220',
      'ACCOUNT_RUNTIME_HOST_PORT=3220',
      'WABP_BOT_NETWORK_ALIAS=wabp-binding-a-bot',
      'APP_BASE_URL=http://wabp-binding-a-bot:3220',
      'DATABASE_URL=postgresql://wa_bot:secret@wabp-shared-postgres:5432/wa_bot',
      'REDIS_URL=redis://wabp-shared-redis:6379',
      'PIWIGO_WABP_CONFIG_DIR=/var/lib/piwigo/local/config',
      `TOPOMARE_MFA_WHATSAPP_CONFIG_GID=${receiverGid}`,
      `TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_HOST_FILE=${bearerPath}`,
      `TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_HOST_FILE=${fingerprintPath}`,
      `TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE=${receiptPath}`,
      'TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE=/run/wabp-topomare-mfa/bearer-token',
      'TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE=/run/wabp-topomare-mfa/fingerprint-key',
      'TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE=/run/wabp-topomare-mfa/runtime-release-receipt.json',
      'TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT=5',
      'TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT=60',
      'TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS=600',
      'TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS=2500',
      ''
    ].join('\n'), { mode: 0o600 });
    await chmod(envPath, 0o600);
  };
  const receiptArgs = (receiptPath, deliveryUrl) => [
    'mfa-receipt',
    '--manifest', f.manifest,
    '--manifest-sha256', detachedDigest,
    '--mode', 'local-rehearsal',
    '--repo-root', f.repo,
    '--env-file', '.env.bot-account-a',
    '--delivery-url', deliveryUrl,
    '--release-id', 'wabp-mfa-2026-08-21',
    '--version', '7.4.2',
    '--generated-at', '2026-08-21T12:00:00.000Z',
    '--output', receiptPath
  ];

  const receiptPath = path.join(f.root, 'runtime-release-receipt.json');
  await writeMfaEnv(receiptPath);
  const emitted = invoke(f, receiptArgs(
    receiptPath,
    'https://mfa-delivery.internal.topomare.de:8443/v1/whatsapp/topomare-login-otp'
  ));
  assert.equal(emitted.status, 0, emitted.stderr);
  const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
  const { receiptSha256, ...receiptBody } = receipt;
  assert.equal(receiptSha256, canonicalSha256(receiptBody));
  assert.equal((await stat(receiptPath)).mode & 0o777, 0o440);
  assert.equal((await stat(receiptPath)).gid, configGid);
  assert.equal(receipt.component, 'wabp-mfa-sender');
  assert.equal(receipt.version, '7.4.2');
  assert.equal(receipt.readinessPath, '/.well-known/topomare-mfa-runtime-readiness');
  assert.equal(
    receipt.componentEvidence.deliveryUrl,
    'https://mfa-delivery.internal.topomare.de:8443/v1/whatsapp/topomare-login-otp'
  );
  assert.equal(receipt.componentEvidence.imageManifestSha256, receipt.artifactSha256);
  const galleryBoundary = JSON.parse(await readFile(path.join(
    sourceRoot,
    'src/plugins/official/piwigo-gallery/upload-only-boundary.v1.json'
  ), 'utf8'));
  assert.equal(
    receipt.componentEvidence.piwigoGalleryBoundaryContractId,
    'topomare.wabp-piwigo-gallery-upload-only.v1'
  );
  assert.equal(
    receipt.componentEvidence.piwigoGalleryBoundarySha256,
    canonicalSha256(galleryBoundary)
  );
  const fingerprintKeyNamespace = 'wabp-topomare-mfa-hmac-v1';
  const fingerprintKeyId = createHash('sha256')
    .update(fingerprintKeyNamespace)
    .update('\0')
    .update(fingerprintKey)
    .digest('hex');
  assert.equal(receipt.configurationSha256, canonicalSha256({
    accountRuntimeHostPort: 3220,
    authorization: 'bearer-private-file',
    bearerTokenFile: '/run/wabp-topomare-mfa/bearer-token',
    configGroupId: configGid,
    fingerprintKeyFile: '/run/wabp-topomare-mfa/fingerprint-key',
    fingerprintKeyId,
    fingerprintKeyNamespace,
    idempotencyKeyFormat: 'base64url-43',
    path: '/v1/whatsapp/topomare-login-otp',
    purpose: 'TOPOMARE_LOGIN_OTP',
    rateLimits: { account: 60, recipient: 5, windowSeconds: 600 },
    requestSchemaVersion: 1,
    runtimeReceiptFile: '/run/wabp-topomare-mfa/runtime-release-receipt.json',
    runtimeBindingId: 'binding-a',
    secretOwnerUid: process.getuid?.() ?? 1_000,
    sendTimeoutMs: 2500,
    successStatus: 204,
    whatsAppAccountId: 'account-a',
    whatsAppSessionId: 'session-a'
  }));

  const wrongUrlReceipt = path.join(f.root, 'wrong-url-receipt.json');
  await writeMfaEnv(wrongUrlReceipt);
  const wrongUrl = invoke(f, receiptArgs(
    wrongUrlReceipt,
    'https://mfa-delivery.internal.topomare.de/v1/whatsapp/topomare-login-otp'
  ));
  assert.notEqual(wrongUrl.status, 0);
  assert.match(wrongUrl.stderr, /must be exactly/iu);

  const leakedReceipt = path.join(f.root, 'leaked-receipt.json');
  await writeMfaEnv(leakedReceipt);
  const leaked = invoke(f, receiptArgs(
    leakedReceipt,
    'https://mfa-delivery.internal.topomare.de:8443/v1/whatsapp/topomare-login-otp'
  ), { FAKE_MFA_LEAK_SERVICE: 'migrate' });
  assert.notEqual(leaked.status, 0);
  assert.match(leaked.stderr, /migrate must not receive Topomare MFA/iu);

  const extraEnvironmentReceipt = path.join(f.root, 'extra-environment-receipt.json');
  await writeMfaEnv(extraEnvironmentReceipt);
  const extraEnvironment = invoke(f, receiptArgs(
    extraEnvironmentReceipt,
    'https://mfa-delivery.internal.topomare.de:8443/v1/whatsapp/topomare-login-otp'
  ), { FAKE_MFA_EXTRA_ENV: '1' });
  assert.notEqual(extraEnvironment.status, 0);
  assert.match(extraEnvironment.stderr, /environment is not exact/iu);

  const duplicateMountReceipt = path.join(f.root, 'duplicate-mount-receipt.json');
  await writeMfaEnv(duplicateMountReceipt);
  const duplicateMount = invoke(f, receiptArgs(
    duplicateMountReceipt,
    'https://mfa-delivery.internal.topomare.de:8443/v1/whatsapp/topomare-login-otp'
  ), { FAKE_MFA_DUPLICATE_MOUNT: '1' });
  assert.notEqual(duplicateMount.status, 0);
  assert.match(duplicateMount.stderr, /exact three MFA mounts/iu);

  const writableReceipt = path.join(f.root, 'writable-receipt.json');
  await writeMfaEnv(writableReceipt);
  const writable = invoke(f, receiptArgs(
    writableReceipt,
    'https://mfa-delivery.internal.topomare.de:8443/v1/whatsapp/topomare-login-otp'
  ), { FAKE_MFA_MOUNT_WRITABLE: '1' });
  assert.notEqual(writable.status, 0);
  assert.match(writable.stderr, /not exact and read-only/iu);

  const mismatchedOutput = path.join(f.root, 'mismatched-output.json');
  const outputMismatch = invoke(f, receiptArgs(
    mismatchedOutput,
    'https://mfa-delivery.internal.topomare.de:8443/v1/whatsapp/topomare-login-otp'
  ));
  assert.notEqual(outputMismatch.status, 0);
  assert.match(outputMismatch.stderr, /must equal the exact new --output/iu);

  const unreadableReceipt = path.join(f.root, 'unreadable-receipt.json');
  await writeMfaEnv(unreadableReceipt, configGid + 1);
  const unreadable = invoke(f, receiptArgs(
    unreadableReceipt,
    'https://mfa-delivery.internal.topomare.de:8443/v1/whatsapp/topomare-login-otp'
  ));
  assert.notEqual(unreadable.status, 0);
  assert.match(unreadable.stderr, /private regular non-symlink host file/iu);
});

test('rejects mutable refs, source drift, image drift, model drift, and manifest tampering', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));

  for (const [mode, reference] of [
    ['local-rehearsal', 'whatsapp-bot-platform:local'],
    ['production', imageId],
    ['production', 'registry.example.test/topomare/wabp:latest']
  ]) {
    const rejected = invoke(f, recordArgs(f, mode, reference));
    assert.notEqual(rejected.status, 0, `${mode} accepted ${reference}`);
    assert.match(rejected.stderr, /registry|sha256|digest/iu);
  }

  const recorded = invoke(f, recordArgs(f, 'local-rehearsal', imageId));
  assert.equal(recorded.status, 0, recorded.stderr);

  const dirty = invoke(f, [
    'verify', '--manifest', f.manifest, '--repo-root', f.repo
  ], { FAKE_GIT_STATUS: ' M tracked-source.ts' });
  assert.notEqual(dirty.status, 0);
  assert.match(dirty.stderr, /source checkout is dirty/iu);

  const movedHead = invoke(f, [
    'verify', '--manifest', f.manifest, '--repo-root', f.repo
  ], { FAKE_GIT_HEAD: 'e'.repeat(40) });
  assert.notEqual(movedHead.status, 0);
  assert.match(movedHead.stderr, /manifest records/iu);

  const changedImage = invoke(f, [
    'verify', '--manifest', f.manifest, '--repo-root', f.repo
  ], { FAKE_DOCKER_ID_OVERRIDE: otherImageId });
  assert.notEqual(changedImage.status, 0);
  assert.match(changedImage.stderr, /Local image mismatch/iu);

  const changedModel = invoke(f, [
    'verify', '--manifest', f.manifest, '--repo-root', f.repo
  ], { FAKE_RENDER_VARIANT: 'changed' });
  assert.notEqual(changedModel.status, 0);
  assert.match(changedModel.stderr, /rendered Compose model/iu);

  const buildPath = invoke(f, [
    'verify', '--manifest', f.manifest, '--repo-root', f.repo
  ], { FAKE_COMPOSE_BUILD_SERVICE: 'bot' });
  assert.notEqual(buildPath.status, 0);
  assert.match(buildPath.stderr, /retains a build path/iu);

  const hostDependency = invoke(f, [
    'verify', '--manifest', f.manifest, '--repo-root', f.repo
  ], { FAKE_COMPOSE_HOST_DEPENDENCY: '1' });
  assert.notEqual(hostDependency.status, 0);
  assert.match(hostDependency.stderr, /extra_hosts|host dependency/iu);

  const loopbackDependency = invoke(f, [
    'verify', '--manifest', f.manifest, '--repo-root', f.repo
  ], { FAKE_COMPOSE_LOOPBACK_DEPENDENCY: '1' });
  assert.notEqual(loopbackDependency.status, 0);
  assert.match(loopbackDependency.stderr, /forbidden host dependency/iu);

  const dockerSocket = invoke(f, [
    'verify', '--manifest', f.manifest, '--repo-root', f.repo
  ], { FAKE_COMPOSE_DOCKER_SOCKET: '1' });
  assert.notEqual(dockerSocket.status, 0);
  assert.match(dockerSocket.stderr, /Docker runtime socket/iu);

  const changedExternal = invoke(f, runArgs(f), {
    FAKE_COMPOSE_REDIS_IMAGE: `docker.io/library/redis@${otherImageId}`
  });
  assert.notEqual(changedExternal.status, 0);
  assert.match(changedExternal.stderr, /external image for redis/iu);

  const manifest = JSON.parse(await readFile(f.manifest, 'utf8'));
  manifest.images.application.imageId = otherImageId;
  await writeFile(f.manifest, `${JSON.stringify(manifest, null, 2)}\n`);
  const tampered = invoke(f, [
    'verify', '--manifest', f.manifest, '--repo-root', f.repo
  ]);
  assert.notEqual(tampered.status, 0);
  assert.match(tampered.stderr, /integrity mismatch/iu);
});

test('rejects command, profile, Compose, Docker-platform, and image-env bypasses', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const recorded = invoke(f, recordArgs(f, 'local-rehearsal', imageId));
  assert.equal(recorded.status, 0, recorded.stderr);

  const unsafeCommands = [
    ['sh', '-c', 'docker compose up -d --no-build --pull never'],
    ['docker', 'compose', '-f', '/tmp/other.yml', 'up', '-d', '--no-build', '--pull', 'never'],
    ['docker', 'compose', 'up', '-d', '--build'],
    ['docker', 'compose', 'up', '-d', '--no-build', '--pull', 'always'],
    ['docker', 'compose', 'up', '-d', '--no-build', '--pull', 'never', 'unknown-service'],
    ['docker', 'compose', 'up', '-d', '--no-build', '--pull', 'never', 'bot'],
    ['docker', 'compose', '--profile', 'worker', '--profile', 'tools', 'up', '-d', '--no-build', '--pull', 'never']
  ];
  for (const command of unsafeCommands) {
    const rejected = invoke(f, [
      'run', '--manifest', f.manifest, '--mode', 'local-rehearsal',
      '--repo-root', f.repo, '--', ...command
    ]);
    assert.notEqual(rejected.status, 0, command.join(' '));
  }

  for (const [name, value] of [
    ['COMPOSE_FILE', '/tmp/other.yml'],
    ['COMPOSE_PROFILES', 'worker'],
    ['WABP_APPLICATION_IMAGE', 'mutable:override'],
    ['WABP_OPERATOR_CONSOLE_IMAGE', 'mutable:override'],
    ['WABP_MANAGED_RUNTIME_LAUNCH_MODE', 'development'],
    ['WABP_RELEASE_MODE', 'local-rehearsal'],
    ['WABP_RELEASE_SOURCE_COMMIT', 'f'.repeat(40)],
    ['DOCKER_CONFIG', '/tmp/unreviewed-docker-config'],
    ['DOCKER_HOST', 'tcp://remote.example.test:2376'],
    ['DOCKER_CONTEXT', 'remote-production'],
    ['DOCKER_DEFAULT_PLATFORM', 'linux/arm64']
  ]) {
    const rejected = invoke(f, runArgs(f), { [name]: value });
    assert.notEqual(rejected.status, 0, `${name} bypass was accepted`);
    assert.match(rejected.stderr, new RegExp(name, 'u'));
  }
  const emptyDockerHost = invoke(f, runArgs(f), { DOCKER_HOST: '' });
  assert.notEqual(emptyDockerHost.status, 0, 'empty DOCKER_HOST bypass was accepted');
  assert.match(emptyDockerHost.stderr, /DOCKER_HOST/u);

  await writeFile(path.join(f.repo, '.env'), 'COMPOSE_FILE=/tmp/other.yml\n');
  const dotenvCompose = invoke(f, runArgs(f));
  assert.notEqual(dotenvCompose.status, 0);
  assert.match(dotenvCompose.stderr, /COMPOSE_FILE/u);
  await writeFile(path.join(f.repo, '.env'), 'WABP_APPLICATION_IMAGE=mutable:override\n');
  const dotenvImage = invoke(f, runArgs(f));
  assert.notEqual(dotenvImage.status, 0);
  assert.match(dotenvImage.stderr, /WABP_APPLICATION_IMAGE/u);
  await writeFile(path.join(f.repo, '.env'), 'WABP_MANAGED_RUNTIME_LAUNCH_MODE=development\n');
  const dotenvRuntimeMode = invoke(f, runArgs(f));
  assert.notEqual(dotenvRuntimeMode.status, 0);
  assert.match(dotenvRuntimeMode.stderr, /WABP_MANAGED_RUNTIME_LAUNCH_MODE/u);
  await writeFile(path.join(f.repo, '.env'), 'DOCKER_HOST=tcp://remote.example.test:2376\n');
  const dotenvDockerHost = invoke(f, runArgs(f));
  assert.notEqual(dotenvDockerHost.status, 0);
  assert.match(dotenvDockerHost.stderr, /DOCKER_HOST/u);
});

test('production requires fully qualified digest refs and detached manifest evidence', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));

  const recorded = invoke(f, recordArgs(f, 'production', productionRef));
  assert.equal(recorded.status, 0, recorded.stderr);
  const detachedDigest = JSON.parse(recorded.stdout).manifestSha256;

  const missingDetached = invoke(f, [
    'verify', '--manifest', f.manifest, '--mode', 'production', '--repo-root', f.repo
  ]);
  assert.notEqual(missingDetached.status, 0);
  assert.match(missingDetached.stderr, /requires the detached/iu);

  const verified = invoke(f, [
    'verify', '--manifest', f.manifest, '--manifest-sha256', detachedDigest,
    '--mode', 'production', '--repo-root', f.repo
  ]);
  assert.equal(verified.status, 0, verified.stderr);

  const wrongDigest = invoke(f, [
    'verify', '--manifest', f.manifest, '--manifest-sha256', otherImageId,
    '--mode', 'production', '--repo-root', f.repo
  ]);
  assert.notEqual(wrongDigest.status, 0);
  assert.match(wrongDigest.stderr, /Detached manifest digest mismatch/iu);

  const wrongMode = invoke(f, [
    'verify', '--manifest', f.manifest, '--manifest-sha256', detachedDigest,
    '--mode', 'local-rehearsal', '--repo-root', f.repo
  ]);
  assert.notEqual(wrongMode.status, 0);
  assert.match(wrongMode.stderr, /but 'local-rehearsal' was required/u);
});

test('canonical Compose and documentation expose only the reviewed release boundary', async () => {
  const [compose, productionCompose, example, dockerDocs, readme, centralAuthDocs] = await Promise.all([
    readFile(path.join(sourceRoot, 'docker-compose.yml'), 'utf8'),
    readFile(path.join(sourceRoot, 'docker-compose.production.yml'), 'utf8'),
    readFile(path.join(sourceRoot, '.env.docker.example'), 'utf8'),
    readFile(path.join(sourceRoot, 'docs/docker.md'), 'utf8'),
    readFile(path.join(sourceRoot, 'README.md'), 'utf8'),
    readFile(path.join(sourceRoot, 'docs/operator-console-central-auth.md'), 'utf8')
  ]);

  assert.match(compose, /image: \$\{WABP_APPLICATION_IMAGE:-whatsapp-bot-platform:local\}/u);
  assert.match(compose, /image: \$\{WABP_OPERATOR_CONSOLE_IMAGE:-whatsapp-bot-platform:local\}/u);
  assert.equal(
    compose.match(/WABP_MANAGED_RUNTIME_LAUNCH_MODE: \$\{WABP_MANAGED_RUNTIME_LAUNCH_MODE:-development\}/gu)?.length,
    2
  );
  assert.equal(
    compose.match(/WABP_RELEASE_SOURCE_COMMIT: \$\{WABP_RELEASE_SOURCE_COMMIT:-\}/gu)?.length,
    2
  );
  assert.equal(
    compose.match(/WABP_RELEASE_IMAGE_MANIFEST_SHA256: \$\{WABP_RELEASE_IMAGE_MANIFEST_SHA256:-\}/gu)?.length,
    2
  );
  for (const reference of Object.values(externalRefs)) {
    assert.ok(compose.includes(`image: ${reference}`), `missing pinned ${reference}`);
  }
  assert.doesNotMatch(compose, /^\s*image:\s+(?:postgres:16-alpine|redis:7-alpine)\s*$/mu);
  assert.match(productionCompose, /build: !reset null/u);
  assert.match(productionCompose, /extra_hosts: !reset \[\]/u);
  assert.equal(productionCompose.match(/pull_policy: never/gu)?.length, 4);
  assert.doesNotMatch(productionCompose, /host\.docker\.internal|host-gateway/u);
  assert.doesNotMatch(productionCompose, /docker\.sock/u);
  assert.match(productionCompose, /^\s{4}user: "1000:1000"$/mu);
  assert.match(productionCompose, /^\s{6}WABP_MANAGED_RUNTIME_LAUNCH_MODE: observe-only$/mu);
  assert.match(productionCompose, /^\s{4}volumes: !override$/mu);
  assert.match(dockerDocs, /account-run/u);
  assert.match(dockerDocs, /observe-only/u);
  assert.match(dockerDocs, /mandatory production overlay replaces that volume list/u);
  assert.match(example, /ACCOUNT_RUNTIME_HOST_PORT=3220/u);
  assert.match(example, /WABP_RELEASE_IMAGE_MANIFEST/u);
  assert.match(
    example,
    /^TOPOMARE_OPERATOR_CONSOLE_SESSION_URL=http:\/\/topomare-central-api:3200\/v1\/integrations\/operator-console\/session$/mu
  );
  assert.equal(
    compose.match(/^\s{2}topomare-browser-control:$/gmu)?.length,
    1,
    'only the top-level external network declaration may use two-space indentation'
  );
  assert.equal(
    compose.match(/^\s{6}topomare-browser-control:$/gmu)?.length,
    1,
    'only operator-console may attach to the Central browser-control network'
  );
  assert.match(
    compose,
    /\n\s{2}topomare-browser-control:\n\s{4}name: topomare-browser-control\n\s{4}external: true\s*$/u
  );
  assert.match(dockerDocs, /up -d --no-build --pull never/u);
  assert.match(dockerDocs, /external, internal-only `topomare-browser-control` Docker network/u);
  assert.match(readme, /Exact release image boundary/u);
  assert.match(readme, /http:\/\/topomare-central-api:3200/u);
  assert.match(centralAuthDocs, /public gateway must not bypass that broker/u);
});
