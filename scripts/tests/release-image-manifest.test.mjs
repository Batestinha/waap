import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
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
  redis: 'docker.io/library/redis@sha256:e7723ff73d963f5cc6d9c4643ea3d989527a402a319239054e9472a7fb9219a2'
};
const retiredTailscaleRef = 'docker.io/tailscale/tailscale@sha256:25cde9ad76020b0e29229136d0c38b5962e9a0e1774ffac9b0df68e4a37d6cf0';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'wabp-release-manifest-test-'));
  const repo = path.join(root, 'repo');
  const evidence = path.join(root, 'evidence');
  const bin = path.join(root, 'bin');
  const receiverConfigGid = String(process.getgid?.() ?? 1_000);
  const piwigoConfigGid = receiverConfigGid === '1001'
    ? '1002'
    : '1001';
  await Promise.all([mkdir(repo), mkdir(evidence), mkdir(bin)]);
  // This fixture models the editable checkout path. Immutable staged trees are
  // accepted only below /opt/topomare/wabp/releases/<commit> on Linux.
  await mkdir(path.join(repo, '.git'));
  const runtimeBoundaryDir = path.join(repo, 'src/platform/integrations/piwigoGalleryCallback/contracts');
  await mkdir(runtimeBoundaryDir, { recursive: true });
  const galleryBoundaryBytes = await readFile(path.join(
    sourceRoot,
    'src/platform/integrations/piwigoGalleryCallback/contracts/upload-only-boundary.v1.json'
  ));
  await writeFile(path.join(runtimeBoundaryDir, 'upload-only-boundary.v1.json'), galleryBoundaryBytes, { mode: 0o644 });

  const windows = process.platform === 'win32';
  const git = path.join(bin, windows ? 'git.cmd' : 'git');
  const docker = path.join(bin, windows ? 'docker.cmd' : 'docker');
  const dockerProgram = windows ? path.join(bin, 'docker-fake.py') : docker;
  await writeFile(git, windows ? `@echo off
if "%1"=="rev-parse" (echo %FAKE_GIT_HEAD%& exit /b 0)
if "%1"=="status" (<nul set /p "=%FAKE_GIT_STATUS%"& exit /b 0)
echo unexpected fake git command: %* 1>&2
exit /b 9
` : `#!/bin/sh
set -eu
case "$1" in
  rev-parse) printf '%s\\n' "$FAKE_GIT_HEAD" ;;
  status) printf '%s' "$FAKE_GIT_STATUS" ;;
  *) printf 'unexpected fake git command: %s\\n' "$*" >&2; exit 9 ;;
esac
`);
  await writeFile(dockerProgram, `#!/usr/bin/env python3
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
]
if os.environ.get("WORKSPACE_CONNECTOR_BASE_URL"):
    account_prefix.extend([
        "--file",
        os.path.join(os.getcwd(), "docker-compose.workspace-connector.yml"),
    ])
if os.environ.get("TOPOMARE_MFA_WHATSAPP_CONFIG_GID"):
    account_prefix.extend(["--file", os.path.join(os.getcwd(), "docker-compose.topomare-mfa.yml")])
account_prefix.extend([
    "--env-file",
    os.path.join(os.getcwd(), ".env.bot-account-a"),
    "--project-name",
    "wa-bot-binding-a",
])
# A selected console release adds its own file after the release's (docker-compose.console-release.yml).
console_release_prefix = expected_prefix[:5] + [
    "--file",
    os.path.join(os.getcwd(), "docker-compose.console-release.yml"),
] + expected_prefix[5:]
account_render = arguments[:len(account_prefix)] == account_prefix
with_console_release = arguments[:len(console_release_prefix)] == console_release_prefix
if account_render:
    remaining = arguments[len(account_prefix):]
elif with_console_release:
    remaining = arguments[len(console_release_prefix):]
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
        "--profile", "backup",
        "--profile", "whatsapp-web-runtime",
        "config", "--format", "json",
    ])
    if remaining != expected_config:
        raise SystemExit("compose config did not enable the canonical profiles: " + " ".join(remaining))
    application = os.environ.get("FAKE_COMPOSE_APPLICATION_IMAGE", os.environ["WABP_APPLICATION_IMAGE"])
    console = os.environ["WABP_OPERATOR_CONSOLE_IMAGE"]
    # Like docker-compose.console-release.yml: a console release replaces only the operator console's image.
    console_release = os.environ["WABP_CONSOLE_RELEASE_IMAGE"] if with_console_release else console
    release_environment = {
        "WABP_APPLICATION_IMAGE": os.environ["WABP_APPLICATION_IMAGE"],
        "WABP_OPERATOR_CONSOLE_IMAGE": os.environ["WABP_OPERATOR_CONSOLE_IMAGE"],
        "WABP_MANAGED_RUNTIME_LAUNCH_MODE": os.environ["WABP_MANAGED_RUNTIME_LAUNCH_MODE"],
        "WABP_RELEASE_MODE": os.environ["WABP_RELEASE_MODE"],
        "WABP_RELEASE_SOURCE_COMMIT": os.environ["WABP_RELEASE_SOURCE_COMMIT"],
        "WABP_RELEASE_IMAGE_MANIFEST_SHA256": os.environ["WABP_RELEASE_IMAGE_MANIFEST_SHA256"],
        "WABP_COORDINATED_RELEASE_DIGEST": os.environ["WABP_COORDINATED_RELEASE_DIGEST"],
    }
    operator_environment = {
        **release_environment,
        "WABP_RUNTIME_CONFIG_ROOT": "/runtime-bindings",
        "WABP_LIFECYCLE_BROKER_SOCKET": "/run/topomare/wabp/lifecycle.sock",
        "START_ON_OPERATOR_CONSOLE_BOOT": "false",
        "TAILSCALE_OPERATOR_START_ON_BOOT": "false",
        "TAILSCALE_OPERATOR_RESTART_POLICY": "no",
        "WABP_CONSOLE_RELEASE_IMAGE": os.environ.get("WABP_CONSOLE_RELEASE_IMAGE", ""),
        "WABP_CONSOLE_RELEASE_REVISION": os.environ.get("WABP_CONSOLE_RELEASE_REVISION", ""),
    }
    if os.environ.get("FAKE_COMPOSE_NO_CONSOLE_RELEASE"):
        console_release = console
        for name in ("WABP_CONSOLE_RELEASE_IMAGE", "WABP_CONSOLE_RELEASE_REVISION"):
            operator_environment.pop(name)
    if os.path.isfile(".env"):
        with open(".env", encoding="utf-8") as config:
            for line in config:
                name, _, value = line.strip().partition("=")
                if name.startswith("WABP_WEB_"):
                    operator_environment[name] = os.environ.get(name, value)
    operator_volumes = [
        {"type": "volume", "source": "app-logs", "target": "/app/logs"},
        {"type": "volume", "source": "runtime-config", "target": "/runtime-bindings"},
        {
            "type": "bind",
            "source": "/run/topomare/wabp/lifecycle.sock",
            "target": "/run/topomare/wabp/lifecycle.sock",
            "bind": {"create_host_path": False},
        },
    ]
    if os.environ.get("FAKE_BROKER_BIND_OMITTED_FALSE"):
        operator_volumes[-1]["bind"] = {}
    if os.environ.get("FAKE_BROKER_BIND_CREATE_TRUE"):
        operator_volumes[-1]["bind"] = {"create_host_path": True}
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
        # Like docker-compose.topomare-mfa.yml: a sender always renders the crew relay flag (default false).
        if any(name.startswith("TOPOMARE_MFA_WHATSAPP_") for name in bot_environment):
            bot_environment["TOPOMARE_MFA_WHATSAPP_VIA_CREW_RELAY"] = (
                bot_environment.get("TOPOMARE_MFA_WHATSAPP_VIA_CREW_RELAY") or "false"
            )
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
        "postgres": {
            "image": ${JSON.stringify(externalRefs.postgres)},
            "pull_policy": "never",
            "ports": [{
                "name": "lifecycle-broker-database",
                "target": 5432,
                "published": os.environ.get("WABP_BROKER_DATABASE_PORT", "35432"),
                "host_ip": os.environ.get("FAKE_POSTGRES_HOST_IP", "127.0.0.1"),
                "protocol": "tcp",
            }],
        },
        "redis": {"image": os.environ.get("FAKE_COMPOSE_REDIS_IMAGE", ${JSON.stringify(externalRefs.redis)}), "pull_policy": "never"},
        "migrate": {"image": application, "environment": release_environment, "pull_policy": "never"},
        "bot": {
            "image": application,
            "environment": bot_environment,
            "group_add": [os.environ.get("TOPOMARE_MFA_WHATSAPP_CONFIG_GID", "1000") if account_render else "1000"],
            "pull_policy": "never",
            "volumes": bot_volumes,
        },
        "whatsapp-web-runtime": {
            "image": console, "pull_policy": "never", "user": "62003:62003", "cap_drop": ["ALL"], "read_only": True,
            "hostname": "wabp-whatsapp-web-runtime", "profiles": ["whatsapp-web-runtime"],
            "security_opt": ["no-new-privileges:true"],
            "volumes": [{"type":"volume", "source":key, "target":target} for key, target in
                [("whatsapp-web-ipc","/run/wabp-web"), ("whatsapp-auth","/app/data/wwebjs_auth"),
                 ("operator-console-whatsapp-web","/app/data/operator-console-whatsapp-web"),
                 ("companion-viewers","/run/wabp-web/companions")]]
        },
        "operator-console": {
            "image": console_release,
            "environment": operator_environment,
            "pull_policy": "never",
            "user": "62003:62003",
            "group_add": [${JSON.stringify(piwigoConfigGid)}],
            "cap_drop": ["ALL"],
            "security_opt": ["no-new-privileges:true"],
            "volumes": operator_volumes,
        },
        "worker": {"image": application, "environment": release_environment, "pull_policy": "never"},
        "backup": {"image": application, "environment": release_environment, "pull_policy": "never"},
    }
    if account_render:
        services.pop("whatsapp-web-runtime")
    for value in services.values():
        value["restart"] = "no"
    if os.environ.get("FAKE_COMPOSE_RESTART"):
        services["bot"]["restart"] = os.environ["FAKE_COMPOSE_RESTART"]
    if os.environ.get("FAKE_COMPOSE_BUILD_SERVICE"):
        services[os.environ["FAKE_COMPOSE_BUILD_SERVICE"]]["build"] = {"context": "."}
    if os.environ.get("FAKE_COMPOSE_HOST_DEPENDENCY"):
        services["bot"]["extra_hosts"] = ["host.docker.internal:host-gateway"]
        services["bot"]["environment"]["APP_BASE_URL"] = "http://host.docker.internal:3220"
    if os.environ.get("FAKE_COMPOSE_LOOPBACK_DEPENDENCY"):
        services["bot"]["environment"]["APP_BASE_URL"] = "http://127.0.0.1:3220"
    if os.environ.get("FAKE_COMPOSE_DOCKER_SOCKET"):
        services["bot"].setdefault("volumes", []).append({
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
    if os.environ.get("FAKE_CONSOLE_RELEASE_LEAK") and os.environ.get("WABP_CONSOLE_RELEASE_IMAGE"):
        services["worker"]["image"] = os.environ["WABP_CONSOLE_RELEASE_IMAGE"]
    print(json.dumps(rendered))
    raise SystemExit(0)
if account_render and "run" in remaining and "--no-build" in remaining:
    raise SystemExit("compose run does not support --no-build")
if account_render and remaining[:9] == [
    "--profile", "account-runtime",
    "run", "--rm", "--no-deps", "--pull", "never", "-T", "--volume",
]:
    if len(remaining) not in (20, 22):
        raise SystemExit("runtime-config sync did not use the fixed bot-only argument count")
    host_directory, container_directory, mount_mode = remaining[9].rsplit(":", 2)
    if container_directory != "/app/backups/topomare-mfa-runtime-config":
        raise SystemExit("runtime-config sync did not use the dedicated container plan directory")
    if remaining[10:19] != [
        "bot", "npm", "run", "--silent",
        "config:sync-topomare-mfa-runtime-binding", "--",
        "--mode", remaining[17], "--plan-file",
    ]:
        raise SystemExit("runtime-config sync did not use the fixed package-script contract")
    action = remaining[17]
    container_plan = remaining[19]
    if action not in ("plan", "apply", "rollback"):
        raise SystemExit("runtime-config sync action is invalid")
    if not container_plan.startswith(container_directory + "/"):
        raise SystemExit("runtime-config sync plan escaped its dedicated container directory")
    if mount_mode != ("rw" if action == "plan" else "ro"):
        raise SystemExit("runtime-config sync plan mount mode is invalid")
    with open(os.environ["TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE"], encoding="utf-8") as stream:
        release_receipt_sha = json.load(stream)["receiptSha256"]
    expected_plan = None
    if action == "plan":
        if len(remaining) != 20:
            raise SystemExit("runtime-config plan unexpectedly received a digest")
        plan_body = {
            "afterConfigSha256": "2" * 64,
            "beforeConfigSha256": "1" * 64,
            "kind": "wabp-topomare-mfa-runtime-binding-config-plan",
            "releaseEvidence": {"releaseReceiptSha256": release_receipt_sha},
            "schemaVersion": 1,
        }
        expected_plan = __import__("hashlib").sha256(
            json.dumps(plan_body, sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest()
        plan = {**plan_body, "planSha256": expected_plan}
        plan_path = os.path.join(host_directory, os.path.basename(container_plan))
        descriptor = os.open(plan_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400)
        with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
            stream.write(json.dumps(plan, sort_keys=True, indent=2) + "\\n")
        os.chmod(plan_path, 0o400)
        outcome = "changed"
    else:
        if len(remaining) != 22 or remaining[20] != "--expected-plan-sha256":
            raise SystemExit("runtime-config mutation lacks its exact expected digest")
        expected_plan = remaining[21]
        outcome = "changed" if action == "apply" else "restored"
    result_body = {
        "afterConfigSha256": "2" * 64,
        "beforeConfigSha256": "1" * 64,
        "completedAt": "2026-08-22T12:00:00.000Z",
        "keyCount": 8,
        "kind": "wabp-topomare-mfa-runtime-binding-config-result",
        "operation": action,
        "outcome": outcome,
        "planSha256": expected_plan,
        "releaseReceiptSha256": release_receipt_sha,
        "schemaVersion": 1,
    }
    result_sha = __import__("hashlib").sha256(
        json.dumps(result_body, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()
    print(json.dumps({**result_body, "resultSha256": result_sha}, sort_keys=True, separators=(",", ":")))
    raise SystemExit(0)
if "up" in remaining:
    result = {
        "application": os.environ["WABP_APPLICATION_IMAGE"],
        "operatorConsole": os.environ["WABP_OPERATOR_CONSOLE_IMAGE"],
        "consoleRelease": [os.environ.get("WABP_CONSOLE_RELEASE_IMAGE", ""), os.environ.get("WABP_CONSOLE_RELEASE_REVISION", "")],
        "consoleReleaseFile": with_console_release,
        "manifestSha256": os.environ["WABP_RELEASE_IMAGE_MANIFEST_SHA256"],
        "mode": os.environ["WABP_RELEASE_MODE"],
        "managedRuntimeLaunchMode": os.environ["WABP_MANAGED_RUNTIME_LAUNCH_MODE"],
        "coordinatedReleaseDigest": os.environ["WABP_COORDINATED_RELEASE_DIGEST"],
        "sourceCommit": os.environ["WABP_RELEASE_SOURCE_COMMIT"],
        "arguments": remaining,
    }
    print(json.dumps(result, sort_keys=True))
    raise SystemExit(0)
if remaining[0] in ("stop", "ps") and "operator-console" in remaining[1:] and set(remaining[1:]) == {"operator-console"}:
    print(json.dumps({
        "accountBotsControlled": False,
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
  if (windows) {
    await writeFile(docker, '@echo off\r\npython "%~dp0docker-fake.py" %*\r\n');
  }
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
      '# ${TOPOMARE_MFA_WHATSAPP_VIA_CREW_RELAY:-false}',
      '# ${EVENT_CALENDAR_PUBLICATION_MODE:-legacy}',
      '# ${PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE:-}',
      '# ${WORKSPACE_CONNECTOR_BASE_URL:-}',
      '# ${WORKSPACE_CONNECTOR_OIDC_ISSUER:-}',
      '# ${WORKSPACE_CONNECTOR_OIDC_AUDIENCE:-}',
      '# ${WORKSPACE_CONNECTOR_OIDC_CLIENT_ID:-}',
      '# ${WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE:-}',
      '# ${WORKSPACE_CONNECTOR_INSTALLATION_ID:-}',
      ''
    ].join('\n')),
    writeFile(path.join(repo, 'docker-compose.production.yml'), 'services: {}\n'),
    writeFile(path.join(repo, 'docker-compose.console-release.yml'), 'services: {}\n'),
    writeFile(path.join(repo, 'docker-compose.topomare-mfa.yml'), 'services: {}\n'),
    writeFile(path.join(repo, 'docker-compose.external-infra.yml'), 'services: {}\n'),
    writeFile(path.join(repo, 'docker-compose.workspace-connector.yml'), [
      'services: {}',
      '# ${WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_HOST_FILE:?}',
      ''
    ].join('\n'))
  ]);
  await Promise.all([...new Set([git, docker, dockerProgram])].map((file) => chmod(file, 0o755)));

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
    'WABP_COORDINATED_RELEASE_DIGEST',
    'WABP_MANAGED_RUNTIME_LAUNCH_MODE',
    'WABP_RELEASE_MODE',
    'WABP_RELEASE_SOURCE_COMMIT',
    'WABP_CONSOLE_RELEASE_IMAGE',
    'WABP_CONSOLE_RELEASE_REVISION'
  ]) {
    delete environment[name];
  }
  const inheritedPath = environment.PATH ?? environment.Path ?? '';
  delete environment.Path;
  Object.assign(environment, {
    PATH: `${bin}${path.delimiter}${inheritedPath}`,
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
  return spawnSync(process.platform === 'win32' ? 'python' : 'python3', [tool, ...args], {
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

function consoleRunArgs(testFixture, manifestSha256, action) {
  return [
    'console-run',
    '--manifest', testFixture.manifest,
    '--manifest-sha256', manifestSha256,
    '--mode', 'local-rehearsal',
    '--repo-root', testFixture.repo,
    '--action', action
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

test('coordinated backup disables pruning without weakening writer quiescence', () => {
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', [
    '-I', '-B', '-S', path.join(sourceRoot, 'scripts/tests/coordinated-backup.test.py')
  ], { encoding: 'utf8', timeout: 20_000, maxBuffer: 64 * 1024, windowsHide: true });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Ran 6 tests/u);
  assert.doesNotMatch(result.stderr, /skipped/iu);
});

test('accepts native omitted false broker bind but rejects directory creation', async (t) => {
  const accepted = await fixture();
  const rejected = await fixture();
  t.after(() => rm(accepted.root, { recursive: true, force: true }));
  t.after(() => rm(rejected.root, { recursive: true, force: true }));
  const native = invoke(accepted, recordArgs(accepted, 'production', productionRef),
    { FAKE_BROKER_BIND_OMITTED_FALSE: '1' });
  assert.equal(native.status, 0, native.stderr);
  const unsafe = invoke(rejected, recordArgs(rejected, 'production', productionRef),
    { FAKE_BROKER_BIND_CREATE_TRUE: '1' });
  assert.notEqual(unsafe.status, 0);
  assert.match(unsafe.stderr, /exact lifecycle broker socket/iu);
});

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
  assert.deepEqual(manifest.images.application.services, ['migrate', 'bot', 'worker', 'backup']);
  assert.deepEqual(manifest.images.operatorConsole.services, ['operator-console', 'whatsapp-web-runtime']);
  assert.equal(manifest.images.application.configuredRef, imageId);
  assert.equal(manifest.images.operatorConsole.imageId, imageId);
  assert.deepEqual(Object.keys(manifest.externalImages).sort(), [
    'postgres', 'redis'
  ]);
  assert.equal(manifest.externalImages.postgres.configuredRef, externalRefs.postgres);
  assert.equal(manifest.externalImages.redis.configuredRef, externalRefs.redis);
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
  assert.equal(launch.coordinatedReleaseDigest, launch.manifestSha256);
  assert.equal(launch.sourceCommit, sourceCommit);
  assert.match(launch.manifestSha256, /^sha256:[0-9a-f]{64}$/u);
  assert.deepEqual(launch.arguments, ['up', '-d', '--no-build', '--pull', 'never']);

  const profiled = invoke(f, runArgs(f, ['--profile', 'account-runtime']).concat('bot'));
  assert.equal(profiled.status, 0, profiled.stderr);
  assert.deepEqual(JSON.parse(profiled.stdout).arguments, [
    '--profile', 'account-runtime', 'up', '-d', '--no-build', '--pull', 'never', 'bot'
  ]);
});

test('controls only the operator-console plane through the attested release', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const recorded = invoke(f, recordArgs(f, 'local-rehearsal', imageId));
  assert.equal(recorded.status, 0, recorded.stderr);
  const detachedDigest = JSON.parse(recorded.stdout).manifestSha256;

  const started = invoke(f, consoleRunArgs(f, detachedDigest, 'start'));
  assert.equal(started.status, 0, started.stderr);
  assert.deepEqual(JSON.parse(started.stdout).arguments, [
    'up', '-d', '--no-build', '--pull', 'never', 'operator-console'
  ]);

  for (const [action, expected] of [
    ['stop', ['stop', 'operator-console']],
    ['status', ['ps', 'operator-console']]
  ]) {
    const invoked = invoke(f, consoleRunArgs(f, detachedDigest, action));
    assert.equal(invoked.status, 0, invoked.stderr);
    const output = JSON.parse(invoked.stdout);
    assert.equal(output.accountBotsControlled, false);
    assert.deepEqual(output.arguments, expected);
  }
});

test('a console release replaces only the operator console image, apart from the recorded model', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const consoleRelease = `sha256:${'c'.repeat(64)}`;
  const revision = 'd'.repeat(40);
  const selected = { WABP_CONSOLE_RELEASE_IMAGE: consoleRelease, WABP_CONSOLE_RELEASE_REVISION: revision };
  // The recorded model and its digest never depend on the host's console selection.
  const plain = invoke(f, recordArgs(f, 'local-rehearsal', imageId));
  assert.equal(plain.status, 0, plain.stderr);
  const { manifestSha256 } = JSON.parse(plain.stdout);
  const plainModel = JSON.parse(await readFile(f.manifest, 'utf8')).compose.modelSha256;
  const verified = invoke(f, [
    'verify', '--manifest', f.manifest, '--manifest-sha256', manifestSha256,
    '--mode', 'local-rehearsal', '--repo-root', f.repo
  ], selected);
  assert.equal(verified.status, 0, verified.stderr);
  const again = await fixture();
  t.after(() => rm(again.root, { recursive: true, force: true }));
  const recordedWithSelection = invoke(again, recordArgs(again, 'local-rehearsal', imageId), selected);
  assert.equal(recordedWithSelection.status, 0, recordedWithSelection.stderr);
  assert.equal(JSON.parse(await readFile(again.manifest, 'utf8')).compose.modelSha256, plainModel);

  const started = invoke(f, consoleRunArgs(f, manifestSha256, 'start'), selected);
  assert.equal(started.status, 0, started.stderr);
  const launch = JSON.parse(started.stdout);
  assert.deepEqual(launch.consoleRelease, [consoleRelease, revision]);
  assert.equal(launch.consoleReleaseFile, true, 'the console release image comes from its own Compose file');
  assert.equal(launch.operatorConsole, imageId, 'bots are still attested with the manifest console image');
  assert.equal(launch.manifestSha256, manifestSha256);
  assert.match(started.stderr, new RegExp(`with console release ${revision}`, 'u'));
  const plainStart = invoke(f, consoleRunArgs(f, manifestSha256, 'start'));
  assert.equal(plainStart.status, 0, plainStart.stderr);
  assert.deepEqual(JSON.parse(plainStart.stdout).consoleRelease, ['', '']);
  assert.equal(JSON.parse(plainStart.stdout).consoleReleaseFile, false);

  for (const [environment, message] of [
    [{ WABP_CONSOLE_RELEASE_IMAGE: consoleRelease }, /needs both/u],
    [{ WABP_CONSOLE_RELEASE_REVISION: revision }, /needs both/u],
    [{ ...selected, WABP_CONSOLE_RELEASE_IMAGE: 'mutable:latest' }, /digest reference/u],
    [{ ...selected, WABP_CONSOLE_RELEASE_REVISION: 'main' }, /exact lowercase Git commit/u],
    [{ ...selected, FAKE_CONSOLE_RELEASE_LEAK: '1' }, /change only the operator console's image/u]
  ]) {
    const refused = invoke(f, consoleRunArgs(f, manifestSha256, 'start'), environment);
    assert.notEqual(refused.status, 0, JSON.stringify(environment));
    assert.match(refused.stderr, message);
  }

  // A release whose Compose files predate console releases ignores none of the selection silently.
  const older = await fixture();
  t.after(() => rm(older.root, { recursive: true, force: true }));
  const olderRecord = invoke(older, recordArgs(older, 'local-rehearsal', imageId), { FAKE_COMPOSE_NO_CONSOLE_RELEASE: '1' });
  assert.equal(olderRecord.status, 0, olderRecord.stderr);
  const olderDigest = JSON.parse(olderRecord.stdout).manifestSha256;
  const olderStart = invoke(older, consoleRunArgs(older, olderDigest, 'start'), { FAKE_COMPOSE_NO_CONSOLE_RELEASE: '1' });
  assert.equal(olderStart.status, 0, olderStart.stderr);
  const unsupported = invoke(older, consoleRunArgs(older, olderDigest, 'start'),
    { ...selected, FAKE_COMPOSE_NO_CONSOLE_RELEASE: '1' });
  assert.notEqual(unsupported.status, 0);
  assert.match(unsupported.stderr, /do not support a console release/u);
  // Nor does one without the console release Compose file.
  await rm(path.join(f.repo, 'docker-compose.console-release.yml'));
  const withoutFile = invoke(f, consoleRunArgs(f, manifestSha256, 'start'), selected);
  assert.notEqual(withoutFile.status, 0);
  assert.match(withoutFile.stderr, /do not support a console release \(docker-compose\.console-release\.yml\)/u);
});

test('starts and stops the private WhatsApp Web runtime when the attested Compose env enables it', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await writeFile(path.join(f.repo, '.env'), [
    'WABP_WEB_RUNTIME_SOCKET=/run/wabp-web/control.sock',
    'WABP_WEB_MEDIA_ROLLOUT=fixtures',
    'WABP_WEB_MEDIA_FIXTURES=fixture-a,fixture-b',
    ''
  ].join('\n'));
  const recorded = invoke(f, recordArgs(f, 'local-rehearsal', imageId));
  assert.equal(recorded.status, 0, recorded.stderr);
  const { manifestSha256 } = JSON.parse(recorded.stdout);
  for (const [action, expected] of [
    ['start', ['up', '-d', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '45', 'operator-console']],
    ['stop', ['stop', 'operator-console']],
    ['status', ['ps', 'operator-console']]
  ]) {
    const invoked = invoke(f, consoleRunArgs(f, manifestSha256, action));
    assert.equal(invoked.status, 0, invoked.stderr);
    assert.deepEqual(JSON.parse(invoked.stdout).arguments, expected);
  }
});

test('legacy host runtime selection cannot alter the brokered console launch', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const configGid = String(process.getgid?.() ?? 1_000);
  const piwigoGid = configGid === '1001' ? '1002' : '1001';
  const descriptorPath = path.join(f.root, 'selected-runtime.env');
  const envPath = path.join(f.repo, '.env.bot-account-a');
  const receiptDirectory = path.join(f.root, 'receipts');
  const staleReceiptPath = path.join(
    receiptDirectory,
    'mfa-sender-runtime-release.stale.json'
  );
  const validReceiptPath = path.join(
    receiptDirectory,
    'mfa-sender-runtime-release.current.json'
  );
  const bearerPath = path.join(f.root, 'receiver-bearer');
  const fingerprintPath = path.join(f.root, 'receiver-fingerprint');
  const piwigoPath = path.join(f.root, 'piwigo');
  await Promise.all([
    mkdir(receiptDirectory),
    mkdir(piwigoPath),
    writeFile(
      bearerPath,
      'dedicated_receiver_bearer_abcdefghijklmnopqrstuvwxyz',
      { mode: 0o440 }
    ),
    writeFile(
      fingerprintPath,
      'stable_fingerprint_key_abcdefghijklmnopqrstuvwxyz',
      { mode: 0o440 }
    )
  ]);
  await Promise.all([chmod(bearerPath, 0o440), chmod(fingerprintPath, 0o440)]);
  const descriptor = [
    'BOT_ENV_FILE=.env.bot-account-a',
    'WHATSAPP_SESSION_ID=session-a',
    'RUNTIME_BINDING_ID=binding-a',
    'WHATSAPP_ACCOUNT_ID=account-a',
    'APP_PORT=3220',
    'ACCOUNT_RUNTIME_HOST_PORT=3220',
    'APP_BASE_URL=http://wabp-binding-a-bot:3220',
    'WABP_BOT_NETWORK_ALIAS=wabp-binding-a-bot',
    'BOT_INTERNAL_ADMIN_TOKEN=',
    'BOT_INTERNAL_ADMIN_TOKEN_FILE=/run/operator/admin-token',
    'PIWIGO_WABP_CONFIG_DIR=/run/piwigo-wabp',
    `PIWIGO_WABP_CONFIG_GID=${piwigoGid}`,
    ''
  ].join('\n');
  await writeFile(descriptorPath, descriptor, { mode: 0o600 });
  await chmod(descriptorPath, 0o600);
  const accountEnv = [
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
    `PIWIGO_WABP_CONFIG_DIR=${piwigoPath}`,
    `PIWIGO_WABP_CONFIG_GID=${piwigoGid}`,
    `TOPOMARE_MFA_WHATSAPP_CONFIG_GID=${configGid}`,
    `TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_HOST_FILE=${bearerPath}`,
    `TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_HOST_FILE=${fingerprintPath}`,
    `TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE=${validReceiptPath}`,
    'TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE=/run/wabp-topomare-mfa/bearer-token',
    'TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE=/run/wabp-topomare-mfa/fingerprint-key',
    'TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE=/run/wabp-topomare-mfa/runtime-release-receipt.json',
    'TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT=5',
    'TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT=60',
    'TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS=600',
    'TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS=2500',
    ''
  ].join('\n');
  await writeFile(envPath, accountEnv, { mode: 0o600 });
  await chmod(envPath, 0o600);
  const selectionEnvironment = {
    FAKE_OPERATOR_RUNTIME_SELECTION: '1',
    BOT_ENV_FILE: '.env.bot-account-a',
    PIWIGO_WABP_CONFIG_GID: piwigoGid,
    WABP_OPERATOR_RUNTIME_DESCRIPTOR_FILE: descriptorPath,
    WABP_RUNTIME_PIWIGO_WABP_CONFIG_DIR: piwigoPath,
    WABP_RUNTIME_TOPOMARE_MFA_WHATSAPP_CONFIG_GID: configGid,
    WABP_RUNTIME_TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_HOST_FILE: bearerPath,
    WABP_RUNTIME_TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_HOST_FILE: fingerprintPath,
    WABP_RUNTIME_TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE: staleReceiptPath,
    WABP_RUNTIME_TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE:
      '/run/wabp-topomare-mfa/bearer-token',
    WABP_RUNTIME_TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE:
      '/run/wabp-topomare-mfa/fingerprint-key',
    WABP_RUNTIME_TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE:
      '/run/wabp-topomare-mfa/runtime-release-receipt.json',
    WABP_RUNTIME_TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT: '5',
    WABP_RUNTIME_TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT: '60',
    WABP_RUNTIME_TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS: '600',
    WABP_RUNTIME_TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS: '2500'
  };
  const recorded = invoke(
    f,
    recordArgs(f, 'local-rehearsal', imageId),
    selectionEnvironment
  );
  assert.equal(recorded.status, 0, recorded.stderr);
  const detachedDigest = JSON.parse(recorded.stdout).manifestSha256;
  const receipt = invoke(f, [
    'mfa-receipt',
    '--manifest', f.manifest,
    '--manifest-sha256', detachedDigest,
    '--mode', 'local-rehearsal',
    '--repo-root', f.repo,
    '--env-file', '.env.bot-account-a',
    '--delivery-url',
    'https://mfa-delivery.internal.topomare.de/v1/whatsapp/topomare-login-otp',
    '--release-id', 'wabp-current-release',
    '--version', '7.4.2',
    '--generated-at', '2026-09-06T09:00:00.000Z',
    '--output', validReceiptPath
  ], selectionEnvironment);
  assert.equal(receipt.status, 0, receipt.stderr);
  const stale = JSON.parse(await readFile(validReceiptPath, 'utf8'));
  stale.sourceCommit = 'f'.repeat(40);
  const { receiptSha256: _oldDigest, ...staleBody } = stale;
  stale.receiptSha256 = canonicalSha256(staleBody);
  await writeFile(staleReceiptPath, `${JSON.stringify(stale, null, 2)}\n`, {
    mode: 0o440
  });
  await chmod(staleReceiptPath, 0o440);

  const started = invoke(
    f,
    consoleRunArgs(f, detachedDigest, 'start'),
    selectionEnvironment
  );
  assert.equal(started.status, 0, started.stderr);
  assert.equal(JSON.parse(started.stdout).receiptHostFile, undefined);
  assert.doesNotMatch(started.stderr, /Validated Topomare MFA receipt selection/u);

  await rm(validReceiptPath);
  const missing = invoke(
    f,
    consoleRunArgs(f, detachedDigest, 'start'),
    selectionEnvironment
  );
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(JSON.parse(missing.stdout).receiptHostFile, undefined);
});

test('the host unit groups the Topomare adapter with only the WABP console plane', async () => {
  const adapterUnit = await readFile(
    path.join(sourceRoot, 'ops/release/topomare-operator-console.service'),
    'utf8'
  );
  const consoleUnit = await readFile(
    path.join(sourceRoot, 'ops/release/topomare-wabp-console-runtime.service'),
    'utf8'
  );
  const helper = await readFile(
    path.join(sourceRoot, 'ops/release/wabp-console-runtime.sh'),
    'utf8'
  );
  assert.match(adapterUnit, /Requires=topomare-wabp-console-runtime\.service/u);
  assert.match(adapterUnit, /After=topomare-wabp-console-runtime\.service/u);
  assert.match(consoleUnit, /PartOf=topomare-operator-console\.service/u);
  assert.match(helper, /\/usr\/local\/libexec\/topomare\/wabp-image-manifest/u);
  assert.match(helper, /0:0:755/u);
  assert.match(helper, /"\$release_tool" console-run/u);
  assert.doesNotMatch(helper, /account-run/u);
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

  // A host may run another account as the MFA sender. Its settings must not
  // select this account's overlay or leak into its Compose interpolation.
  const inheritedSender = invoke(f, [
    'account-run', '--manifest', f.manifest, '--manifest-sha256', detachedDigest,
    '--mode', 'local-rehearsal', '--repo-root', f.repo,
    '--env-file', '.env.bot-account-a', '--action', 'status'
  ], {
    TOPOMARE_MFA_WHATSAPP_CONFIG_GID: '62101',
    TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_HOST_FILE: '/private/another-account'
  });
  assert.equal(inheritedSender.status, 0, inheritedSender.stderr);

  await writeFile(envPath, `${validEnv}TOPOMARE_MFA_WHATSAPP_CONFIG_GID=62101\n`);
  const partialSender = invoke(f, [
    'account-run', '--manifest', f.manifest, '--manifest-sha256', detachedDigest,
    '--mode', 'local-rehearsal', '--repo-root', f.repo,
    '--env-file', '.env.bot-account-a', '--action', 'status'
  ]);
  assert.notEqual(partialSender.status, 0);
  assert.match(partialSender.stderr, /MFA account configuration must be complete or absent/u);
  await writeFile(envPath, validEnv);

  const connectorEnv = [
    validEnv.trimEnd(),
    'EVENT_CALENDAR_PUBLICATION_MODE=workspace',
    'PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE=',
    'WORKSPACE_CONNECTOR_BASE_URL=https://hub.example.test/api',
    'WORKSPACE_CONNECTOR_OIDC_ISSUER=https://auth.example.test/realms/workspace',
    'WORKSPACE_CONNECTOR_OIDC_AUDIENCE=topomare-api',
    'WORKSPACE_CONNECTOR_OIDC_CLIENT_ID=wabp-workspace-connector',
    'WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE=/run/secrets/workspace-connector-oidc-client-secret',
    `WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_HOST_FILE=${path.join(f.root, 'workspace-secret')}`,
    'WORKSPACE_CONNECTOR_INSTALLATION_ID=workspace-production',
    ''
  ].join('\n');
  await writeFile(envPath, connectorEnv);
  const connectorStatus = invoke(f, [
    'account-run', '--manifest', f.manifest, '--manifest-sha256', detachedDigest,
    '--mode', 'local-rehearsal', '--repo-root', f.repo,
    '--env-file', '.env.bot-account-a', '--action', 'status'
  ]);
  assert.equal(connectorStatus.status, 0, connectorStatus.stderr);
  assert.deepEqual(JSON.parse(connectorStatus.stdout), {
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

  const writeMfaEnv = async (receiptPath, receiverGid = configGid, crewHostPort = undefined) => {
    await writeFile(envPath, [
      'COMPOSE_INFRA_MODE=external',
      'WHATSAPP_SESSION_ID=session-a',
      'RUNTIME_BINDING_ID=binding-a',
      'WHATSAPP_ACCOUNT_ID=account-a',
      'APP_PORT=3220',
      `ACCOUNT_RUNTIME_HOST_PORT=${crewHostPort ?? 3220}`,
      ...(crewHostPort ? ['TOPOMARE_MFA_WHATSAPP_VIA_CREW_RELAY=true'] : []),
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
    receipt.componentEvidence.deliveryRoutes[0].deliveryUrl,
    'https://mfa-delivery.internal.topomare.de:8443/v1/whatsapp/topomare-login-otp'
  );
  assert.equal(receipt.componentEvidence.imageManifestSha256, receipt.artifactSha256);
  const galleryBoundary = JSON.parse(await readFile(path.join(
    sourceRoot,
    'src/platform/integrations/piwigoGalleryCallback/contracts/upload-only-boundary.v1.json'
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
  const expectedConfiguration = {
    accountRuntimeHostPort: 3220,
    authorization: 'bearer-private-file',
    bearerTokenFile: '/run/wabp-topomare-mfa/bearer-token',
    configGroupId: configGid,
    fingerprintKeyFile: '/run/wabp-topomare-mfa/fingerprint-key',
    fingerprintKeyId,
    fingerprintKeyNamespace,
    acceptedLocales: ['pt-PT', 'en'],
    deliveryRoutes: [
      {
        idempotencyKeyFormat: 'base64url-43',
        path: '/v1/whatsapp/topomare-login-otp',
        purpose: 'TOPOMARE_LOGIN_OTP'
      },
      {
        idempotencyKeyFormat: 'password-recovery-plus-base64url-43',
        path: '/v1/whatsapp/topomare-password-recovery-otp',
        purpose: 'TOPOMARE_PASSWORD_RECOVERY_OTP'
      }
    ],
    rateLimits: { account: 60, recipient: 5, windowSeconds: 600 },
    requestSchemaVersion: 2,
    runtimeReceiptFile: '/run/wabp-topomare-mfa/runtime-release-receipt.json',
    runtimeBindingId: 'binding-a',
    secretOwnerUid: process.getuid?.() ?? 1_000,
    sendTimeoutMs: 2500,
    successStatus: 204,
    whatsAppAccountId: 'account-a',
    whatsAppSessionId: 'session-a'
  };
  assert.equal(receipt.configurationSha256, canonicalSha256(expectedConfiguration));

  // Crew failover: a sender behind the crew relay (which holds 3220) keeps its own port, only when the relay lists it.
  const crewUrl = 'https://mfa-delivery.internal.topomare.de/v1/whatsapp/topomare-login-otp';
  const crewRelayConfig = path.join(f.root, 'crew-relay.json');
  const writeCrewRelay = async (origin) => {
    await writeFile(crewRelayConfig, JSON.stringify({
      schemaVersion: 1,
      roles: [{ role: 'login-codes', listen: '127.0.0.1:3220', candidates: [{ bindingId: 'binding-a', origin }] }]
    }), { mode: 0o644 });
    await chmod(crewRelayConfig, 0o644);
  };
  const crewEnvironment = { WABP_CREW_RELAY_CONFIG_FILE: crewRelayConfig };
  const missingRelayReceipt = path.join(f.root, 'crew-missing-relay-receipt.json');
  await writeMfaEnv(missingRelayReceipt, configGid, 3225);
  const missingRelay = invoke(f, receiptArgs(missingRelayReceipt, crewUrl), crewEnvironment);
  assert.notEqual(missingRelay.status, 0);
  assert.match(missingRelay.stderr, /crew relay configuration .* is missing/iu);
  const unlistedReceipt = path.join(f.root, 'crew-unlisted-receipt.json');
  await writeMfaEnv(unlistedReceipt, configGid, 3225);
  await writeCrewRelay('http://127.0.0.1:3226');
  const unlisted = invoke(f, receiptArgs(unlistedReceipt, crewUrl), crewEnvironment);
  assert.notEqual(unlisted.status, 0);
  assert.match(unlisted.stderr, /does not forward login codes/iu);
  const crewOnRelayPortReceipt = path.join(f.root, 'crew-relay-port-receipt.json');
  await writeMfaEnv(crewOnRelayPortReceipt, configGid, 3220);
  const crewOnRelayPort = invoke(f, receiptArgs(crewOnRelayPortReceipt, crewUrl), crewEnvironment);
  assert.notEqual(crewOnRelayPort.status, 0);
  assert.match(crewOnRelayPort.stderr, /needs its own host port/iu);
  const crewReceiptPath = path.join(f.root, 'crew-runtime-release-receipt.json');
  await writeMfaEnv(crewReceiptPath, configGid, 3225);
  await writeCrewRelay('http://127.0.0.1:3225');
  const crewEmitted = invoke(f, receiptArgs(crewReceiptPath, crewUrl), crewEnvironment);
  assert.equal(crewEmitted.status, 0, crewEmitted.stderr);
  const crewReceipt = JSON.parse(await readFile(crewReceiptPath, 'utf8'));
  assert.equal(crewReceipt.loopbackOrigin, 'http://127.0.0.1:3220');
  assert.equal(crewReceipt.configurationSha256, canonicalSha256({
    ...expectedConfiguration,
    accountRuntimeHostPort: 3225,
    loopbackRelay: 'crew',
    runtimeReceiptFile: '/run/wabp-topomare-mfa/runtime-release-receipt.json'
  }));

  const canonicalReceiptPath = path.join(f.root, 'canonical-runtime-release-receipt.json');
  await writeMfaEnv(canonicalReceiptPath);
  const canonical = invoke(f, receiptArgs(
    canonicalReceiptPath,
    'https://mfa-delivery.internal.topomare.de/v1/whatsapp/topomare-login-otp'
  ));
  assert.equal(canonical.status, 0, canonical.stderr);
  const canonicalReceipt = JSON.parse(await readFile(canonicalReceiptPath, 'utf8'));
  assert.deepEqual(
    canonicalReceipt.componentEvidence.deliveryRoutes.map(({ deliveryUrl }) => deliveryUrl),
    [
      'https://mfa-delivery.internal.topomare.de/v1/whatsapp/topomare-login-otp',
      'https://mfa-delivery.internal.topomare.de/v1/whatsapp/topomare-password-recovery-otp'
    ]
  );

  const wrongUrlReceipt = path.join(f.root, 'wrong-url-receipt.json');
  await writeMfaEnv(wrongUrlReceipt);
  const wrongUrl = invoke(f, receiptArgs(
    wrongUrlReceipt,
    'https://mfa-delivery.internal.topomare.de:444/v1/whatsapp/topomare-login-otp'
  ));
  assert.notEqual(wrongUrl.status, 0);
  assert.match(wrongUrl.stderr, /must use exactly/iu);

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

test('runs the MFA runtime-binding config sync only through a private bot-only one-shot', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const recorded = invoke(f, recordArgs(f, 'local-rehearsal', imageId));
  assert.equal(recorded.status, 0, recorded.stderr);
  const detachedDigest = JSON.parse(recorded.stdout).manifestSha256;
  const envPath = path.join(f.repo, '.env.bot-account-a');
  const configGid = process.getgid?.() ?? 1_000;
  const bearerPath = path.join(f.root, 'receiver-bearer');
  const fingerprintPath = path.join(f.root, 'receiver-fingerprint');
  const receiptPath = path.join(f.root, 'runtime-release-receipt.json');
  const planDirectory = path.join(f.root, 'runtime-config-plans');
  const planPath = path.join(planDirectory, 'candidate-plan.json');
  await Promise.all([
    writeFile(bearerPath, 'dedicated_receiver_bearer_abcdefghijklmnopqrstuvwxyz', { mode: 0o440 }),
    writeFile(fingerprintPath, 'stable_fingerprint_key_abcdefghijklmnopqrstuvwxyz', { mode: 0o440 }),
    mkdir(planDirectory, { mode: 0o700 })
  ]);
  await Promise.all([
    chmod(bearerPath, 0o440),
    chmod(fingerprintPath, 0o440),
    chmod(planDirectory, 0o700)
  ]);
  const accountEnv = [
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
    `TOPOMARE_MFA_WHATSAPP_CONFIG_GID=${configGid}`,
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
  ].join('\n');
  await writeFile(envPath, accountEnv, { mode: 0o600 });
  await chmod(envPath, 0o600);
  const receipt = invoke(f, [
    'mfa-receipt',
    '--manifest', f.manifest,
    '--manifest-sha256', detachedDigest,
    '--mode', 'local-rehearsal',
    '--repo-root', f.repo,
    '--env-file', '.env.bot-account-a',
    '--delivery-url', 'https://mfa-delivery.internal.topomare.de:8443/v1/whatsapp/topomare-login-otp',
    '--release-id', 'wabp-mfa-runtime-config-sync',
    '--version', '7.4.2',
    '--generated-at', '2026-08-22T11:00:00.000Z',
    '--output', receiptPath
  ]);
  assert.equal(receipt.status, 0, receipt.stderr);

  const syncArgs = (action, extra = [], selectedPlan = planPath) => [
    'mfa-runtime-config-sync',
    '--manifest', f.manifest,
    '--manifest-sha256', detachedDigest,
    '--mode', 'local-rehearsal',
    '--repo-root', f.repo,
    '--env-file', '.env.bot-account-a',
    '--action', action,
    '--plan-file', selectedPlan,
    ...extra
  ];
  const planned = invoke(f, syncArgs('plan'));
  assert.equal(planned.status, 0, planned.stderr);
  const planResult = JSON.parse(planned.stdout);
  assert.equal(planned.stdout, `${JSON.stringify(planResult)}\n`);
  assert.equal(planResult.operation, 'plan');
  assert.equal(planResult.keyCount, 8);
  assert.match(planResult.planSha256, /^[a-f0-9]{64}$/u);
  for (const privateValue of [
    'session-a', 'binding-a', 'account-a',
    'dedicated_receiver_bearer', 'stable_fingerprint_key'
  ]) {
    assert.doesNotMatch(planned.stdout, new RegExp(privateValue, 'u'));
  }
  const planMetadata = await stat(planPath);
  assert.equal(planMetadata.mode & 0o777, 0o400);
  assert.equal(planMetadata.uid, process.getuid?.() ?? 1_000);
  assert.equal(planMetadata.gid, process.getgid?.() ?? 1_000);
  const privatePlanBytes = await readFile(planPath, 'utf8');
  for (const privateValue of ['session-a', 'binding-a', 'account-a']) {
    assert.doesNotMatch(privatePlanBytes, new RegExp(privateValue, 'u'));
  }

  const expectedDigestArgs = [
    '--expected-plan-sha256', planResult.planSha256
  ];
  const applied = invoke(f, syncArgs('apply', expectedDigestArgs));
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(JSON.parse(applied.stdout).operation, 'apply');
  const rolledBack = invoke(f, syncArgs('rollback', expectedDigestArgs));
  assert.equal(rolledBack.status, 0, rolledBack.stderr);
  assert.equal(JSON.parse(rolledBack.stdout).operation, 'rollback');
  for (const privateValue of ['session-a', 'binding-a', 'account-a']) {
    assert.doesNotMatch(`${applied.stdout}${rolledBack.stdout}`, new RegExp(privateValue, 'u'));
  }

  const missingDigest = invoke(f, syncArgs('apply'));
  assert.notEqual(missingDigest.status, 0);
  assert.match(missingDigest.stderr, /require.*expected-plan-sha256/iu);
  const digestOnPlan = invoke(f, syncArgs('plan', expectedDigestArgs));
  assert.notEqual(digestOnPlan.status, 0);
  assert.match(digestOnPlan.stderr, /rejects --expected-plan-sha256/iu);
  const existingPlan = invoke(f, syncArgs('plan'));
  assert.notEqual(existingPlan.status, 0);
  assert.match(existingPlan.stderr, /must not exist.*O_EXCL/iu);
  const wrongDigest = invoke(f, syncArgs('apply', [
    '--expected-plan-sha256', 'f'.repeat(64)
  ]));
  assert.notEqual(wrongDigest.status, 0);
  assert.match(wrongDigest.stderr, /does not match the expected digest/iu);

  const unsafePlan = invoke(f, syncArgs(
    'plan', [], `${planDirectory}/../escaped-plan.json`
  ));
  assert.notEqual(unsafePlan.status, 0);
  assert.match(unsafePlan.stderr, /exact absolute path/iu);
  const linkedDirectory = path.join(f.root, 'runtime-config-plans-link');
  await symlink(planDirectory, linkedDirectory, 'dir');
  const linkedPlan = invoke(f, syncArgs(
    'plan', [], path.join(linkedDirectory, 'linked-plan.json')
  ));
  assert.notEqual(linkedPlan.status, 0);
  assert.match(linkedPlan.stderr, /without following symlinks/iu);

  await chmod(planDirectory, 0o750);
  const broadDirectory = invoke(f, syncArgs(
    'plan', [], path.join(planDirectory, 'another-plan.json')
  ));
  assert.notEqual(broadDirectory.status, 0);
  assert.match(broadDirectory.stderr, /private 0700 directory/iu);
  await chmod(planDirectory, 0o700);

  const wrongCandidateImage = invoke(
    f,
    syncArgs('plan', [], path.join(planDirectory, 'image-drift-plan.json')),
    { FAKE_COMPOSE_APPLICATION_IMAGE: otherImageId }
  );
  assert.notEqual(wrongCandidateImage.status, 0);
  assert.match(wrongCandidateImage.stderr, /image.*manifest/iu);

  const production = await fixture();
  t.after(() => rm(production.root, { recursive: true, force: true }));
  const productionRecorded = invoke(
    production,
    recordArgs(production, 'production', productionRef)
  );
  assert.equal(productionRecorded.status, 0, productionRecorded.stderr);
  const productionDigest = JSON.parse(productionRecorded.stdout).manifestSha256;
  await writeFile(
    path.join(production.repo, '.env.bot-account-a'),
    accountEnv,
    { mode: 0o600 }
  );
  const wrongProductionRoot = invoke(production, [
    'mfa-runtime-config-sync',
    '--manifest', production.manifest,
    '--manifest-sha256', productionDigest,
    '--mode', 'production',
    '--repo-root', production.repo,
    '--env-file', '.env.bot-account-a',
    '--action', 'plan',
    '--plan-file', path.join(planDirectory, 'production-plan.json')
  ]);
  assert.notEqual(wrongProductionRoot.status, 0);
  assert.match(
    wrongProductionRoot.stderr,
    /\/srv\/topomare-private\/wabp\/mfa-runtime-config-plans/iu
  );

  const installedReceipt = JSON.parse(await readFile(receiptPath, 'utf8'));
  installedReceipt.configurationSha256 = 'f'.repeat(64);
  await chmod(receiptPath, 0o600);
  await writeFile(receiptPath, `${JSON.stringify(installedReceipt, null, 2)}\n`);
  await chmod(receiptPath, 0o440);
  const receiptDrift = invoke(f, syncArgs('apply', expectedDigestArgs));
  assert.notEqual(receiptDrift.status, 0);
  assert.match(receiptDrift.stderr, /does not bind|self-digest/iu);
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

  for (const policy of ['always', 'unless-stopped', 'on-failure', 'on-failure:3']) {
    const daemonRestart = invoke(f, [
      'verify', '--manifest', f.manifest, '--repo-root', f.repo
    ], { FAKE_COMPOSE_RESTART: policy });
    assert.notEqual(daemonRestart.status, 0);
    assert.match(daemonRestart.stderr, /must set restart to no/iu);
  }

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

  const publicPostgres = invoke(f, runArgs(f), { FAKE_POSTGRES_HOST_IP: '0.0.0.0' });
  assert.notEqual(publicPostgres.status, 0);
  assert.match(publicPostgres.stderr, /127\.0\.0\.1 lifecycle-broker port/iu);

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
    readFile(path.join(sourceRoot, 'docs/operations-reference.md'), 'utf8'),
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
    assert.ok(compose.includes(`:-${reference}}`), `missing pinned ${reference}`);
  }
  assert.ok(!compose.includes(`image: ${retiredTailscaleRef}`));
  assert.doesNotMatch(compose + productionCompose, /tailscale-operator-console:/u);
  assert.doesNotMatch(compose, /^\s*image:\s+(?:postgres:16-alpine|redis:7-alpine)\s*$/mu);
  assert.match(productionCompose, /build: !reset null/u);
  assert.match(productionCompose, /extra_hosts: !reset \[\]/u);
  assert.equal(productionCompose.match(/pull_policy: never/gu)?.length, 4);
  assert.equal(productionCompose.match(/^\s{4}restart: "no"$/gmu)?.length, 8);
  assert.doesNotMatch(productionCompose, /restart: (?:unless-stopped|always|on-failure)/u);
  for (const limit of ["256m", "384m", "512m", "768m", "1g", "1536m"]) {
    assert.match(productionCompose, new RegExp(`(?:mem_limit|memswap_limit): ${limit}`, "u"));
  }
  for (const quota of ["0.5", "1.0"]) {
    assert.match(productionCompose, new RegExp(`cpus: ${quota.replace(".", "\\.")}`, "u"));
  }
  assert.doesNotMatch(productionCompose, /host\.docker\.internal|host-gateway/u);
  assert.equal(productionCompose.match(/\/var\/run\/docker\.sock/gu)?.length ?? 0, 0);
  assert.equal(productionCompose.match(/\/run\/topomare\/wabp\/lifecycle\.sock/gu)?.length, 3);
  assert.doesNotMatch(compose, /mfa-runtime-config-plans/u);
  assert.doesNotMatch(productionCompose, /mfa-runtime-config-plans/u);
  assert.match(productionCompose, /^\s{2}user: "62003:62003"$/mu);
  assert.doesNotMatch(productionCompose, /WABP_MANAGED_RUNTIME_LAUNCH_MODE: observe-only/u);
  assert.doesNotMatch(productionCompose, /WABP_DOCKER_SOCKET_GID/u);
  assert.match(productionCompose, /WABP_RUNTIME_CONFIG_ROOT: \/runtime-bindings/u);
  assert.match(productionCompose, /WABP_LIFECYCLE_BROKER_SOCKET: \/run\/topomare\/wabp\/lifecycle\.sock/u);
  assert.match(productionCompose, /^\s{4}volumes: !override$/mu);
  assert.match(dockerDocs, /account-run/u);
  assert.match(dockerDocs, /attested release mode/u);
  assert.match(dockerDocs, /Docker socket/u);
  assert.match(example, /ACCOUNT_RUNTIME_HOST_PORT=3220/u);
  assert.match(example, /WABP_RELEASE_IMAGE_MANIFEST/u);
  assert.match(
    example,
    /^TOPOMARE_OPERATOR_CONSOLE_SESSION_URL=http:\/\/topomare-central-api:3200\/v1\/integrations\/operator-console\/session$/mu
  );
  assert.doesNotMatch(compose, /topomare|piwigo/iu, 'the standalone base file carries no deployment integrations');
  assert.equal(
    productionCompose.match(/^\s{2}topomare-browser-control:$/gmu)?.length,
    1,
    'only the top-level external network declaration may use two-space indentation'
  );
  assert.equal(
    productionCompose.match(/^\s{6}topomare-browser-control:$/gmu)?.length,
    1,
    'only operator-console may attach to the Central browser-control network'
  );
  assert.match(
    productionCompose,
    /^ {2}topomare-browser-control:\n {4}name: topomare-browser-control\n {4}external: true$/mu
  );
  assert.match(dockerDocs, /up -d --no-build --pull never/u);
  assert.match(dockerDocs, /external, internal-only `topomare-browser-control` Docker network/u);
  assert.match(readme, /Exact release image boundary/u);
  assert.match(readme, /http:\/\/topomare-central-api:3200/u);
  assert.match(centralAuthDocs, /public gateway must not bypass that broker/u);
});
