#!/usr/bin/env python3
"""Record and enforce the exact container images approved for a WABP release."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import shutil
import stat
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, NoReturn
from urllib.parse import urlsplit

try:
    import fcntl
except ImportError:  # pragma: no cover - production is Linux; tests also run on Windows.
    fcntl = None  # type: ignore[assignment]


SCHEMA_VERSION = 2
MAX_MANIFEST_BYTES = 128 * 1024
MAX_DOTENV_BYTES = 1024 * 1024
MAX_SECURITY_OVERLAY_BYTES = 32 * 1024
MAX_DOCKER_INSPECT_BYTES = 4 * 1024 * 1024
PRODUCTION_SECURITY_OVERLAY = Path("/etc/topomare/wabp/compose.security.yaml")
PRODUCTION_RUNTIME_CONFIG_ROOT = Path("/etc/topomare/wabp/runtime-bindings")
PRODUCTION_BACKUP_ARTIFACT_ROOT = Path("/var/lib/topomare/wabp/backups")
PRODUCTION_BACKUP_RECEIPT_ROOT = Path("/var/lib/topomare/recovery-receipts/wabp")
WEB_VIEWER_UNIT = Path("/etc/systemd/system/topomare-wabp-web-viewer.service")
PRODUCTION_LIFECYCLE_LOCK = Path("/run/topomare/wabp/lifecycle.lock")
PRODUCTION_VALIDATED_DESCRIPTOR_ROOT = Path("/run/topomare/wabp/validated-descriptors")
STAGED_SOURCE_IDENTITY = ".topomare-source.json"
SOURCE_REPOSITORY = "https://github.com/Batestinha/whatsapp-bot-platform"
ACCOUNT_ENV_FILE_RE = re.compile(r"^\.env\.bot-[a-z0-9][a-z0-9_.-]{0,127}$")
ACCOUNT_ID_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?$")
NETWORK_ALIAS_RE = re.compile(r"^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$")
COMPOSE_INTERPOLATION_RE = re.compile(
    r"\$\{([A-Za-z_][A-Za-z0-9_]*)(?::[-+?][^}]*)?\}"
)
IMAGE_ID_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
SOURCE_COMMIT_RE = re.compile(r"^(?:[0-9a-f]{40}|[0-9a-f]{64})$")
EXTERNAL_RECEIPT_COMMIT_RE = re.compile(r"^[0-9a-f]{40}$")
EXTERNAL_RECEIPT_RELEASE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$")
EXTERNAL_RECEIPT_VERSION_RE = re.compile(
    r"^[1-9][0-9]*\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$"
)
EXTERNAL_RECEIPT_TIMESTAMP_RE = re.compile(
    r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$"
)
BARE_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
MFA_LOGIN_PATH = "/v1/whatsapp/topomare-login-otp"
MFA_PASSWORD_RECOVERY_PATH = "/v1/whatsapp/topomare-password-recovery-otp"
MFA_DELIVERY_ORIGINS = (
    "https://mfa-delivery.internal.topomare.de",
    "https://mfa-delivery.internal.topomare.de:8443",
)
MFA_RUNTIME_CONFIG_PLAN_ROOT = Path(
    "/app/backups/topomare-mfa-runtime-config"
)
MFA_RUNTIME_CONFIG_PLAN_HOST_ROOT = Path(
    "/srv/topomare-private/wabp/mfa-runtime-config-plans"
)
MFA_RUNTIME_CONFIG_PLAN_NAME_RE = re.compile(
    r"^[A-Za-z0-9][A-Za-z0-9._-]{2,127}\.json$"
)
MFA_RUNTIME_RECEIPT_PRODUCTION_ROOT = Path("/srv/topomare-private/wabp")
# Crew failover (USER 12-07): the host's crew relay holds the attested loopback port and forwards to the crew's
# senders on their own ports. A sender may leave 3220 only when this root-owned file lists it for login codes.
MFA_LOOPBACK_PORT = "3220"
CREW_RELAY_CONFIG_PRODUCTION_FILE = Path("/etc/topomare/wabp/crew-relay.json")
CREW_RELAY_LOGIN_CODES_ROLE = "login-codes"
MFA_RUNTIME_RECEIPT_NAME_RE = re.compile(
    r"^mfa-sender-runtime-release(?:[A-Za-z0-9._-]*)\.json$"
)
TOPOMARE_MFA_RUNTIME_DEPLOYMENT_KEYS = (
    "TOPOMARE_MFA_WHATSAPP_CONFIG_GID",
    "TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_HOST_FILE",
    "TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_HOST_FILE",
    "TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE",
    "TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE",
    "TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE",
    "TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE",
    "TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT",
    "TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT",
    "TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS",
    "TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS",
)
PIWIGO_GALLERY_BOUNDARY_PATH = Path(
    "src/platform/integrations/piwigoGalleryCallback/contracts/upload-only-boundary.v1.json"
)
REGISTRY_DIGEST_RE = re.compile(
    r"^[a-z0-9.-]+(?::[0-9]+)?/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$"
)
DOTENV_ASSIGNMENT_RE = re.compile(
    r"(?m)^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*="
)

MODES = ("local-rehearsal", "production")
COMPOSE_PROJECT_NAME = "whatsapp-bot-platform"
COMPOSE_FILES = ("docker-compose.yml", "docker-compose.production.yml")
ACCOUNT_BASE_COMPOSE_FILES = (*COMPOSE_FILES, "docker-compose.external-infra.yml")
WORKSPACE_CONNECTOR_COMPOSE_FILE = "docker-compose.workspace-connector.yml"
MFA_COMPOSE_FILE = "docker-compose.topomare-mfa.yml"
ACCOUNT_COMPOSE_FILES = (*ACCOUNT_BASE_COMPOSE_FILES, WORKSPACE_CONNECTOR_COMPOSE_FILE, MFA_COMPOSE_FILE)
COMPOSE_PROFILES = ("tools", "account-runtime", "worker", "backup", "whatsapp-web-runtime")
COMPOSE_SERVICES = {
    "postgres",
    "redis",
    "migrate",
    "bot",
    "operator-console",
    "whatsapp-web-runtime",
    "worker",
    "backup",
}
PROFILE_SERVICES = {
    "migrate": "tools",
    "bot": "account-runtime",
    "worker": "worker",
    "backup": "backup",
}

APPLICATION_IMAGE_SPECS = (
    ("application", "WABP_APPLICATION_IMAGE", ("migrate", "bot", "worker", "backup")),
    ("operatorConsole", "WABP_OPERATOR_CONSOLE_IMAGE", ("operator-console", "whatsapp-web-runtime")),
)
EXTERNAL_IMAGE_SPECS = (
    (
        "postgres",
        "postgres",
        "docker.io/library/postgres@sha256:cf78e76683b9ca8c5733cbbdce6c9262b45b6767934dd0a95e671f9a0fc20685",
    ),
    (
        "redis",
        "redis",
        "docker.io/library/redis@sha256:e7723ff73d963f5cc6d9c4643ea3d989527a402a319239054e9472a7fb9219a2",
    ),
)

WABP_VOLUME_NAMES = {
    "topomare-waap-postgres-v1",
    "topomare-waap-redis-v1",
    "topomare-waap-whatsapp-auth-v1",
    "topomare-waap-operator-console-whatsapp-web-v1",
    "topomare-waap-media-v1",
    "topomare-waap-plugin-installations-v1",
    "topomare-waap-plugin-databases-v1",
    "topomare-waap-logs-v1",
    "topomare-waap-tmp-v1",
    "topomare-waap-backups-v1",
    "topomare-waap-piwigo-config-v1",
    "topomare-waap-runtime-config-v1",
}

TOP_LEVEL_KEYS = {
    "schemaVersion",
    "mode",
    "sourceCommit",
    "compose",
    "images",
    "externalImages",
    "integrity",
}
COMPOSE_KEYS = {
    "files",
    "fileSha256s",
    "modelSha256",
    "profiles",
    "projectName",
    "services",
}
APPLICATION_IMAGE_KEYS = {
    "environmentVariable",
    "configuredRef",
    "imageId",
    "services",
}
EXTERNAL_IMAGE_KEYS = {"service", "configuredRef", "imageId"}
INTEGRITY_KEYS = {"algorithm", "payloadSha256"}
PAYLOAD_KEYS = (
    "schemaVersion",
    "mode",
    "sourceCommit",
    "compose",
    "images",
    "externalImages",
)
RELEASE_IMAGE_ENVIRONMENT_VARIABLES = {
    environment_variable for _, environment_variable, _ in APPLICATION_IMAGE_SPECS
} | {"WABP_POSTGRES_IMAGE", "WABP_REDIS_IMAGE"}
RELEASE_RUNTIME_CONTROL_VARIABLES = {
    "WABP_MANAGED_RUNTIME_LAUNCH_MODE",
    "WABP_RELEASE_MODE",
    "WABP_RELEASE_SOURCE_COMMIT",
    "WABP_COORDINATED_RELEASE_DIGEST",
}
ACCOUNT_LAUNCH_OWNED_ENVIRONMENT_VARIABLES = {
    "BOT_ENV_FILE",
    "COMPOSE_PROJECT_NAME",
    "RUNTIME_BINDING_ID",
    "WHATSAPP_ACCOUNT_ID",
    "WHATSAPP_SESSION_ID",
}
RUNTIME_MANIFEST_DIGEST_PLACEHOLDER = f"sha256:{'0' * 64}"
# A console release (docs/operator-console-release.md) replaces only the operator console's image, apart from the
# release manifest. The host selects it in the runtime environment, which its stack unit and console-run both read.
# Every recorded or verified model, and so every account receipt, describes the manifest's own console image.
CONSOLE_RELEASE_IMAGE_VARIABLE = "WABP_CONSOLE_RELEASE_IMAGE"
CONSOLE_RELEASE_REVISION_VARIABLE = "WABP_CONSOLE_RELEASE_REVISION"
CONSOLE_RELEASE_VARIABLES = (CONSOLE_RELEASE_IMAGE_VARIABLE, CONSOLE_RELEASE_REVISION_VARIABLE)
CONSOLE_RELEASE_REVISION_RE = re.compile(r"^[0-9a-f]{40}$")
# The release's own Compose files name only release-manifest images (the host's release authority requires it). A
# selected console release's image comes from this file, which only a verified selection adds.
CONSOLE_RELEASE_COMPOSE_FILE = "docker-compose.console-release.yml"
ALLOWED_NONCONTROL_COMPOSE_VARIABLES = {"COMPOSE_INFRA_MODE"}
DENIED_DOCKER_VARIABLES = {
    "DOCKER_API_VERSION",
    "DOCKER_CERT_PATH",
    "DOCKER_CLI_PLUGIN_EXTRA_DIRS",
    "DOCKER_CONFIG",
    "DOCKER_CONTEXT",
    "DOCKER_DEFAULT_PLATFORM",
    "DOCKER_HOST",
    "DOCKER_TLS_VERIFY",
}
FORBIDDEN_HOST_DEPENDENCY_NAMES = {
    "gateway.docker.internal",
    "host.containers.internal",
    "host.docker.internal",
    "localhost",
}
CONTAINER_DEPENDENCY_ENVIRONMENT_VARIABLES = {
    "APP_BASE_URL",
    "DATABASE_URL",
    "REDIS_URL",
    "TOPOMARE_OPERATOR_CONSOLE_SESSION_URL",
}


class ManifestError(RuntimeError):
    pass


def fail(message: str) -> NoReturn:
    raise ManifestError(message)


def resolved_command(
    args: list[str], environment: dict[str, str] | None = None
) -> list[str]:
    search_path = (environment or os.environ).get("PATH")
    executable = shutil.which(args[0], path=search_path)
    if executable is None:
        fail(f"Could not resolve required executable {args[0]!r} on the fixed PATH.")
    return [executable, *args[1:]]


def run_checked(
    args: list[str],
    cwd: Path | None = None,
    environment: dict[str, str] | None = None,
) -> str:
    try:
        completed = subprocess.run(
            resolved_command(args, environment),
            cwd=cwd,
            env=environment,
            text=True,
            capture_output=True,
            check=False,
        )
    except OSError as error:
        fail(f"Could not execute {args[0]!r}: {error}")
    if completed.returncode != 0:
        detail = (completed.stderr or completed.stdout).strip()
        fail(
            f"Command failed ({' '.join(args)}): "
            f"{detail or f'exit {completed.returncode}'}"
        )
    return completed.stdout.strip()


def staged_source_identity(repo_root: Path) -> dict[str, str]:
    identity_path = repo_root / STAGED_SOURCE_IDENTITY
    try:
        root_metadata = repo_root.stat()
        metadata = identity_path.lstat()
        raw = identity_path.read_bytes()
    except OSError as error:
        fail(f"Cannot inspect staged source identity {identity_path}: {error}")
    if (
        not stat.S_ISDIR(root_metadata.st_mode)
        or root_metadata.st_mode & 0o022
        or stat.S_ISLNK(metadata.st_mode)
        or not stat.S_ISREG(metadata.st_mode)
        or metadata.st_nlink != 1
        or metadata.st_mode & 0o022
        or len(raw) > 4096
        or (os.name != "nt" and (root_metadata.st_uid != 0 or metadata.st_uid != 0))
    ):
        fail("Staged source identity or immutable release root has unsafe metadata.")
    try:
        value = json.loads(raw, object_pairs_hook=reject_duplicate_keys)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        fail(f"Staged source identity is invalid JSON: {error}")
    expected_keys = {
        "schemaVersion", "service", "repository", "commit", "tree",
    }
    if not isinstance(value, dict) or set(value) != expected_keys:
        fail("Staged source identity has unexpected fields.")
    if (
        value["schemaVersion"] != "topomare.staged-source.v1"
        or value["service"] != "wabp"
        or value["repository"] != SOURCE_REPOSITORY
        or not SOURCE_COMMIT_RE.fullmatch(value["commit"] or "")
        or not SOURCE_COMMIT_RE.fullmatch(value["tree"] or "")
        or raw != canonical_json_bytes(value) + b"\n"
    ):
        fail("Staged source identity does not match the coordinated release contract.")
    if os.name != "nt":
        expected_root = Path("/opt/topomare/wabp/releases") / value["commit"]
        if repo_root.resolve() != expected_root:
            fail("Staged WABP source is outside its immutable release directory.")
    return value


def git_head(repo_root: Path) -> str:
    if not (repo_root / ".git").exists():
        return staged_source_identity(repo_root)["commit"]
    head = run_checked(["git", "rev-parse", "--verify", "HEAD"], cwd=repo_root)
    if not SOURCE_COMMIT_RE.fullmatch(head):
        fail(f"Git returned an invalid source commit: {head!r}")
    return head


def require_clean_checkout(repo_root: Path) -> None:
    if not (repo_root / ".git").exists():
        staged_source_identity(repo_root)
        return
    dirty = run_checked(
        ["git", "status", "--porcelain", "--untracked-files=normal"],
        cwd=repo_root,
    )
    if dirty:
        fail(
            "The source checkout is dirty; commit or remove every change before "
            "recording or launching a release."
        )


def image_id_for(reference: str) -> str:
    image_id = run_checked(
        ["docker", "image", "inspect", "--format", "{{.Id}}", reference]
    )
    if not IMAGE_ID_RE.fullmatch(image_id):
        fail(f"Docker returned an invalid image ID for {reference!r}: {image_id!r}")
    return image_id


def validate_application_reference(reference: Any, mode: str, component: str) -> str:
    if not isinstance(reference, str):
        fail(f"images.{component}.configuredRef must be a string.")
    is_registry_digest = REGISTRY_DIGEST_RE.fullmatch(reference) is not None
    is_local_id = IMAGE_ID_RE.fullmatch(reference) is not None
    if mode == "production" and not is_registry_digest:
        fail(
            f"images.{component}.configuredRef must be a fully qualified "
            "registry/repository@sha256 digest reference in production mode."
        )
    if mode == "local-rehearsal" and not (is_registry_digest or is_local_id):
        fail(
            f"images.{component}.configuredRef must be a registry digest or exact "
            "sha256 image ID in local-rehearsal mode."
        )
    return reference


def canonical_json_bytes(value: Any) -> bytes:
    return json.dumps(
        value,
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")


def sha256_digest(value: bytes) -> str:
    return f"sha256:{hashlib.sha256(value).hexdigest()}"


def canonical_manifest_bytes(manifest: dict[str, Any]) -> bytes:
    return (
        json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    ).encode("utf-8")


def reject_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    value: dict[str, Any] = {}
    for key, item in pairs:
        if key in value:
            fail(f"JSON contains duplicate key {key!r}.")
        value[key] = item
    return value


def load_manifest(path: Path) -> tuple[dict[str, Any], bytes]:
    try:
        metadata = path.lstat()
    except OSError as error:
        fail(f"Cannot inspect manifest {path}: {error}")
    if stat.S_ISLNK(metadata.st_mode) or not stat.S_ISREG(metadata.st_mode):
        fail(f"Manifest must be a regular, non-symlink file: {path}")
    if metadata.st_mode & 0o022:
        fail(f"Manifest must not be group- or world-writable: {path}")
    if metadata.st_size > MAX_MANIFEST_BYTES:
        fail(f"Manifest exceeds the {MAX_MANIFEST_BYTES}-byte safety limit: {path}")
    try:
        raw = path.read_bytes()
        manifest = json.loads(
            raw.decode("utf-8"), object_pairs_hook=reject_duplicate_keys
        )
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        fail(f"Cannot read canonical UTF-8 JSON manifest {path}: {error}")
    if not isinstance(manifest, dict):
        fail("Manifest root must be a JSON object.")
    if raw != canonical_manifest_bytes(manifest):
        fail("Manifest bytes are not in the required canonical JSON format.")
    return manifest, raw


def piwigo_gallery_upload_boundary_evidence(repo_root: Path) -> dict[str, str]:
    boundary, _boundary_bytes = load_manifest(repo_root / PIWIGO_GALLERY_BOUNDARY_PATH)
    expected_top_level = {
        "allowedCapabilities",
        "boundaryPurpose",
        "commands",
        "contractId",
        "credentialAuthority",
        "forbiddenEndUserCapabilities",
        "inboundPiwigoCallback",
        "legacyRuntime",
        "outboundPiwigoApi",
        "permissions",
        "pluginId",
        "schemaVersion",
    }
    if set(boundary) != expected_top_level:
        fail("Piwigo Gallery boundary has an unexpected top-level shape.")
    expected_values: dict[str, Any] = {
        "allowedCapabilities": [
            "integration-status",
            "media-type-discovery",
            "subject-bound-gallery-authorization",
            "upload-context-resolution",
            "media-upload",
            "upload-derived-announcement-media-download",
            "upload-observation",
        ],
        "boundaryPurpose": "authorized-gallery-upload-workflow-only",
        "commands": [
            "/gallery status",
            "/gallery configure",
            "/gallery upload",
        ],
        "contractId": "topomare.wabp-piwigo-gallery-upload-only.v1",
        "credentialAuthority": "topomare-central-identity",
        "forbiddenEndUserCapabilities": [
            "account-linking",
            "authentication",
            "credential-migration",
            "credential-validation",
            "login",
            "one-time-password",
            "password",
            "password-reset",
            "registration",
        ],
        "inboundPiwigoCallback": {
            "action": "piwigo.albumUploadObserved",
            "authorization": "topomare-oidc-service-bearer",
            "httpMethod": "POST",
            "path": "/integrations/piwigo/album-upload-observed",
        },
        "legacyRuntime": {
            "accountLinking": "forbidden",
            "credentialVerification": "forbidden",
            "oneTimePasswords": "forbidden",
            "registration": "forbidden",
            "requiredRemovalMigration": "011_topomare_subject_cutover.sql",
            "state": "subject-bound-only",
        },
        "outboundPiwigoApi": {
            "authorization": {
                "endUserCredentialDelegation": False,
                "kind": "topomare-oidc-client-credentials-bearer",
            },
            "format": "json",
            "httpMethod": "POST",
            "methods": [
                "topomare.gallery.integrationStatus",
                "topomare.gallery.acceptedMediaTypes",
                "topomare.gallery.peopleForSubject",
                "topomare.gallery.resolveUploadForSubject",
                "topomare.gallery.uploadForSubject",
                "topomare.gallery.downloadAnnouncementMedia",
            ],
            "path": "/ws.php",
        },
        "permissions": [
            "piwigo-gallery.configure",
            "piwigo-gallery.upload",
        ],
        "pluginId": "official.piwigo-gallery",
        "schemaVersion": 1,
    }
    if boundary != expected_values:
        fail("Piwigo Gallery boundary differs from the reviewed upload-only contract.")
    return {
        "contractId": boundary["contractId"],
        "sha256": hashlib.sha256(canonical_json_bytes(boundary)).hexdigest(),
    }


def validate_sha256_field(value: Any, label: str) -> str:
    if not isinstance(value, str) or not IMAGE_ID_RE.fullmatch(value):
        fail(f"{label} must be a lowercase sha256:<64-hex> digest.")
    return value


def validate_compose_manifest(compose: Any) -> dict[str, Any]:
    if not isinstance(compose, dict) or set(compose) != COMPOSE_KEYS:
        fail(f"compose must contain exactly these keys: {sorted(COMPOSE_KEYS)}")
    if compose["files"] != list(COMPOSE_FILES):
        fail(f"compose.files must be exactly {list(COMPOSE_FILES)!r}.")
    if compose["projectName"] != COMPOSE_PROJECT_NAME:
        fail(f"compose.projectName must be {COMPOSE_PROJECT_NAME!r}.")
    if compose["profiles"] != list(COMPOSE_PROFILES):
        fail(f"compose.profiles must be exactly {list(COMPOSE_PROFILES)!r}.")
    if compose["services"] != sorted(COMPOSE_SERVICES):
        fail("compose.services does not match the reviewed canonical service set.")
    file_digests = compose["fileSha256s"]
    if not isinstance(file_digests, dict) or set(file_digests) != set(COMPOSE_FILES):
        fail(
            "compose.fileSha256s must contain exactly the canonical production "
            "Compose files."
        )
    for file_name in COMPOSE_FILES:
        validate_sha256_field(
            file_digests[file_name], f"compose.fileSha256s.{file_name}"
        )
    validate_sha256_field(compose["modelSha256"], "compose.modelSha256")
    return compose


def validate_manifest(
    manifest: dict[str, Any], required_mode: str | None
) -> dict[str, Any]:
    if set(manifest) != TOP_LEVEL_KEYS:
        fail(
            "Manifest must contain exactly these top-level keys: "
            f"{sorted(TOP_LEVEL_KEYS)}"
        )
    if manifest["schemaVersion"] != SCHEMA_VERSION:
        fail(
            f"Unsupported schemaVersion {manifest['schemaVersion']!r}; "
            f"expected {SCHEMA_VERSION}."
        )

    mode = manifest["mode"]
    if mode not in MODES:
        fail(f"Manifest mode must be one of {MODES}.")
    if required_mode is not None and mode != required_mode:
        fail(f"Manifest mode is {mode!r}, but {required_mode!r} was required.")

    source_commit = manifest["sourceCommit"]
    if not isinstance(source_commit, str) or not SOURCE_COMMIT_RE.fullmatch(
        source_commit
    ):
        fail("sourceCommit must be a lowercase 40- or 64-hex Git object ID.")

    validate_compose_manifest(manifest["compose"])

    images = manifest["images"]
    expected_components = {
        component for component, _, _ in APPLICATION_IMAGE_SPECS
    }
    if not isinstance(images, dict) or set(images) != expected_components:
        fail(f"images must contain exactly these components: {sorted(expected_components)}")
    for component, environment_variable, service_names in APPLICATION_IMAGE_SPECS:
        entry = images[component]
        if not isinstance(entry, dict) or set(entry) != APPLICATION_IMAGE_KEYS:
            fail(
                f"images.{component} must contain exactly these keys: "
                f"{sorted(APPLICATION_IMAGE_KEYS)}"
            )
        if entry["environmentVariable"] != environment_variable:
            fail(
                f"images.{component}.environmentVariable must be "
                f"{environment_variable!r}."
            )
        if entry["services"] != list(service_names):
            fail(
                f"images.{component}.services must be exactly "
                f"{list(service_names)!r}."
            )
        validate_application_reference(entry["configuredRef"], mode, component)
        validate_sha256_field(entry["imageId"], f"images.{component}.imageId")

    external_images = manifest["externalImages"]
    expected_external = {
        component for component, _, _ in EXTERNAL_IMAGE_SPECS
    }
    if not isinstance(external_images, dict) or set(external_images) != expected_external:
        fail(
            "externalImages must contain exactly these components: "
            f"{sorted(expected_external)}"
        )
    for component, service_name, reference in EXTERNAL_IMAGE_SPECS:
        entry = external_images[component]
        if not isinstance(entry, dict) or set(entry) != EXTERNAL_IMAGE_KEYS:
            fail(
                f"externalImages.{component} must contain exactly these keys: "
                f"{sorted(EXTERNAL_IMAGE_KEYS)}"
            )
        if entry["service"] != service_name:
            fail(f"externalImages.{component}.service must be {service_name!r}.")
        if entry["configuredRef"] != reference:
            fail(
                f"externalImages.{component}.configuredRef is not the reviewed "
                "digest-only reference."
            )
        validate_sha256_field(
            entry["imageId"], f"externalImages.{component}.imageId"
        )

    integrity = manifest["integrity"]
    if not isinstance(integrity, dict) or set(integrity) != INTEGRITY_KEYS:
        fail(f"integrity must contain exactly these keys: {sorted(INTEGRITY_KEYS)}")
    if integrity["algorithm"] != "sha256":
        fail("integrity.algorithm must be 'sha256'.")
    recorded_digest = validate_sha256_field(
        integrity["payloadSha256"], "integrity.payloadSha256"
    )
    payload = {key: manifest[key] for key in PAYLOAD_KEYS}
    expected_digest = sha256_digest(canonical_json_bytes(payload))
    if recorded_digest != expected_digest:
        fail(
            f"Manifest integrity mismatch: recorded {recorded_digest!r}, "
            f"expected {expected_digest!r}."
        )
    return payload


def validate_expected_manifest_digest(value: str | None) -> str | None:
    if value is None:
        return None
    return validate_sha256_field(value, "The detached manifest digest")


def canonical_compose_path(repo_root: Path, file_name: str) -> Path:
    if file_name not in ACCOUNT_COMPOSE_FILES:
        fail(f"Unsupported canonical Compose file {file_name!r}.")
    compose_path = repo_root / file_name
    try:
        metadata = compose_path.lstat()
    except OSError as error:
        fail(f"Cannot inspect canonical Compose file {compose_path}: {error}")
    if stat.S_ISLNK(metadata.st_mode) or not stat.S_ISREG(metadata.st_mode):
        fail(f"Canonical Compose file must be a regular non-symlink: {compose_path}")
    return compose_path


def compose_file_digests(repo_root: Path) -> dict[str, str]:
    digests: dict[str, str] = {}
    for file_name in COMPOSE_FILES:
        try:
            raw = canonical_compose_path(repo_root, file_name).read_bytes()
        except OSError as error:
            fail(f"Cannot read canonical Compose file {file_name}: {error}")
        digests[file_name] = sha256_digest(raw)
    return digests


def release_override_reason(name: str) -> str | None:
    # Production still emits signed legacy keys. Standalone aliases must not shadow those values.
    if name.startswith("WAAP_"):
        canonical = "WABP_" + name[len("WAAP_"):]
        if canonical == "WABP_RELEASE_IMAGE_MANIFEST_SHA256":
            return "release manifest digest"
        name = canonical
    if name in RELEASE_IMAGE_ENVIRONMENT_VARIABLES:
        return "release image reference"
    if name in RELEASE_RUNTIME_CONTROL_VARIABLES:
        return "release runtime control"
    if name in DENIED_DOCKER_VARIABLES:
        return "Docker release-semantics control"
    if name.startswith("COMPOSE_") and name not in ALLOWED_NONCONTROL_COMPOSE_VARIABLES:
        return "Compose control"
    return None


def reject_override_channels(repo_root: Path, environment: dict[str, str]) -> None:
    for name in environment:
        reason = release_override_reason(name)
        if reason is not None:
            fail(f"Release environment may not set {reason} variable {name}.")

    dotenv_path = repo_root / ".env"
    if not dotenv_path.exists():
        return
    try:
        metadata = dotenv_path.lstat()
        raw = dotenv_path.read_bytes()
    except OSError as error:
        fail(f"Cannot inspect release .env file {dotenv_path}: {error}")
    if stat.S_ISLNK(metadata.st_mode) or not stat.S_ISREG(metadata.st_mode):
        fail(f"Release .env must be a regular non-symlink file: {dotenv_path}")
    if len(raw) > MAX_DOTENV_BYTES:
        fail(f"Release .env exceeds the {MAX_DOTENV_BYTES}-byte safety limit.")
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as error:
        fail(f"Release .env is not UTF-8: {error}")
    for match in DOTENV_ASSIGNMENT_RE.finditer(text):
        name = match.group(1)
        reason = release_override_reason(name)
        if reason is not None:
            fail(f"Release .env may not define {reason} variable {name}.")


def release_environment(
    repo_root: Path,
    images: dict[str, Any],
    mode: str,
    source_commit: str,
) -> dict[str, str]:
    environment = os.environ.copy()
    reject_override_channels(repo_root, environment)
    # Only console-run and run apply a console release, after checking it (select_console_release).
    for name in CONSOLE_RELEASE_VARIABLES:
        environment.pop(name, None)
    for component, environment_variable, _ in APPLICATION_IMAGE_SPECS:
        environment[environment_variable] = images[component]["configuredRef"]
    environment["WABP_POSTGRES_IMAGE"] = EXTERNAL_IMAGE_SPECS[0][2]
    environment["WABP_REDIS_IMAGE"] = EXTERNAL_IMAGE_SPECS[1][2]
    environment["WABP_MANAGED_RUNTIME_LAUNCH_MODE"] = "release"
    environment["WABP_RELEASE_MODE"] = mode
    environment["WABP_RELEASE_SOURCE_COMMIT"] = source_commit
    # The exact detached digest is only available after the manifest has been
    # written. Normalize this reviewed slot while hashing the Compose model;
    # run_command replaces it with the verified exact digest before launch.
    environment["WABP_RELEASE_IMAGE_MANIFEST_SHA256"] = (
        RUNTIME_MANIFEST_DIGEST_PLACEHOLDER
    )
    environment["WABP_COORDINATED_RELEASE_DIGEST"] = (
        RUNTIME_MANIFEST_DIGEST_PLACEHOLDER
    )
    return environment


def canonical_compose_argv(
    repo_root: Path,
    profiles: list[str],
    services: list[str],
    subcommand: list[str],
    security_overlay: Path | None = None,
    console_release: bool = False,
) -> list[str]:
    command = [
        "docker",
        "compose",
    ]
    for file_name in COMPOSE_FILES:
        command.extend(
            ["--file", str(canonical_compose_path(repo_root, file_name))]
        )
    if console_release:
        command.extend(["--file", str(console_release_compose_path(repo_root))])
    if security_overlay is not None:
        command.extend(["--file", str(security_overlay)])
    command.extend(["--project-name", COMPOSE_PROJECT_NAME])
    for profile in profiles:
        command.extend(["--profile", profile])
    command.extend(subcommand)
    command.extend(services)
    return command


def console_release_compose_path(repo_root: Path) -> Path:
    compose_path = repo_root / CONSOLE_RELEASE_COMPOSE_FILE
    try:
        metadata = compose_path.lstat()
    except OSError:
        fail(f"This release's Compose files do not support a console release ({CONSOLE_RELEASE_COMPOSE_FILE}).")
    if stat.S_ISLNK(metadata.st_mode) or not stat.S_ISREG(metadata.st_mode):
        fail(f"Console release Compose file must be a regular non-symlink: {compose_path}")
    return compose_path


def strict_account_env_path(env_root: Path, value: Path) -> Path:
    if value.is_absolute() or value.parent != Path("."):
        fail("Account runtime env file must be a runtime-root relative file name.")
    if ACCOUNT_ENV_FILE_RE.fullmatch(value.name) is None:
        fail("Account runtime env file must match .env.bot-<safe-id>.")
    path_value = env_root / value.name
    try:
        metadata = path_value.lstat()
    except OSError as error:
        fail(f"Cannot inspect account runtime env file {path_value}: {error}")
    if stat.S_ISLNK(metadata.st_mode) or not stat.S_ISREG(metadata.st_mode):
        fail(f"Account runtime env file must be a regular non-symlink: {path_value}")
    if metadata.st_mode & 0o022:
        fail(f"Account runtime env file must not be group- or world-writable: {path_value}")
    if metadata.st_size > MAX_DOTENV_BYTES:
        fail(f"Account runtime env file exceeds {MAX_DOTENV_BYTES} bytes: {path_value}")
    return path_value


def parse_account_env(path_value: Path) -> dict[str, str]:
    try:
        text = path_value.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as error:
        fail(f"Cannot read UTF-8 account runtime env file {path_value}: {error}")
    return parse_account_env_text(text, str(path_value))


def parse_account_env_text(text: str, label: str) -> dict[str, str]:
    values: dict[str, str] = {}
    assignment = re.compile(r"^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$")
    for line_number, line in enumerate(text.splitlines(), start=1):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        match = assignment.fullmatch(line)
        if match is None:
            fail(
                f"Account runtime env file {label}:{line_number} "
                "must contain one literal KEY=VALUE assignment."
            )
        name, raw_value = match.groups()
        if name in values:
            fail(f"Account runtime env file contains duplicate key {name}.")
        if raw_value.startswith('"'):
            try:
                decoded = json.loads(raw_value)
            except json.JSONDecodeError as error:
                fail(f"Account runtime env value {name} is not valid JSON quoting: {error}")
            if not isinstance(decoded, str):
                fail(f"Account runtime env value {name} must decode to a string.")
            value = decoded
        elif raw_value.startswith("'"):
            if len(raw_value) < 2 or not raw_value.endswith("'"):
                fail(f"Account runtime env value {name} has unmatched single quotes.")
            value = raw_value[1:-1]
        else:
            value = raw_value
        if any(character in value for character in ("`", "$")) or any(
            ord(character) < 32 for character in value
        ):
            fail(f"Account runtime env value {name} must be literal and non-interpolating.")
        reason = release_override_reason(name)
        if reason is not None:
            fail(f"Account runtime env file may not define {reason} variable {name}.")
        values[name] = value
    return values


def read_stable_private_runtime_descriptor(
    path_value: Path,
    expected_owner_uid: int | None = None,
    host_runtime_environment: bool = False,
) -> dict[str, str]:
    if host_runtime_environment and (
        path_value != Path("/etc/topomare/wabp/runtime.env")
        or expected_owner_uid != 0
    ):
        fail("Host runtime environment must be the canonical root-owned file.")
    raw_path = str(path_value)
    if not path_value.is_absolute() or os.path.normpath(raw_path) != raw_path:
        fail("WABP operator runtime descriptor must use one exact absolute path.")
    descriptor: int | None = None
    try:
        path_metadata = path_value.lstat()
        descriptor = os.open(
            path_value,
            os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0),
        )
        before = os.fstat(descriptor)
        if (
            before.st_dev != path_metadata.st_dev
            or before.st_ino != path_metadata.st_ino
            or not stat.S_ISREG(before.st_mode)
            or before.st_nlink != 1
            or stat.S_IMODE(before.st_mode) != 0o600
            or (
                expected_owner_uid is not None
                and before.st_uid != expected_owner_uid
            )
            or not 1 <= before.st_size <= MAX_DOTENV_BYTES
        ):
            fail("WABP operator runtime descriptor is not a private mode-0600 regular file.")
        chunks: list[bytes] = []
        remaining = MAX_DOTENV_BYTES + 1
        while remaining > 0:
            chunk = os.read(descriptor, remaining)
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        raw = b"".join(chunks)
        after = os.fstat(descriptor)
        if (
            len(raw) != before.st_size
            or after.st_dev != before.st_dev
            or after.st_ino != before.st_ino
            or after.st_size != before.st_size
            or after.st_mtime_ns != before.st_mtime_ns
            or after.st_ctime_ns != before.st_ctime_ns
        ):
            fail("WABP operator runtime descriptor changed while it was being read.")
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            fail("WABP operator runtime descriptor is not valid UTF-8.")
        if host_runtime_environment:
            # Match the existing coordinated manifest recorder: runtime values
            # are shared, but Compose control channels never enter the child.
            text = "\n".join(
                line for line in text.splitlines()
                if not (line.split("=", 1)[0].strip().startswith("COMPOSE_")
                        and line.split("=", 1)[0].strip() != "COMPOSE_INFRA_MODE")
            )
        return parse_account_env_text(text, str(path_value))
    except OSError as error:
        fail(f"Cannot read WABP operator runtime descriptor {path_value}: {error}")
    finally:
        if descriptor is not None:
            os.close(descriptor)


def required_account_value(values: dict[str, str], name: str) -> str:
    value = values.get(name, "").strip()
    if not value:
        fail(f"Account runtime env file must define non-empty {name}.")
    return value


def validate_account_env(values: dict[str, str]) -> tuple[str, str, str, str]:
    if values.get("COMPOSE_INFRA_MODE", "").strip() != "external":
        fail("Release-managed named account runtimes require COMPOSE_INFRA_MODE=external.")
    session_id = required_account_value(values, "WHATSAPP_SESSION_ID")
    binding_id = required_account_value(values, "RUNTIME_BINDING_ID")
    account_id = required_account_value(values, "WHATSAPP_ACCOUNT_ID")
    for name, value in (
        ("WHATSAPP_SESSION_ID", session_id),
        ("RUNTIME_BINDING_ID", binding_id),
        ("WHATSAPP_ACCOUNT_ID", account_id),
    ):
        if ACCOUNT_ID_RE.fullmatch(value) is None:
            fail(f"Account runtime {name} must contain only letters, digits, dot, underscore, or hyphen.")

    safe_binding = re.sub(r"[^a-z0-9_-]+", "-", binding_id.strip().lower()).strip("-")
    if not safe_binding:
        fail("RUNTIME_BINDING_ID does not produce a safe Compose project component.")
    project_name = f"wa-bot-{safe_binding}"

    network_alias = required_account_value(values, "WABP_BOT_NETWORK_ALIAS").lower()
    if NETWORK_ALIAS_RE.fullmatch(network_alias) is None:
        fail("WABP_BOT_NETWORK_ALIAS must be a safe lowercase container-network alias.")
    app_base_url = required_account_value(values, "APP_BASE_URL")
    try:
        app_url = urlsplit(app_base_url)
    except ValueError as error:
        fail(f"APP_BASE_URL is invalid: {error}")
    if app_url.scheme != "http" or app_url.hostname != network_alias:
        fail("APP_BASE_URL must use http and the exact WABP_BOT_NETWORK_ALIAS hostname.")
    if app_url.path not in ("", "/") or app_url.query or app_url.fragment or app_url.username:
        fail("APP_BASE_URL must be an origin with no credentials, path, query, or fragment.")

    for name in ("APP_PORT", "ACCOUNT_RUNTIME_HOST_PORT"):
        raw_port = required_account_value(values, name)
        try:
            port = int(raw_port, 10)
        except ValueError:
            fail(f"{name} must be an integer TCP port.")
        if not 1 <= port <= 65535:
            fail(f"{name} must be between 1 and 65535.")
    app_port = int(values["APP_PORT"], 10)
    try:
        app_url_port = app_url.port
    except ValueError as error:
        fail(f"APP_BASE_URL has an invalid port: {error}")
    if app_url_port not in (None, app_port):
        fail("APP_BASE_URL port must match APP_PORT when explicitly present.")

    for name in ("DATABASE_URL", "REDIS_URL"):
        reject_host_dependency_url(name, required_account_value(values, name), "bot")
    return project_name, session_id, binding_id, account_id


def account_compose_environment(
    repo_root: Path,
    base_environment: dict[str, str],
    account_values: dict[str, str],
) -> dict[str, str]:
    environment = base_environment.copy()
    # Drop host sender settings even when this account does not select its overlay.
    interpolation_names: set[str] = set(TOPOMARE_MFA_RUNTIME_DEPLOYMENT_KEYS)
    for file_name in account_compose_files(account_values):
        try:
            source = canonical_compose_path(repo_root, file_name).read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as error:
            fail(f"Cannot read canonical Compose file {file_name}: {error}")
        interpolation_names.update(COMPOSE_INTERPOLATION_RE.findall(source))
    release_values = {
        name: environment[name]
        for name in RELEASE_IMAGE_ENVIRONMENT_VARIABLES
        | RELEASE_RUNTIME_CONTROL_VARIABLES
        | ACCOUNT_LAUNCH_OWNED_ENVIRONMENT_VARIABLES
        | {"WABP_RELEASE_IMAGE_MANIFEST_SHA256"}
        if name in environment
    }
    for name in interpolation_names:
        environment.pop(name, None)
    environment.update(
        {name: value for name, value in account_values.items() if name in interpolation_names}
    )
    environment.update(release_values)
    return environment


def account_mfa_enabled(values: dict[str, str]) -> bool:
    # The seven identity/file settings opt in together; default rate limits do not.
    present = [bool(values.get(name, "").strip()) for name in TOPOMARE_MFA_RUNTIME_DEPLOYMENT_KEYS[:7]]
    if any(present) and not all(present):
        fail("Topomare MFA account configuration must be complete or absent.")
    return all(present)


def account_compose_files(values: dict[str, str]) -> tuple[str, ...]:
    connector_names = (
        "WORKSPACE_CONNECTOR_BASE_URL",
        "WORKSPACE_CONNECTOR_OIDC_ISSUER",
        "WORKSPACE_CONNECTOR_OIDC_AUDIENCE",
        "WORKSPACE_CONNECTOR_OIDC_CLIENT_ID",
        "WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE",
        "WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_HOST_FILE",
        "WORKSPACE_CONNECTOR_INSTALLATION_ID",
    )
    present = [bool(values.get(name, "").strip()) for name in connector_names]
    if any(present) and not all(present):
        fail("Workspace connector account configuration must be complete or absent.")
    publication_mode = values.get("EVENT_CALENDAR_PUBLICATION_MODE", "legacy").strip()
    if publication_mode not in ("legacy", "dual", "workspace"):
        fail("EVENT_CALENDAR_PUBLICATION_MODE must be legacy, dual, or workspace.")
    connector_enabled = all(present)
    if publication_mode in ("dual", "workspace") and not connector_enabled:
        fail("Dual or Workspace calendar publication requires the complete connector configuration.")
    legacy_secret = values.get("PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE", "").strip()
    if publication_mode == "dual" and not legacy_secret:
        fail("Dual calendar publication requires the legacy publication secret file.")
    if publication_mode == "workspace" and legacy_secret:
        fail("Workspace-only calendar publication forbids the legacy publication secret file.")
    return (
        *ACCOUNT_BASE_COMPOSE_FILES,
        *([WORKSPACE_CONNECTOR_COMPOSE_FILE] if connector_enabled else []),
        *([MFA_COMPOSE_FILE] if account_mfa_enabled(values) else []),
    )


def canonical_account_compose_argv(
    repo_root: Path,
    env_path: Path,
    project_name: str,
    environment: dict[str, str],
    profiles: list[str],
    subcommand: list[str],
    security_overlay: Path | None = None,
) -> list[str]:
    command = ["docker", "compose"]
    for file_name in account_compose_files(environment):
        command.extend(["--file", str(canonical_compose_path(repo_root, file_name))])
    if security_overlay is not None:
        command.extend(["--file", str(security_overlay)])
    command.extend(["--env-file", str(env_path), "--project-name", project_name])
    for profile in profiles:
        command.extend(["--profile", profile])
    command.extend(subcommand)
    return command


def expected_security_overlay(backend: str) -> bytes:
    option = (
        "apparmor=topomare-wabp"
        if backend == "apparmor"
        else "label=type:container_t"
    )
    lines = [
        "# Generated from topomare.host-profile.v1; do not edit on a host.",
        "services:",
    ]
    for service_name in sorted(COMPOSE_SERVICES):
        lines.extend(
            (
                f"  {service_name}:",
                "    cgroup_parent: topomare-wabp.slice",
                "    oom_score_adj: -900",
                '    restart: "no"',
                "    security_opt: !override",
                f"      - {option}",
                "      - no-new-privileges:true",
            )
        )
    return ("\n".join(lines) + "\n").encode("utf-8")


def validate_security_overlay(value: Path | None, mode: str) -> Path | None:
    if value is None:
        if mode == "production":
            fail("Production lifecycle commands require the generated security overlay.")
        return None
    raw_value = str(value)
    if not value.is_absolute() or os.path.normpath(raw_value) != raw_value:
        fail("Security overlay path must be exact and absolute.")
    if mode == "production" and value != PRODUCTION_SECURITY_OVERLAY:
        fail(
            "Production security overlay must be "
            f"{PRODUCTION_SECURITY_OVERLAY}."
        )
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    descriptor: int | None = None
    try:
        descriptor = os.open(value, flags)
        before = os.fstat(descriptor)
        expected_uid = 0 if mode == "production" else os.geteuid()
        if (
            not stat.S_ISREG(before.st_mode)
            or before.st_uid != expected_uid
            or before.st_mode & 0o022
            or before.st_size > MAX_SECURITY_OVERLAY_BYTES
        ):
            fail(
                "Security overlay must be a bounded, owner-controlled, "
                "non-writable regular file."
            )
        chunks: list[bytes] = []
        remaining = MAX_SECURITY_OVERLAY_BYTES + 1
        while remaining > 0:
            chunk = os.read(descriptor, remaining)
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        raw = b"".join(chunks)
        after = os.fstat(descriptor)
    except OSError as error:
        fail(f"Cannot inspect security overlay {value}: {error}")
    finally:
        if descriptor is not None:
            os.close(descriptor)
    if (
        len(raw) != before.st_size
        or before.st_dev != after.st_dev
        or before.st_ino != after.st_ino
        or before.st_size != after.st_size
        or before.st_mtime_ns != after.st_mtime_ns
    ):
        fail("Security overlay changed while it was being validated.")
    expected = {
        expected_security_overlay("apparmor"),
        expected_security_overlay("selinux"),
    }
    if raw not in expected:
        fail("Security overlay is not an exact generated AppArmor or SELinux overlay.")
    return value


def runtime_coordinated_release_digest(
    value: str | None,
    mode: str,
    local_fallback: str,
) -> str:
    if value is None:
        if mode == "production":
            fail("Production lifecycle commands require a coordinated release digest.")
        return local_fallback
    return validate_sha256_field(value, "The coordinated release digest")


def load_rendered_model(raw: str) -> dict[str, Any]:
    try:
        rendered = json.loads(raw, object_pairs_hook=reject_duplicate_keys)
    except json.JSONDecodeError as error:
        fail(f"Canonical Compose render was not JSON: {error}")
    if not isinstance(rendered, dict):
        fail("Canonical Compose render must be a JSON object.")
    return rendered


def environment_map(service: dict[str, Any], service_name: str) -> dict[str, Any]:
    environment = service.get("environment", {})
    if environment is None:
        return {}
    if not isinstance(environment, dict):
        fail(
            f"Rendered production service {service_name} must use a mapping for "
            "environment values."
        )
    return environment


def is_loopback_address(hostname: str) -> bool:
    normalized = hostname.strip("[]").lower()
    if normalized == "::1" or normalized.startswith("127."):
        return True
    return False


def reject_host_dependency_url(name: str, value: Any, service_name: str) -> None:
    if not isinstance(value, str) or not value.strip():
        return
    try:
        hostname = urlsplit(value).hostname
    except ValueError as error:
        fail(
            f"Rendered production {service_name}.{name} is not a valid URL: {error}"
        )
    if not hostname:
        fail(f"Rendered production {service_name}.{name} must include a hostname.")
    normalized = hostname.lower()
    if normalized in FORBIDDEN_HOST_DEPENDENCY_NAMES or is_loopback_address(normalized):
        fail(
            f"Rendered production {service_name}.{name} targets forbidden host "
            f"dependency {hostname!r}; use a container-network service name."
        )


def validate_release_compose_model(rendered: dict[str, Any], mode: str) -> None:
    services = rendered.get("services")
    if not isinstance(services, dict):
        fail("Canonical Compose render has no service mapping.")
    for service_name, value in services.items():
        if not isinstance(service_name, str) or not isinstance(value, dict):
            fail("Canonical Compose render contains an invalid service entry.")
        if value.get("build") is not None:
            fail(
                f"Rendered release service {service_name} retains a build path; "
                "production must use prebuilt immutable images only."
            )
        if value.get("pull_policy") != "never":
            fail(
                f"Rendered release service {service_name} must set pull_policy "
                "to never."
            )
        if value.get("restart") != "no":
            fail(
                f"Rendered release service {service_name} must set restart to no; "
                "only the storage-gated host lifecycle may start containers."
            )
        image = value.get("image")
        if mode == "production" and (
            not isinstance(image, str) or REGISTRY_DIGEST_RE.fullmatch(image) is None
        ):
            fail(
                f"Rendered production service {service_name} does not use a "
                "fully qualified digest-only image reference."
            )
        extra_hosts = value.get("extra_hosts")
        if extra_hosts not in (None, [], {}):
            fail(
                f"Rendered release service {service_name} retains extra_hosts; "
                "host-gateway application dependencies are forbidden."
            )
        environment = environment_map(value, service_name)
        for denied_name in DENIED_DOCKER_VARIABLES:
            if denied_name in environment:
                fail(
                    f"Rendered release service {service_name} may not define "
                    f"Docker routing variable {denied_name}."
                )
        for dependency_name in CONTAINER_DEPENDENCY_ENVIRONMENT_VARIABLES:
            if dependency_name in environment:
                reject_host_dependency_url(
                    dependency_name, environment[dependency_name], service_name
                )
        serialized = canonical_json_bytes(value).decode("utf-8").lower()
        if "docker.sock" in serialized:
            fail(
                f"Rendered release service {service_name} mounts or references "
                "a host Docker runtime socket."
            )
        for forbidden_name in FORBIDDEN_HOST_DEPENDENCY_NAMES - {"localhost"}:
            if forbidden_name in serialized:
                fail(
                    f"Rendered release service {service_name} contains forbidden "
                    f"host dependency {forbidden_name!r}."
                )
        if "host-gateway" in serialized:
            fail(
                f"Rendered release service {service_name} contains a host-gateway "
                "dependency."
            )

    postgres = services.get("postgres")
    if isinstance(postgres, dict):
        ports = postgres.get("ports")
        if not isinstance(ports, list) or len(ports) != 1:
            fail("Rendered release PostgreSQL must publish exactly one broker-only loopback port.")
        publication = ports[0]
        if not isinstance(publication, dict):
            fail("Rendered release PostgreSQL port must use the long Compose syntax.")
        published = publication.get("published")
        try:
            published_port = int(published)
        except (TypeError, ValueError):
            fail("Rendered release PostgreSQL broker port must be an integer.")
        if not 1 <= published_port <= 65535:
            fail("Rendered release PostgreSQL broker port is outside the TCP port range.")
        if (
            publication.get("target") != 5432
            or publication.get("host_ip") != "127.0.0.1"
            or publication.get("protocol") != "tcp"
            or publication.get("name") != "lifecycle-broker-database"
        ):
            fail(
                "Rendered release PostgreSQL may expose only the named 127.0.0.1 "
                "lifecycle-broker port targeting TCP 5432."
            )

    runtime = services.get("whatsapp-web-runtime")
    if runtime is not None:
        if runtime.get("hostname") != "wabp-whatsapp-web-runtime":
            fail("The WhatsApp Web runtime requires its stable Chromium profile hostname.")
        if mode == "production" and runtime.get("profiles") != ["whatsapp-web-runtime"]:
            fail("The production WhatsApp Web runtime must stay behind its own profile: the viewer sidecar replaces it.")
        if runtime.get("user") != "62003:62003" or runtime.get("privileged"):
            fail("The WhatsApp Web runtime must use the reserved unprivileged WABP account.")
        if runtime.get("cap_drop") != ["ALL"] or runtime.get("cap_add") or not runtime.get("read_only") or runtime.get("ports"):
            fail("The WhatsApp Web runtime must have a read-only root, dropped capabilities and private control.")
        if "no-new-privileges:true" not in (runtime.get("security_opt") or []):
            fail("The WhatsApp Web runtime must enable no-new-privileges.")
        devices = runtime.get("devices")
        expected_camera = {"source": "/dev/video71", "target": "/dev/video71", "permissions": "rw"}
        camera = devices in ([expected_camera], ["/dev/video71:/dev/video71:rw"])
        # The camera is an overlay elsewhere (docker-compose.camera.yml); production always shares it.
        if not camera and (mode == "production" or devices):
            fail("The WhatsApp Web runtime must own only the dedicated camera.")
        expected_mounts = {"whatsapp-web-ipc": "/run/wabp-web", "whatsapp-auth": "/app/data/wwebjs_auth",
                           "operator-console-whatsapp-web": "/app/data/operator-console-whatsapp-web",
                           "companion-viewers": "/run/wabp-web/companions"}
        mounts = runtime.get("volumes") or []
        if len(mounts) != len(expected_mounts) or any(m.get("type") != "volume" or expected_mounts.get(m.get("source")) != m.get("target") for m in mounts):
            fail("The WhatsApp Web runtime may mount only its private sockets and browser profile volumes.")

    operator_console = services.get("operator-console")
    if not isinstance(operator_console, dict):
        fail("Canonical Compose render has no operator-console service.")
    operator_environment = environment_map(operator_console, "operator-console")
    web_socket = operator_environment.get("WABP_WEB_RUNTIME_SOCKET", "")
    rollout = operator_environment.get("WABP_WEB_MEDIA_ROLLOUT", "off")
    if web_socket not in ("", "/run/wabp-web/control.sock"):
        fail("Rendered release operator-console may use only the fixed WhatsApp Web runtime socket.")
    if rollout not in ("off", "fixtures", "public") or (rollout != "off" and not web_socket):
        fail("Rendered WhatsApp Web media rollout requires the private runtime socket.")
    if operator_environment.get("WABP_WEB_ENGINE", "") not in ("", "cdp"):
        fail("Rendered WhatsApp Web engine selection may only force the DevTools pipe (cdp).")
    if bool(operator_environment.get("WABP_WEB_TURN_KEY_ID")) != bool(operator_environment.get("WABP_WEB_TURN_TOKEN_FILE")):
        fail("Rendered WhatsApp Web TURN requires a key ID and a mounted secret file.")
    if operator_environment.get("WABP_MANAGED_RUNTIME_LAUNCH_MODE") != "release":
        fail(
            "Rendered release operator-console must use the attested release managed "
            "runtime mode."
        )
    if "WABP_DOCKER_SOCKET_GID" in operator_environment:
        fail("Rendered release operator-console may not receive a Docker socket group.")
    if operator_environment.get("WABP_RUNTIME_CONFIG_ROOT") != "/runtime-bindings":
        fail("Rendered release operator-console must use the fixed runtime descriptor root.")
    if operator_environment.get("WABP_LIFECYCLE_BROKER_SOCKET") != "/run/topomare/wabp/lifecycle.sock":
        fail("Rendered release operator-console must use the fixed lifecycle broker socket.")
    coordinated_digest = operator_environment.get("WABP_COORDINATED_RELEASE_DIGEST")
    if not isinstance(coordinated_digest, str) or IMAGE_ID_RE.fullmatch(coordinated_digest) is None:
        fail("Rendered release operator-console requires an exact coordinated release digest.")
    operator_volumes = operator_console.get("volumes")
    operator_volume_items = operator_volumes if isinstance(operator_volumes, list) else []
    bind_mounts = [
        volume
        for volume in operator_volume_items if isinstance(volume, dict)
        and volume.get("type") == "bind"
    ]
    broker_mounts = [
        volume for volume in bind_mounts
        if volume.get("source") == "/run/topomare/wabp/lifecycle.sock"
        and volume.get("target") == "/run/topomare/wabp/lifecycle.sock"
        and isinstance(volume.get("bind"), dict)
        # Native Compose omits this explicitly false option from its JSON model.
        and volume["bind"].get("create_host_path", False) is False
    ]
    if len(bind_mounts) != 1 or len(broker_mounts) != 1:
        fail("Rendered release operator-console may bind only the exact lifecycle broker socket.")
    primary_device_socket = operator_environment.get("WABP_PRIMARY_DEVICE_SOCKET", "")
    if primary_device_socket not in ("", "/run/wabp-primary-device/primary-device.sock"):
        fail("Rendered release operator-console may use only the fixed primary-device socket.")
    if primary_device_socket and not any(
        isinstance(volume, dict) and volume.get("type") == "volume"
        and volume.get("source") == "primary-device-ipc" and volume.get("target") == "/run/wabp-primary-device"
        for volume in operator_volume_items
    ):
        fail("Rendered release operator-console needs its private primary-device volume for the primary-device socket.")
    dovecote_socket = operator_environment.get("WABP_DOVECOTE_SOCKET", "")
    if dovecote_socket not in ("", "/run/wabp-dovecote/dovecote.sock"):
        fail("Rendered release operator-console may use only the fixed Dovecote socket.")
    if dovecote_socket and not any(
        isinstance(volume, dict) and volume.get("type") == "volume"
        and volume.get("source") == "dovecote-ipc" and volume.get("target") == "/run/wabp-dovecote"
        for volume in operator_volume_items
    ):
        fail("Rendered release operator-console needs its private Dovecote volume for the Dovecote socket.")
    operator_serialized = canonical_json_bytes(operator_console).decode("utf-8").lower()
    if "docker.sock" in operator_serialized:
        fail("Rendered release operator-console contains a Docker runtime socket reference.")
    if operator_console.get("user") != "62003:62003":
        fail("Rendered release operator-console must run as the reserved WABP identity 62003:62003.")
    if operator_console.get("cap_drop") != ["ALL"]:
        fail("Rendered release operator-console must drop every Linux capability.")
    security_options = operator_console.get("security_opt")
    if not isinstance(security_options, list) or "no-new-privileges:true" not in security_options:
        fail("Rendered release operator-console must enable no-new-privileges.")


def render_and_validate_compose(
    images: dict[str, Any],
    repo_root: Path,
    environment: dict[str, str],
    mode: str,
) -> tuple[dict[str, Any], str]:
    render_command = canonical_compose_argv(
        repo_root,
        profiles=list(COMPOSE_PROFILES),
        services=[],
        subcommand=["config", "--format", "json"],
    )
    rendered_raw = run_checked(
        render_command, cwd=repo_root, environment=environment
    )
    rendered = load_rendered_model(rendered_raw)
    services = rendered.get("services")
    if not isinstance(services, dict) or set(services) != COMPOSE_SERVICES:
        fail("Canonical Compose render contains a missing or unexpected service.")

    validate_release_compose_model(rendered, mode)

    for component, _, service_names in APPLICATION_IMAGE_SPECS:
        expected = images[component]["configuredRef"]
        for service_name in service_names:
            service = services.get(service_name)
            if not isinstance(service, dict) or service.get("image") != expected:
                fail(
                    f"Rendered Compose image for {service_name} does not match "
                    "the manifest."
                )

    for _, service_name, expected in EXTERNAL_IMAGE_SPECS:
        service = services.get(service_name)
        if not isinstance(service, dict) or service.get("image") != expected:
            fail(
                f"Rendered external image for {service_name} is not the reviewed "
                "digest-only reference."
            )

    model_digest = sha256_digest(canonical_json_bytes(rendered))
    return rendered, model_digest


def console_release_selection(mode: str) -> dict[str, str] | None:
    """The console release the host selected in its runtime environment, if any."""
    image = os.environ.get(CONSOLE_RELEASE_IMAGE_VARIABLE, "")
    revision = os.environ.get(CONSOLE_RELEASE_REVISION_VARIABLE, "")
    if not image and not revision:
        return None
    if not image or not revision:
        fail(
            "A console release selection needs both "
            f"{CONSOLE_RELEASE_IMAGE_VARIABLE} and {CONSOLE_RELEASE_REVISION_VARIABLE}."
        )
    is_registry_digest = REGISTRY_DIGEST_RE.fullmatch(image) is not None
    if not is_registry_digest and (mode == "production" or IMAGE_ID_RE.fullmatch(image) is None):
        fail(
            f"{CONSOLE_RELEASE_IMAGE_VARIABLE} must be a fully qualified "
            "registry/repository@sha256 digest reference."
        )
    if CONSOLE_RELEASE_REVISION_RE.fullmatch(revision) is None:
        fail(f"{CONSOLE_RELEASE_REVISION_VARIABLE} must be an exact lowercase Git commit.")
    return {"image": image, "revision": revision}


def select_console_release(
    payload: dict[str, Any],
    repo_root: Path,
    environment: dict[str, str],
) -> dict[str, str] | None:
    """Apply the host's console release to a verified launch environment. The rendered model must equal the
    verified release's in everything but the operator console's image and its two release identity values."""
    selection = console_release_selection(payload["mode"])
    if selection is None:
        return None
    image_id_for(selection["image"])

    def render(with_console_release: bool) -> list[str]:
        return canonical_compose_argv(
            repo_root,
            profiles=list(COMPOSE_PROFILES),
            services=[],
            subcommand=["config", "--format", "json"],
            console_release=with_console_release,
        )

    released = load_rendered_model(run_checked(render(False), cwd=repo_root, environment=environment))
    selected_environment = {
        **environment,
        CONSOLE_RELEASE_IMAGE_VARIABLE: selection["image"],
        CONSOLE_RELEASE_REVISION_VARIABLE: selection["revision"],
    }
    selected = load_rendered_model(run_checked(render(True), cwd=repo_root, environment=selected_environment))
    validate_release_compose_model(selected, payload["mode"])
    expected = json.loads(canonical_json_bytes(released))
    console = expected.get("services", {}).get("operator-console")
    if not isinstance(console, dict):
        fail("Canonical Compose render has no operator-console service.")
    console["image"] = selection["image"]
    console_environment = environment_map(console, "operator-console")
    for name, value in (
        (CONSOLE_RELEASE_IMAGE_VARIABLE, selection["image"]),
        (CONSOLE_RELEASE_REVISION_VARIABLE, selection["revision"]),
    ):
        if console_environment.get(name) != "":
            fail(f"This release's Compose files do not support a console release ({name}).")
        console_environment[name] = value
    if canonical_json_bytes(selected) != canonical_json_bytes(expected):
        fail(
            "A console release may change only the operator console's image and its "
            "release identity."
        )
    environment.update(selected_environment)
    return selection


def render_and_validate_account_compose(
    payload: dict[str, Any],
    repo_root: Path,
    env_path: Path,
    project_name: str,
    environment: dict[str, str],
    expected_identity: tuple[str, str, str],
) -> dict[str, Any]:
    render_command = canonical_account_compose_argv(
        repo_root,
        env_path,
        project_name,
        environment,
        profiles=["tools", "account-runtime"],
        subcommand=["config", "--format", "json"],
    )
    rendered = load_rendered_model(
        run_checked(render_command, cwd=repo_root, environment=environment)
    )
    validate_release_compose_model(rendered, payload["mode"])
    services = rendered.get("services")
    if not isinstance(services, dict):
        fail("Account Compose render has no service mapping.")
    application_image = payload["images"]["application"]["configuredRef"]
    for service_name in ("migrate", "bot"):
        service = services.get(service_name)
        if not isinstance(service, dict) or service.get("image") != application_image:
            fail(
                f"Rendered account Compose image for {service_name} does not "
                "match the verified release manifest."
            )
    bot = services.get("bot")
    if not isinstance(bot, dict):
        fail("Account Compose render has no bot service.")
    bot_environment = environment_map(bot, "bot")
    session_id, binding_id, account_id = expected_identity
    for name, expected in (
        ("WHATSAPP_SESSION_ID", session_id),
        ("RUNTIME_BINDING_ID", binding_id),
        ("WHATSAPP_ACCOUNT_ID", account_id),
    ):
        if bot_environment.get(name) != expected:
            fail(f"Rendered account bot {name} does not match the reviewed env file.")
    if bot_environment.get("WABP_MANAGED_RUNTIME_LAUNCH_MODE") != "release":
        fail("Rendered account bot must use release managed-runtime mode.")
    return rendered


def run_or_fail(command: list[str], repo_root: Path, environment: dict[str, str]) -> None:
    try:
        completed = subprocess.run(
            resolved_command(command, environment),
            cwd=repo_root,
            env=environment,
            check=False,
        )
    except OSError as error:
        fail(f"Could not execute {command[0]!r}: {error}")
    if completed.returncode != 0:
        fail(
            f"Account runtime operator command failed ({' '.join(command)}): "
            f"exit {completed.returncode}"
        )


def replace_with_command(
    command: list[str],
    repo_root: Path,
    environment: dict[str, str],
    description: str,
) -> NoReturn:
    resolved = resolved_command(command, environment)
    try:
        os.chdir(repo_root)
        if os.name == "nt":
            completed = subprocess.run(resolved, env=environment, check=False)
            raise SystemExit(completed.returncode)
        os.execve(resolved[0], resolved, environment)
    except OSError as error:
        fail(f"Could not execute {description} {command[0]!r}: {error}")


def verify_manifest(
    manifest_path: Path,
    repo_root: Path,
    required_mode: str | None,
    expected_manifest_digest: str | None,
) -> tuple[dict[str, Any], str, dict[str, str]]:
    # Reject alternate Compose/image channels before invoking Docker at all.
    reject_override_channels(repo_root, os.environ.copy())
    manifest, raw = load_manifest(manifest_path)
    file_digest = sha256_digest(raw)
    expected_manifest_digest = validate_expected_manifest_digest(
        expected_manifest_digest
    )
    if (
        expected_manifest_digest is not None
        and file_digest != expected_manifest_digest
    ):
        fail(
            f"Detached manifest digest mismatch: actual {file_digest!r}, "
            f"expected {expected_manifest_digest!r}."
        )
    payload = validate_manifest(manifest, required_mode)
    if payload["mode"] == "production" and expected_manifest_digest is None:
        fail(
            "Production verification requires the detached --manifest-sha256 "
            "release-evidence digest."
        )

    current_head = git_head(repo_root)
    if current_head != payload["sourceCommit"]:
        fail(
            f"Source checkout is at {current_head}, but the manifest records "
            f"{payload['sourceCommit']}."
        )
    require_clean_checkout(repo_root)

    actual_compose_digests = compose_file_digests(repo_root)
    if actual_compose_digests != payload["compose"]["fileSha256s"]:
        fail(
            "Canonical production Compose file digests do not match the release "
            "manifest."
        )

    for component, _, _ in APPLICATION_IMAGE_SPECS:
        entry = payload["images"][component]
        actual_id = image_id_for(entry["configuredRef"])
        if actual_id != entry["imageId"]:
            fail(
                f"Local image mismatch for {component}: "
                f"{entry['configuredRef']!r} resolves to {actual_id}, not recorded "
                f"{entry['imageId']}."
            )
    for component, _, _ in EXTERNAL_IMAGE_SPECS:
        entry = payload["externalImages"][component]
        actual_id = image_id_for(entry["configuredRef"])
        if actual_id != entry["imageId"]:
            fail(
                f"Local external image mismatch for {component}: "
                f"{entry['configuredRef']!r} resolves to {actual_id}, not recorded "
                f"{entry['imageId']}."
            )

    environment = release_environment(
        repo_root,
        payload["images"],
        payload["mode"],
        payload["sourceCommit"],
    )
    model, model_digest = render_and_validate_compose(
        payload["images"], repo_root, environment, payload["mode"]
    )
    if model_digest != payload["compose"]["modelSha256"]:
        fail(
            "Canonical rendered Compose model does not match the release manifest."
        )

    # Close the checkout-change window after Docker inspection and rendering.
    if git_head(repo_root) != payload["sourceCommit"]:
        fail("Source HEAD changed while release verification was running.")
    require_clean_checkout(repo_root)
    # Compose also reads .env, which is absent from the process environment.
    operator_environment = environment_map(model["services"]["operator-console"], "operator-console")
    environment["WABP_WEB_RUNTIME_SOCKET"] = operator_environment.get("WABP_WEB_RUNTIME_SOCKET", "")
    return payload, file_digest, environment


def write_new_manifest(path: Path, content: bytes) -> None:
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    try:
        descriptor = os.open(path, flags, 0o600)
        with os.fdopen(descriptor, "wb") as output:
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
    except OSError as error:
        fail(f"Refusing to overwrite or unable to create manifest {path}: {error}")


def write_new_group_readable_receipt(
    path: Path,
    content: bytes,
    owner_uid: int,
    group_gid: int,
) -> None:
    descriptor: int | None = None
    created = False
    try:
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400)
        created = True
        os.fchown(descriptor, owner_uid, group_gid)
        os.fchmod(descriptor, 0o440)
        with os.fdopen(descriptor, "wb") as output:
            descriptor = None
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
        metadata = path.lstat()
        if (
            not stat.S_ISREG(metadata.st_mode)
            or metadata.st_nlink != 1
            or stat.S_IMODE(metadata.st_mode) != 0o440
            or metadata.st_uid != owner_uid
            or metadata.st_gid != group_gid
            or metadata.st_size != len(content)
        ):
            raise OSError("created receipt metadata does not match the runtime contract")
    except OSError as error:
        if descriptor is not None:
            os.close(descriptor)
        if created:
            try:
                path.unlink()
            except OSError:
                pass
        fail(f"Refusing to overwrite or unable to install MFA receipt {path}: {error}")


def record_command(args: argparse.Namespace) -> None:
    repo_root = args.repo_root.resolve()
    source_commit = git_head(repo_root)
    require_clean_checkout(repo_root)
    reject_override_channels(repo_root, os.environ.copy())

    refs = {
        "application": args.application_ref,
        "operatorConsole": args.operator_console_ref,
    }
    images: dict[str, dict[str, Any]] = {}
    for component, environment_variable, service_names in APPLICATION_IMAGE_SPECS:
        reference = validate_application_reference(
            refs[component], args.mode, component
        )
        images[component] = {
            "configuredRef": reference,
            "environmentVariable": environment_variable,
            "imageId": image_id_for(reference),
            "services": list(service_names),
        }

    external_images: dict[str, dict[str, str]] = {}
    for component, service_name, reference in EXTERNAL_IMAGE_SPECS:
        external_images[component] = {
            "configuredRef": reference,
            "imageId": image_id_for(reference),
            "service": service_name,
        }

    environment = release_environment(repo_root, images, args.mode, source_commit)
    _, model_digest = render_and_validate_compose(
        images, repo_root, environment, args.mode
    )
    compose = {
        "files": list(COMPOSE_FILES),
        "fileSha256s": compose_file_digests(repo_root),
        "modelSha256": model_digest,
        "profiles": list(COMPOSE_PROFILES),
        "projectName": COMPOSE_PROJECT_NAME,
        "services": sorted(COMPOSE_SERVICES),
    }
    payload: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "mode": args.mode,
        "sourceCommit": source_commit,
        "compose": compose,
        "images": images,
        "externalImages": external_images,
    }
    manifest = {
        **payload,
        "integrity": {
            "algorithm": "sha256",
            "payloadSha256": sha256_digest(canonical_json_bytes(payload)),
        },
    }
    output_path = args.output.resolve()
    content = canonical_manifest_bytes(manifest)
    write_new_manifest(output_path, content)
    expected_file_digest = sha256_digest(content)
    _, file_digest, _ = verify_manifest(
        output_path,
        repo_root,
        required_mode=args.mode,
        expected_manifest_digest=expected_file_digest,
    )
    print(
        json.dumps(
            {"manifest": str(output_path), "manifestSha256": file_digest},
            sort_keys=True,
        )
    )


def verify_command(args: argparse.Namespace) -> None:
    manifest_path = args.manifest.resolve()
    payload, file_digest, _ = verify_manifest(
        manifest_path,
        args.repo_root.resolve(),
        required_mode=args.mode,
        expected_manifest_digest=args.manifest_sha256,
    )
    print(
        json.dumps(
            {
                "externalImages": {
                    component: payload["externalImages"][component]["imageId"]
                    for component, _, _ in EXTERNAL_IMAGE_SPECS
                },
                "images": {
                    component: payload["images"][component]["imageId"]
                    for component, _, _ in APPLICATION_IMAGE_SPECS
                },
                "manifest": str(manifest_path),
                "manifestSha256": file_digest,
                "mode": payload["mode"],
                "sourceCommit": payload["sourceCommit"],
            },
            sort_keys=True,
        )
    )


def validate_release_command(command: list[str]) -> tuple[list[str], list[str]]:
    """Accept only the reviewed Compose-up grammar; reconstruct actual argv later."""

    if command and command[0] == "--":
        command = command[1:]
    if command[:2] != ["docker", "compose"]:
        fail("The release command must be canonical 'docker compose ... up'.")
    remaining = command[2:]
    profiles: list[str] = []
    while remaining[:1] == ["--profile"]:
        if len(remaining) < 2:
            fail("A release Compose --profile option is missing its value.")
        profiles.append(remaining[1])
        remaining = remaining[2:]
    if len(profiles) != len(set(profiles)):
        fail("Release command contains a duplicate Compose profile.")
    expected_order = [profile for profile in COMPOSE_PROFILES if profile in profiles]
    if profiles != expected_order or any(
        profile not in COMPOSE_PROFILES for profile in profiles
    ):
        fail(
            "Release command profiles must be a canonical ordered subset of "
            f"{list(COMPOSE_PROFILES)!r}."
        )

    required = ["up", "-d", "--no-build", "--pull", "never"]
    if remaining[: len(required)] != required:
        fail(
            "Release commands must use exact 'up -d --no-build --pull never' "
            "ordering."
        )
    services = remaining[len(required) :]
    if len(services) != len(set(services)) or any(
        service not in COMPOSE_SERVICES for service in services
    ):
        fail("Release command contains a duplicate or unknown Compose service.")
    for service in services:
        required_profile = PROFILE_SERVICES.get(service)
        if required_profile is not None and required_profile not in profiles:
            fail(
                f"Release service {service!r} requires the exact "
                f"{required_profile!r} Compose profile."
            )
    return profiles, services


def run_command(args: argparse.Namespace) -> None:
    profiles, services = validate_release_command(args.command)
    repo_root = args.repo_root.resolve()
    manifest_path = args.manifest.resolve()
    payload, file_digest, environment = verify_manifest(
        manifest_path,
        repo_root,
        required_mode=args.mode,
        expected_manifest_digest=args.manifest_sha256,
    )
    security_overlay = validate_security_overlay(args.security_overlay, args.mode)
    coordinated_digest = runtime_coordinated_release_digest(
        args.coordinated_release_digest, args.mode, file_digest
    )
    environment["WABP_RELEASE_IMAGE_MANIFEST"] = str(manifest_path)
    environment["WABP_RELEASE_IMAGE_MANIFEST_SHA256"] = file_digest
    environment["WABP_RELEASE_MODE"] = payload["mode"]
    environment["WABP_RELEASE_SOURCE_COMMIT"] = payload["sourceCommit"]
    environment["WABP_MANAGED_RUNTIME_LAUNCH_MODE"] = "release"
    environment["WABP_COORDINATED_RELEASE_DIGEST"] = coordinated_digest
    console_release = select_console_release(payload, repo_root, environment)
    release_command = canonical_compose_argv(
        repo_root,
        profiles=profiles,
        services=services,
        subcommand=["up", "-d", "--no-build", "--pull", "never"],
        security_overlay=security_overlay,
        console_release=console_release is not None,
    )
    print(
        f"Verified {payload['mode']} WABP release manifest {file_digest} for "
        f"{payload['sourceCommit']}"
        + (f" with console release {console_release['revision']}." if console_release else "."),
        file=sys.stderr,
        flush=True,
    )
    replace_with_command(release_command, repo_root, environment, "release command")


def validated_account_env_snapshot(
    account_values: dict[str, str],
    mode: str,
    original_path: Path,
) -> tuple[Path, Any]:
    if mode != "production":
        return original_path, lambda: None
    root_metadata = PRODUCTION_VALIDATED_DESCRIPTOR_ROOT.lstat()
    if (
        not stat.S_ISDIR(root_metadata.st_mode)
        or stat.S_ISLNK(root_metadata.st_mode)
        or root_metadata.st_uid != 0
        or stat.S_IMODE(root_metadata.st_mode) != 0o700
    ):
        fail(
            "Validated runtime descriptor root must be a root-owned mode-0700 "
            f"directory: {PRODUCTION_VALIDATED_DESCRIPTOR_ROOT}"
        )
    content = "".join(
        f"{name}={json.dumps(value, ensure_ascii=False)}\n"
        for name, value in sorted(account_values.items())
    ).encode("utf-8")
    if not content or len(content) > MAX_DOTENV_BYTES:
        fail("Validated runtime descriptor snapshot is empty or oversized.")
    snapshot = PRODUCTION_VALIDATED_DESCRIPTOR_ROOT / (
        f"descriptor-{os.getpid()}-{secrets.token_hex(12)}.env"
    )
    descriptor: int | None = None
    try:
        descriptor = os.open(
            snapshot,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0),
            0o600,
        )
        written = 0
        while written < len(content):
            written += os.write(descriptor, content[written:])
        os.fsync(descriptor)
    except OSError as error:
        if descriptor is not None:
            os.close(descriptor)
            descriptor = None
        try:
            snapshot.unlink(missing_ok=True)
        except OSError:
            pass
        fail(f"Cannot create validated runtime descriptor snapshot: {error}")
    finally:
        if descriptor is not None:
            os.close(descriptor)

    def cleanup() -> None:
        try:
            metadata = snapshot.lstat()
            if (
                not stat.S_ISREG(metadata.st_mode)
                or stat.S_ISLNK(metadata.st_mode)
                or metadata.st_uid != 0
                or metadata.st_nlink != 1
                or stat.S_IMODE(metadata.st_mode) != 0o600
            ):
                fail("Validated runtime descriptor snapshot changed before cleanup.")
            snapshot.unlink()
        except FileNotFoundError:
            return
        except OSError as error:
            fail(f"Cannot remove validated runtime descriptor snapshot: {error}")

    return snapshot, cleanup


def prepare_account_runtime(
    payload: dict[str, Any],
    repo_root: Path,
    env_root: Path,
    env_file: Path,
    release_env: dict[str, str],
) -> tuple[Path, Path, Any, str, str, str, str, dict[str, str]]:
    env_path = strict_account_env_path(env_root, env_file)
    expected_owner_uid = 62003 if payload["mode"] == "production" else os.geteuid()
    account_values = read_stable_private_runtime_descriptor(
        env_path,
        expected_owner_uid=expected_owner_uid,
    )
    project_name, session_id, binding_id, account_id = validate_account_env(
        account_values
    )
    release_env["BOT_ENV_FILE"] = env_path.name
    release_env["COMPOSE_PROJECT_NAME"] = project_name
    release_env["WHATSAPP_SESSION_ID"] = session_id
    release_env["RUNTIME_BINDING_ID"] = binding_id
    release_env["WHATSAPP_ACCOUNT_ID"] = account_id
    environment = account_compose_environment(repo_root, release_env, account_values)
    compose_env_path, cleanup = validated_account_env_snapshot(
        account_values,
        payload["mode"],
        env_path,
    )
    try:
        render_and_validate_account_compose(
            payload,
            repo_root,
            compose_env_path,
            project_name,
            environment,
            (session_id, binding_id, account_id),
        )
    except BaseException:
        cleanup()
        raise
    return (
        env_path,
        compose_env_path,
        cleanup,
        project_name,
        session_id,
        binding_id,
        account_id,
        environment,
    )


def running_release_bot(ps_output: str, expected_image: str) -> bool:
    """Whether `docker compose ps --format json bot` shows the account's bot running this release's
    application image, healthy or still starting. Compose prints a JSON array or one object a line;
    anything else, or any doubt, answers False."""
    text = ps_output.strip()
    if not text or not expected_image:
        return False
    try:
        parsed = json.loads(text)
        entries = parsed if isinstance(parsed, list) else [parsed]
    except json.JSONDecodeError:
        try:
            entries = [json.loads(line) for line in text.splitlines() if line.strip()]
        except json.JSONDecodeError:
            return False
    bots = [entry for entry in entries if isinstance(entry, dict) and entry.get("Service") == "bot"]
    if len(bots) != 1:
        return False
    bot = bots[0]
    return (bot.get("State") == "running" and bot.get("Health") in ("healthy", "starting", "")
            and bot.get("Image") == expected_image)


def start_finds_bot_running(
    repo_root: Path,
    compose_env_path: Path,
    project_name: str,
    environment: dict[str, str],
    security_overlay: Path | None,
) -> bool:
    """`start` brings an account's bot up; it leaves one already running this release alone, as
    `restart` and `recycle` do not. The broker runs it under the host lifecycle lock, so this sees
    the bot after any release that held the lock: the console's start-on-boot request, queued behind
    a release's crew restarts, would otherwise recreate a bot the release had just restarted, while
    the other crew bot was still coming back (no login codes for seconds). A failing check starts."""
    status = canonical_account_compose_argv(
        repo_root,
        compose_env_path,
        project_name,
        environment,
        profiles=["account-runtime"],
        subcommand=["ps", "--format", "json", "bot"],
        security_overlay=security_overlay,
    )
    try:
        completed = subprocess.run(
            resolved_command(status, environment),
            cwd=repo_root,
            env=environment,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    return completed.returncode == 0 and running_release_bot(
        completed.stdout, environment.get("WABP_APPLICATION_IMAGE", "")
    )


def account_run_command(args: argparse.Namespace) -> None:
    repo_root = args.repo_root.resolve()
    env_root = args.env_root.resolve()
    manifest_path = args.manifest.resolve()
    if args.mode == "production":
        if env_root != Path("/etc/topomare/wabp/runtime-bindings"):
            fail("Production lifecycle requires the canonical runtime root.")
        reject_override_channels(repo_root, os.environ.copy())
        os.environ.update(read_stable_private_runtime_descriptor(
            Path("/etc/topomare/wabp/runtime.env"),
            expected_owner_uid=0,
            host_runtime_environment=True,
        ))
    payload, file_digest, release_env = verify_manifest(
        manifest_path,
        repo_root,
        required_mode=args.mode,
        expected_manifest_digest=args.manifest_sha256,
    )
    security_overlay = validate_security_overlay(args.security_overlay, args.mode)
    coordinated_digest = runtime_coordinated_release_digest(
        args.coordinated_release_digest, args.mode, file_digest
    )
    release_env["WABP_RELEASE_IMAGE_MANIFEST"] = str(manifest_path)
    release_env["WABP_RELEASE_IMAGE_MANIFEST_SHA256"] = file_digest
    release_env["WABP_RELEASE_MODE"] = payload["mode"]
    release_env["WABP_RELEASE_SOURCE_COMMIT"] = payload["sourceCommit"]
    release_env["WABP_MANAGED_RUNTIME_LAUNCH_MODE"] = "release"
    release_env["WABP_COORDINATED_RELEASE_DIGEST"] = coordinated_digest
    (
        env_path,
        compose_env_path,
        cleanup_descriptor,
        project_name,
        session_id,
        binding_id,
        account_id,
        environment,
    ) = prepare_account_runtime(
        payload,
        repo_root,
        env_root,
        args.env_file,
        release_env,
    )
    if args.mode == "production" and args.expected_runtime_binding_id is None:
        cleanup_descriptor()
        fail("Production account lifecycle requires the broker-resolved runtime binding ID.")
    if (
        args.expected_runtime_binding_id is not None
        and args.expected_runtime_binding_id != binding_id
    ):
        cleanup_descriptor()
        fail("Broker-resolved runtime binding ID does not match the reviewed descriptor.")

    migration = canonical_account_compose_argv(
        repo_root,
        compose_env_path,
        project_name,
        environment,
        profiles=["tools"],
        subcommand=[
            "up",
            "--no-build",
            "--pull",
            "never",
            "--abort-on-container-exit",
            "--exit-code-from",
            "migrate",
            "--no-deps",
            "--force-recreate",
            "migrate",
        ],
        security_overlay=security_overlay,
    )
    bot_up = canonical_account_compose_argv(
        repo_root,
        compose_env_path,
        project_name,
        environment,
        profiles=["account-runtime"],
        subcommand=[
            "up",
            "-d",
            "--no-build",
            "--pull",
            "never",
            "--no-deps",
            "--force-recreate",
            "bot",
        ],
        security_overlay=security_overlay,
    )
    if args.action == "start":
        run_migration_first = True
        command = bot_up
    elif args.action in ("restart", "recycle"):
        run_migration_first = False
        command = bot_up
    elif args.action == "migrate":
        run_migration_first = False
        command = migration
    elif args.action == "stop":
        run_migration_first = False
        command = canonical_account_compose_argv(
            repo_root,
            compose_env_path,
            project_name,
            environment,
            profiles=["account-runtime"],
            subcommand=["stop", "bot"],
            security_overlay=security_overlay,
        )
    else:
        run_migration_first = False
        command = canonical_account_compose_argv(
            repo_root,
            compose_env_path,
            project_name,
            environment,
            profiles=["account-runtime"],
            subcommand=["ps", "bot"],
            security_overlay=security_overlay,
        )

    print(
        f"Verified {payload['mode']} WABP account runtime {binding_id!r} "
        f"from release manifest {file_digest}; executing {args.action}.",
        file=sys.stderr,
        flush=True,
    )
    if args.mode == "production":
        try:
            if args.action == "start" and start_finds_bot_running(
                repo_root, compose_env_path, project_name, environment, security_overlay
            ):
                print(
                    f"WABP account runtime {binding_id!r} already runs this release; start leaves it "
                    "running (restart recreates it).",
                    file=sys.stderr,
                    flush=True,
                )
                return
            if run_migration_first:
                run_or_fail(migration, repo_root, environment)
            run_or_fail(command, repo_root, environment)
        finally:
            cleanup_descriptor()
    else:
        if run_migration_first:
            run_or_fail(migration, repo_root, environment)
        replace_with_command(
            command, repo_root, environment, "account runtime operator command"
        )


def console_run_command(args: argparse.Namespace) -> None:
    """Control only the reviewed operator-console plane; account bots remain independent."""

    repo_root = args.repo_root.resolve()
    manifest_path = args.manifest.resolve()
    payload, file_digest, environment = verify_manifest(
        manifest_path,
        repo_root,
        required_mode=args.mode,
        expected_manifest_digest=args.manifest_sha256,
    )
    security_overlay = validate_security_overlay(args.security_overlay, args.mode)
    coordinated_digest = runtime_coordinated_release_digest(
        args.coordinated_release_digest, args.mode, file_digest
    )
    environment["WABP_RELEASE_IMAGE_MANIFEST"] = str(manifest_path)
    environment["WABP_RELEASE_IMAGE_MANIFEST_SHA256"] = file_digest
    environment["WABP_RELEASE_MODE"] = payload["mode"]
    environment["WABP_RELEASE_SOURCE_COMMIT"] = payload["sourceCommit"]
    environment["WABP_MANAGED_RUNTIME_LAUNCH_MODE"] = "release"
    environment["WABP_COORDINATED_RELEASE_DIGEST"] = coordinated_digest
    console_release = select_console_release(payload, repo_root, environment)
    # The viewer runtime is its own component (ops/web-viewer): the console never starts or stops it.
    use_web_runtime = args.mode == "production" or bool(environment.get("WABP_WEB_RUNTIME_SOCKET"))
    if args.action == "start":
        wait = ["--wait", "--wait-timeout", "45"] if use_web_runtime else []
        subcommand = ["up", "-d", "--no-build", "--pull", "never", *wait, "operator-console"]
    elif args.action == "stop":
        subcommand = ["stop", "operator-console"]
    else:
        subcommand = ["ps", "operator-console"]
    command = canonical_compose_argv(
        repo_root,
        profiles=[],
        services=[],
        subcommand=subcommand,
        security_overlay=security_overlay,
        console_release=console_release is not None,
    )
    print(
        f"Verified {payload['mode']} WABP operator-console release manifest "
        f"{file_digest}"
        + (f" with console release {console_release['revision']}" if console_release else "")
        + f"; executing {args.action} without controlling account bots.",
        file=sys.stderr,
        flush=True,
    )
    replace_with_command(
        command, repo_root, environment, "operator-console lifecycle command"
    )


def inspect_quiesced_wabp_authorities(
    repo_root: Path,
    environment: dict[str, str],
) -> list[dict[str, str]]:
    raw_ids = run_checked(
        ["docker", "ps", "--quiet", "--no-trunc"],
        cwd=repo_root,
        environment=environment,
    )
    container_ids = raw_ids.splitlines() if raw_ids else []
    if any(re.fullmatch(r"[a-f0-9]{64}", value) is None for value in container_ids):
        fail("Docker returned an invalid running-container ID during quiescence proof.")
    if not container_ids:
        fail("WABP PostgreSQL and Redis are not running for the coordinated backup.")
    raw_inspect = run_checked(
        ["docker", "inspect", *container_ids],
        cwd=repo_root,
        environment=environment,
    )
    if len(raw_inspect.encode("utf-8")) > MAX_DOCKER_INSPECT_BYTES:
        fail("Docker inspection exceeded the coordinated-backup evidence bound.")
    try:
        inspected = json.loads(raw_inspect, object_pairs_hook=reject_duplicate_keys)
    except json.JSONDecodeError as error:
        fail(f"Docker returned invalid inspection JSON: {error}")
    if not isinstance(inspected, list) or len(inspected) != len(container_ids):
        fail("Docker inspection did not return every running container exactly once.")

    allowed: dict[str, dict[str, str]] = {}
    for container in inspected:
        if not isinstance(container, dict):
            fail("Docker inspection contains a non-object container record.")
        configuration = container.get("Config")
        state = container.get("State")
        mounts = container.get("Mounts")
        if not isinstance(configuration, dict) or not isinstance(state, dict) or not isinstance(mounts, list):
            fail("Docker inspection omitted container configuration, state, or mounts.")
        labels = configuration.get("Labels") or {}
        if not isinstance(labels, dict):
            fail("Docker inspection returned malformed Compose labels.")
        project = labels.get("com.docker.compose.project")
        service = labels.get("com.docker.compose.service")
        mount_names = {
            mount.get("Name")
            for mount in mounts
            if isinstance(mount, dict) and isinstance(mount.get("Name"), str)
        }
        touches_wabp = bool(mount_names & (WABP_VOLUME_NAMES | {
            name.replace("topomare-waap-", "topomare-wabp-", 1)
            for name in WABP_VOLUME_NAMES
        } | {"topomare-wabp-baileys-auth-v1"}))
        has_wabp_project = project == COMPOSE_PROJECT_NAME or (
            isinstance(project, str) and project.startswith("wa-bot-")
        )
        if not touches_wabp and not has_wabp_project:
            continue
        if project != COMPOSE_PROJECT_NAME or service not in {"postgres", "redis"}:
            fail(
                "WABP coordinated backup refused a running application writer or "
                f"unknown authority consumer: project={project!r} service={service!r}."
            )
        if service in allowed:
            fail(f"WABP coordinated backup found duplicate running {service} containers.")
        health = state.get("Health")
        health_status = health.get("Status") if isinstance(health, dict) else None
        if state.get("Status") != "running" or health_status != "healthy":
            fail(f"WABP {service} must be running and healthy during logical capture.")
        expected_volume = (
            "topomare-waap-postgres-v1"
            if service == "postgres"
            else "topomare-waap-redis-v1"
        )
        if expected_volume not in mount_names:
            fail(f"WABP {service} is not attached to its canonical authoritative volume.")
        identifier = container.get("Id")
        image = configuration.get("Image")
        if not isinstance(identifier, str) or re.fullmatch(r"[a-f0-9]{64}", identifier) is None:
            fail("Docker inspection returned an invalid WABP authority container ID.")
        if not isinstance(image, str) or not image:
            fail("Docker inspection returned an invalid WABP authority image reference.")
        allowed[service] = {
            "containerId": identifier,
            "health": health_status,
            "image": image,
            "service": service,
        }
    if set(allowed) != {"postgres", "redis"}:
        fail("WABP coordinated backup requires exactly the canonical PostgreSQL and Redis authorities.")
    return [allowed[name] for name in ("postgres", "redis")]


def safe_production_backup_artifact(path_value: Path, expected_sha256: str) -> None:
    descriptor: int | None = None
    try:
        path_metadata = path_value.lstat()
        descriptor = os.open(path_value, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        before = os.fstat(descriptor)
        if (
            before.st_dev != path_metadata.st_dev
            or before.st_ino != path_metadata.st_ino
            or not stat.S_ISREG(before.st_mode)
            or before.st_nlink != 1
            or before.st_uid != 62003
            or stat.S_IMODE(before.st_mode) != 0o600
        ):
            fail("Coordinated backup artifact is not a private owner-62003 regular file.")
        digest = hashlib.sha256()
        while True:
            chunk = os.read(descriptor, 1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
        after = os.fstat(descriptor)
        if (
            before.st_dev != after.st_dev
            or before.st_ino != after.st_ino
            or before.st_size != after.st_size
            or before.st_mtime_ns != after.st_mtime_ns
            or before.st_ctime_ns != after.st_ctime_ns
        ):
            fail("Coordinated backup artifact changed while it was being verified.")
        if digest.hexdigest() != expected_sha256:
            fail("Coordinated backup archive digest does not match the producer result.")
    except OSError as error:
        fail(f"Cannot verify coordinated backup artifact {path_value}: {error}")
    finally:
        if descriptor is not None:
            os.close(descriptor)


def coordinated_backup_command(args: argparse.Namespace) -> None:
    if args.mode != "production":
        fail("Coordinated backup is a production-only, Linux host operation.")
    if os.geteuid() != 0 or fcntl is None:
        fail("Coordinated backup must run as root on Linux.")
    if re.fullmatch(r"[a-z0-9][a-z0-9._-]{2,127}", args.reason) is None:
        fail("Coordinated backup reason must be a safe lowercase operation ID.")

    repo_root = args.repo_root.resolve()
    env_root = args.env_root.resolve()
    receipt_root = args.receipt_root.resolve()
    if env_root != PRODUCTION_RUNTIME_CONFIG_ROOT:
        fail(f"Production runtime descriptors must be under {PRODUCTION_RUNTIME_CONFIG_ROOT}.")
    if receipt_root != PRODUCTION_BACKUP_RECEIPT_ROOT:
        fail(f"Production backup receipts must be written under {PRODUCTION_BACKUP_RECEIPT_ROOT}.")
    for directory, expected_uid in ((env_root, 62003), (receipt_root, 0)):
        metadata = directory.lstat()
        if (
            not stat.S_ISDIR(metadata.st_mode)
            or stat.S_ISLNK(metadata.st_mode)
            or metadata.st_uid != expected_uid
            or metadata.st_mode & 0o022
        ):
            fail(f"Coordinated backup directory has unsafe ownership or mode: {directory}")

    lock_descriptor: int | None = None
    descriptor_cleanups: list[Any] = []
    try:
        lock_descriptor = os.open(
            PRODUCTION_LIFECYCLE_LOCK,
            os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0),
            0o600,
        )
        lock_metadata = os.fstat(lock_descriptor)
        if (
            not stat.S_ISREG(lock_metadata.st_mode)
            or lock_metadata.st_nlink != 1
            or lock_metadata.st_uid != 0
            or stat.S_IMODE(lock_metadata.st_mode) != 0o600
        ):
            fail("WABP lifecycle lock is not a private root-owned regular file.")
        try:
            fcntl.flock(lock_descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            fail("A WABP lifecycle operation is already active; backup remains blocked.")

        manifest_path = args.manifest.resolve()
        payload, file_digest, release_env = verify_manifest(
            manifest_path,
            repo_root,
            required_mode=args.mode,
            expected_manifest_digest=args.manifest_sha256,
        )
        security_overlay = validate_security_overlay(args.security_overlay, args.mode)
        coordinated_digest = runtime_coordinated_release_digest(
            args.coordinated_release_digest, args.mode, file_digest
        )
        release_env.update({
            "WABP_RELEASE_IMAGE_MANIFEST": str(manifest_path),
            "WABP_RELEASE_IMAGE_MANIFEST_SHA256": file_digest,
            "WABP_RELEASE_MODE": payload["mode"],
            "WABP_RELEASE_SOURCE_COMMIT": payload["sourceCommit"],
            "WABP_MANAGED_RUNTIME_LAUNCH_MODE": "release",
            "WABP_COORDINATED_RELEASE_DIGEST": coordinated_digest,
        })

        descriptors: list[tuple[Path, str, dict[str, str], Any]] = []
        for entry in sorted(env_root.iterdir(), key=lambda candidate: candidate.name):
            if entry.name.startswith(".env.bot-") and ACCOUNT_ENV_FILE_RE.fullmatch(entry.name) is None:
                fail(f"Runtime descriptor root contains an unsafe account filename: {entry.name}")
            if ACCOUNT_ENV_FILE_RE.fullmatch(entry.name) is None:
                continue
            metadata = entry.lstat()
            if (
                not stat.S_ISREG(metadata.st_mode)
                or stat.S_ISLNK(metadata.st_mode)
                or metadata.st_nlink != 1
                or metadata.st_uid != 62003
                or stat.S_IMODE(metadata.st_mode) != 0o600
            ):
                fail(f"Runtime descriptor is not a private owner-62003 file: {entry}")
            account_release_env = dict(release_env)
            (
                _,
                compose_env_path,
                cleanup_descriptor,
                project_name,
                _,
                _,
                _,
                environment,
            ) = prepare_account_runtime(
                payload,
                repo_root,
                env_root,
                Path(entry.name),
                account_release_env,
            )
            descriptor_cleanups.append(cleanup_descriptor)
            descriptors.append((compose_env_path, project_name, environment, cleanup_descriptor))

        stopped_bindings: list[str] = []
        for compose_env_path, project_name, environment, cleanup_descriptor in descriptors:
            binding_id = environment["RUNTIME_BINDING_ID"]
            stop_command = canonical_account_compose_argv(
                repo_root,
                compose_env_path,
                project_name,
                environment,
                profiles=["account-runtime"],
                subcommand=["stop", "bot"],
                security_overlay=security_overlay,
            )
            run_or_fail(stop_command, repo_root, environment)
            cleanup_descriptor()
            stopped_bindings.append(binding_id)

        core_stop = canonical_compose_argv(
            repo_root,
            profiles=["account-runtime", "worker"],
            services=[],
            subcommand=["stop", "--timeout", "90", "bot", "operator-console", "worker"],
            security_overlay=security_overlay,
        )
        run_or_fail(core_stop, repo_root, release_env)
        # The separately released viewer mounts WABP volumes too. Like every other
        # writer it stays stopped until the operator starts WABP again.
        if WEB_VIEWER_UNIT.exists():
            run_or_fail(["systemctl", "stop", WEB_VIEWER_UNIT.name], repo_root, release_env)
        authorities = inspect_quiesced_wabp_authorities(repo_root, release_env)

        backup_command = canonical_compose_argv(
            repo_root,
            profiles=["backup"],
            services=[],
            subcommand=[
                "run", "--rm", "--no-deps", "--pull", "never", "-T",
                # Coordinated recovery archives are retained indefinitely. Keep
                # this override local to the capture, not ordinary backups.
                "--env", "BACKUP_RETENTION_COUNT=0",
                "backup", "npm", "run", "--silent", "backup", "--", f"--reason={args.reason}",
            ],
            security_overlay=security_overlay,
        )
        backup_stdout = run_checked(backup_command, cwd=repo_root, environment=release_env)
        try:
            backup_result = json.loads(backup_stdout, object_pairs_hook=reject_duplicate_keys)
        except json.JSONDecodeError as error:
            fail(f"Official WABP backup returned invalid JSON: {error}")
        if not isinstance(backup_result, dict):
            fail("Official WABP backup result must be one JSON object.")
        if backup_result.get("pruned") != []:
            fail("Coordinated WABP backup must report no pruned archives.")
        archive_path = backup_result.get("archivePath")
        archive_sha256 = backup_result.get("archiveSha256")
        checksum_path = backup_result.get("checksumPath")
        if (
            not isinstance(archive_path, str)
            or Path(archive_path).parent != Path("/app/backups")
            or not Path(archive_path).name.startswith("backup-")
            or not Path(archive_path).name.endswith(".tar.gz")
            or not isinstance(archive_sha256, str)
            or BARE_SHA256_RE.fullmatch(archive_sha256) is None
            or checksum_path != f"{archive_path}.sha256"
        ):
            fail("Official WABP backup result contains an unsafe artifact identity.")
        host_archive = PRODUCTION_BACKUP_ARTIFACT_ROOT / Path(archive_path).name
        host_checksum = PRODUCTION_BACKUP_ARTIFACT_ROOT / Path(checksum_path).name
        safe_production_backup_artifact(host_archive, archive_sha256)
        checksum_expected = hashlib.sha256(
            f"{archive_sha256}  {Path(archive_path).name}\n".encode("utf-8")
        ).hexdigest()
        safe_production_backup_artifact(host_checksum, checksum_expected)
        if inspect_quiesced_wabp_authorities(repo_root, release_env) != authorities:
            fail("WABP authority container identity changed during the coordinated backup.")

        captured_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        receipt_body = {
            "schemaVersion": "topomare.wabp.coordinated-backup.v1",
            "capturedAt": captured_at,
            "reason": args.reason,
            "sourceCommit": payload["sourceCommit"],
            "manifestSha256": file_digest,
            "coordinatedReleaseDigest": coordinated_digest,
            "stoppedRuntimeBindingIds": stopped_bindings,
            "runningAuthorities": authorities,
            "archive": {
                "file": host_archive.name,
                "sha256": archive_sha256,
                "checksumFile": host_checksum.name,
            },
        }
        receipt = {
            **receipt_body,
            "receiptSha256": sha256_digest(canonical_json_bytes(receipt_body)),
        }
        timestamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        receipt_path = receipt_root / f"{timestamp}-{args.reason}.json"
        write_new_manifest(receipt_path, canonical_manifest_bytes(receipt))
        print(json.dumps({
            "archive": str(host_archive),
            "archiveSha256": archive_sha256,
            "receipt": str(receipt_path),
            "receiptSha256": receipt["receiptSha256"],
            "writersRemainStopped": True,
        }, sort_keys=True))
    except OSError as error:
        fail(f"Coordinated backup host boundary failed: {error}")
    finally:
        for cleanup_descriptor in reversed(descriptor_cleanups):
            cleanup_descriptor()
        if lock_descriptor is not None:
            try:
                fcntl.flock(lock_descriptor, fcntl.LOCK_UN)
            finally:
                os.close(lock_descriptor)


def strict_private_host_secret(
    account_values: dict[str, str],
    name: str,
    expected_owner_uid: int,
    expected_group_gid: int,
) -> Path:
    raw = required_account_value(account_values, name)
    path_value = Path(raw)
    if not path_value.is_absolute() or os.path.normpath(raw) != raw:
        fail(f"{name} must be one exact absolute host file path.")
    try:
        metadata = path_value.lstat()
    except OSError as error:
        fail(f"Cannot inspect {name} at {path_value}: {error}")
    if (
        stat.S_ISLNK(metadata.st_mode)
        or not stat.S_ISREG(metadata.st_mode)
        or metadata.st_nlink != 1
        or stat.S_IMODE(metadata.st_mode) != 0o440
        or metadata.st_uid != expected_owner_uid
        or metadata.st_gid != expected_group_gid
        or not 16 <= metadata.st_size <= 8_193
    ):
        fail(f"{name} must be one bounded private regular non-symlink host file.")
    return path_value


def read_stable_private_host_secret(
    path_value: Path,
    name: str,
    expected_owner_uid: int,
    expected_group_gid: int,
) -> str:
    descriptor: int | None = None
    try:
        path_metadata = path_value.lstat()
        descriptor = os.open(
            path_value,
            os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0),
        )
        before = os.fstat(descriptor)
        if (
            before.st_dev != path_metadata.st_dev
            or before.st_ino != path_metadata.st_ino
            or not stat.S_ISREG(before.st_mode)
            or before.st_nlink != 1
            or stat.S_IMODE(before.st_mode) != 0o440
            or before.st_uid != expected_owner_uid
            or before.st_gid != expected_group_gid
            or not 16 <= before.st_size <= 8_193
        ):
            fail(f"{name} changed or became unsafe before it could be read.")
        chunks: list[bytes] = []
        remaining = 8_194
        while remaining > 0:
            chunk = os.read(descriptor, remaining)
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        payload = b"".join(chunks)
        after = os.fstat(descriptor)
        if (
            len(payload) != before.st_size
            or after.st_dev != before.st_dev
            or after.st_ino != before.st_ino
            or after.st_size != before.st_size
            or after.st_mtime_ns != before.st_mtime_ns
            or after.st_ctime_ns != before.st_ctime_ns
        ):
            fail(f"{name} changed while it was being read.")
        try:
            decoded = payload.decode("utf-8")
        except UnicodeDecodeError:
            fail(f"{name} contains invalid UTF-8 bytes.")
        value = decoded[:-1] if decoded.endswith("\n") else decoded
        if (
            value.strip() != value
            or not 16 <= len(value) <= 8_192
            or any(character in value for character in ("\r", "\n", "\0"))
        ):
            fail(f"{name} contains invalid secret bytes.")
        return value
    except OSError as error:
        fail(f"Cannot read {name} at {path_value}: {error}")
    finally:
        if descriptor is not None:
            os.close(descriptor)


def read_stable_private_canonical_json(
    path_value: Path,
    label: str,
    expected_owner_uid: int,
    expected_group_gid: int,
    expected_mode: int = 0o400,
    maximum_bytes: int = MAX_MANIFEST_BYTES,
) -> tuple[dict[str, Any], bytes]:
    descriptor: int | None = None
    try:
        path_metadata = path_value.lstat()
        descriptor = os.open(
            path_value,
            os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0),
        )
        before = os.fstat(descriptor)
        if (
            before.st_dev != path_metadata.st_dev
            or before.st_ino != path_metadata.st_ino
            or not stat.S_ISREG(before.st_mode)
            or before.st_nlink != 1
            or stat.S_IMODE(before.st_mode) != expected_mode
            or before.st_uid != expected_owner_uid
            or before.st_gid != expected_group_gid
            or not 1 <= before.st_size <= maximum_bytes
        ):
            fail(f"{label} is not the required private regular file.")
        chunks: list[bytes] = []
        remaining = maximum_bytes + 1
        while remaining > 0:
            chunk = os.read(descriptor, remaining)
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        raw = b"".join(chunks)
        after = os.fstat(descriptor)
        if (
            len(raw) != before.st_size
            or after.st_dev != before.st_dev
            or after.st_ino != before.st_ino
            or after.st_size != before.st_size
            or after.st_mtime_ns != before.st_mtime_ns
            or after.st_ctime_ns != before.st_ctime_ns
        ):
            fail(f"{label} changed while it was being read.")
        try:
            value = json.loads(
                raw.decode("utf-8"), object_pairs_hook=reject_duplicate_keys
            )
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            fail(f"{label} is not valid canonical UTF-8 JSON: {error}")
        if not isinstance(value, dict):
            fail(f"{label} root must be a JSON object.")
        if raw != canonical_manifest_bytes(value):
            fail(f"{label} bytes are not in the required canonical JSON format.")
        return value, raw
    except OSError as error:
        fail(f"Cannot read {label}: {error}")
    finally:
        if descriptor is not None:
            os.close(descriptor)


def mfa_sender_configuration(
    account_values: dict[str, str],
    output_path: Path,
    release_mode: str,
    require_new_receipt: bool = True,
) -> dict[str, Any]:
    config_gid_raw = required_account_value(
        account_values, "TOPOMARE_MFA_WHATSAPP_CONFIG_GID"
    )
    if not re.fullmatch(r"[1-9][0-9]*", config_gid_raw):
        fail("TOPOMARE_MFA_WHATSAPP_CONFIG_GID must be a positive numeric group ID.")
    config_gid = int(config_gid_raw, 10)
    if config_gid > 2_147_483_647 or config_gid == 65_534:
        fail("TOPOMARE_MFA_WHATSAPP_CONFIG_GID is outside the allowed group-ID range.")
    expected_owner_uid = 0 if release_mode == "production" else os.geteuid()
    if release_mode == "production" and config_gid in (0, 1_000):
        fail(
            "Production TOPOMARE_MFA_WHATSAPP_CONFIG_GID must be a dedicated "
            "supplemental group, not root or the image node group."
        )
    piwigo_gid = account_values.get("PIWIGO_WABP_CONFIG_GID", "").strip()
    if piwigo_gid and config_gid_raw == piwigo_gid:
        fail("TOPOMARE_MFA_WHATSAPP_CONFIG_GID must not reuse PIWIGO_WABP_CONFIG_GID.")
    bearer_file = required_account_value(
        account_values, "TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE"
    )
    if (
        not Path(bearer_file).is_absolute()
        or os.path.normpath(bearer_file) != bearer_file
    ):
        fail(
            "TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE must be one exact "
            "absolute container secret-file path."
        )
    if bearer_file != "/run/wabp-topomare-mfa/bearer-token":
        fail(
            "TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE must use the dedicated "
            "receiver-only container mount path."
        )
    runtime_receipt_file = required_account_value(
        account_values, "TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE"
    )
    if (
        not Path(runtime_receipt_file).is_absolute()
        or os.path.normpath(runtime_receipt_file) != runtime_receipt_file
        or runtime_receipt_file == bearer_file
    ):
        fail(
            "TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE must be a distinct exact "
            "absolute container evidence-file path."
        )
    if runtime_receipt_file != "/run/wabp-topomare-mfa/runtime-release-receipt.json":
        fail(
            "TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE must use the dedicated "
            "receiver-only container mount path."
        )
    fingerprint_key_file = required_account_value(
        account_values, "TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE"
    )
    if (
        not Path(fingerprint_key_file).is_absolute()
        or os.path.normpath(fingerprint_key_file) != fingerprint_key_file
        or fingerprint_key_file in (bearer_file, runtime_receipt_file)
    ):
        fail(
            "TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE must be a distinct "
            "exact absolute container secret-file path."
        )
    if fingerprint_key_file != "/run/wabp-topomare-mfa/fingerprint-key":
        fail(
            "TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE must use the dedicated "
            "receiver-only container mount path."
        )
    other_secret_files = {
        account_values.get("BOT_INTERNAL_ADMIN_TOKEN_FILE", "").strip(),
        account_values.get(
            "TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE", ""
        ).strip(),
        account_values.get("PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE", "").strip(),
    }
    other_secret_files.discard("")
    if bearer_file in other_secret_files or fingerprint_key_file in other_secret_files:
        fail("Topomare MFA WhatsApp secret files must not reuse another runtime secret path.")
    bearer_host_file = strict_private_host_secret(
        account_values,
        "TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_HOST_FILE",
        expected_owner_uid,
        config_gid,
    )
    fingerprint_host_file = strict_private_host_secret(
        account_values,
        "TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_HOST_FILE",
        expected_owner_uid,
        config_gid,
    )
    if bearer_host_file == fingerprint_host_file:
        fail("Topomare MFA WhatsApp bearer and fingerprint host files must be distinct.")
    receipt_host_file = required_account_value(
        account_values, "TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE"
    )
    if receipt_host_file != str(output_path):
        fail(
            "TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE must equal the "
            "exact new --output receipt path."
        )
    if require_new_receipt:
        if output_path.exists() or output_path.is_symlink():
            fail(f"Refusing to overwrite existing Topomare MFA receipt {output_path}.")
    if output_path in (bearer_host_file, fingerprint_host_file):
        fail("Topomare MFA WhatsApp release receipt must not reuse a secret host file.")
    fingerprint_key = read_stable_private_host_secret(
        fingerprint_host_file,
        "TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_HOST_FILE",
        expected_owner_uid,
        config_gid,
    )
    bearer_token = read_stable_private_host_secret(
        bearer_host_file,
        "TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_HOST_FILE",
        expected_owner_uid,
        config_gid,
    )
    if not re.fullmatch(r"[\x21-\x7e]{16,4096}", bearer_token):
        fail("TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_HOST_FILE has an invalid token.")
    if not re.fullmatch(r"[A-Za-z0-9_-]{43,128}", fingerprint_key):
        fail("TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_HOST_FILE has an invalid key.")
    broad_secret_values = {
        account_values.get(name, "").strip()
        for name in ("BOT_INTERNAL_ADMIN_TOKEN", "SECRET_ENCRYPTION_KEY", "VAULT_TOKEN")
    }
    broad_secret_values.discard("")
    if (
        bearer_token == fingerprint_key
        or bearer_token in broad_secret_values
        or fingerprint_key in broad_secret_values
    ):
        fail("Topomare MFA WhatsApp host secrets must be dedicated to one receiver purpose.")
    fingerprint_key_namespace = "wabp-topomare-mfa-hmac-v1"
    fingerprint_key_id = hashlib.sha256(
        f"{fingerprint_key_namespace}\0{fingerprint_key}".encode("utf-8")
    ).hexdigest()
    piwigo_config_dir = account_values.get("PIWIGO_WABP_CONFIG_DIR", "").strip()
    if piwigo_config_dir:
        piwigo_path = Path(piwigo_config_dir)
        for secret_path in (bearer_host_file, fingerprint_host_file, output_path):
            try:
                secret_path.relative_to(piwigo_path)
            except ValueError:
                continue
            fail("Topomare MFA WhatsApp host files must not live in PIWIGO_WABP_CONFIG_DIR.")
    host_port = required_account_value(account_values, "ACCOUNT_RUNTIME_HOST_PORT")
    via_crew_relay_raw = account_values.get("TOPOMARE_MFA_WHATSAPP_VIA_CREW_RELAY", "").strip()
    if via_crew_relay_raw not in ("", "true", "false"):
        fail("TOPOMARE_MFA_WHATSAPP_VIA_CREW_RELAY must be true or false.")
    via_crew_relay = via_crew_relay_raw == "true"
    if via_crew_relay:
        if (
            re.fullmatch(r"[1-9][0-9]{3,4}", host_port) is None
            or int(host_port, 10) > 65_535
            or host_port == MFA_LOOPBACK_PORT
        ):
            fail(
                "A WABP MFA sender behind the crew relay needs its own host port "
                "(1024-65535, not 3220)."
            )
        require_crew_relay_sender(
            required_account_value(account_values, "RUNTIME_BINDING_ID"),
            host_port,
            release_mode,
        )
    elif host_port != MFA_LOOPBACK_PORT:
        fail("The attested WABP MFA sender account runtime must use host port 3220.")

    def bounded_integer(name: str, default: int, minimum: int, maximum: int) -> int:
        raw = account_values.get(name, str(default)).strip()
        if not re.fullmatch(r"(?:0|[1-9][0-9]*)", raw):
            fail(f"{name} must be a decimal integer.")
        value = int(raw, 10)
        if not minimum <= value <= maximum:
            fail(f"{name} must be between {minimum} and {maximum}.")
        return value

    recipient_limit = bounded_integer(
        "TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT", 5, 1, 1_000
    )
    account_limit = bounded_integer(
        "TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT", 60, 1, 10_000
    )
    if account_limit < recipient_limit:
        fail(
            "TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT must not be lower than "
            "TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT."
        )
    rate_window_seconds = bounded_integer(
        "TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS", 600, 60, 3_600
    )
    send_timeout_ms = bounded_integer(
        "TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS", 2_500, 500, 3_000
    )
    return {
        "accountRuntimeHostPort": int(host_port, 10),
        # Only a crew sender carries the key: receipts issued before crew failover keep their digest.
        **({"loopbackRelay": "crew"} if via_crew_relay else {}),
        "authorization": "bearer-private-file",
        "bearerTokenFile": bearer_file,
        "configGroupId": config_gid,
        "fingerprintKeyId": fingerprint_key_id,
        "fingerprintKeyNamespace": fingerprint_key_namespace,
        "fingerprintKeyFile": fingerprint_key_file,
        "acceptedLocales": ["pt-PT", "en"],
        "deliveryRoutes": [
            {
                "idempotencyKeyFormat": "base64url-43",
                "path": "/v1/whatsapp/topomare-login-otp",
                "purpose": "TOPOMARE_LOGIN_OTP",
            },
            {
                "idempotencyKeyFormat": "password-recovery-plus-base64url-43",
                "path": "/v1/whatsapp/topomare-password-recovery-otp",
                "purpose": "TOPOMARE_PASSWORD_RECOVERY_OTP",
            },
        ],
        "rateLimits": {
            "account": account_limit,
            "recipient": recipient_limit,
            "windowSeconds": rate_window_seconds,
        },
        "requestSchemaVersion": 2,
        "runtimeReceiptFile": runtime_receipt_file,
        "runtimeBindingId": required_account_value(
            account_values, "RUNTIME_BINDING_ID"
        ),
        "secretOwnerUid": expected_owner_uid,
        "sendTimeoutMs": send_timeout_ms,
        "successStatus": 204,
        "whatsAppAccountId": required_account_value(
            account_values, "WHATSAPP_ACCOUNT_ID"
        ),
        "whatsAppSessionId": required_account_value(
            account_values, "WHATSAPP_SESSION_ID"
        ),
    }


def crew_relay_config_file(release_mode: str) -> Path:
    if release_mode == "production":
        return CREW_RELAY_CONFIG_PRODUCTION_FILE
    override = os.environ.get("WABP_CREW_RELAY_CONFIG_FILE", "").strip()
    return Path(override) if override else CREW_RELAY_CONFIG_PRODUCTION_FILE


def require_crew_relay_sender(binding_id: str, host_port: str, release_mode: str) -> None:
    """A crew sender must be one the relay on 127.0.0.1:3220 forwards login codes to, on this exact port."""
    path = crew_relay_config_file(release_mode)
    try:
        info = path.lstat()
    except FileNotFoundError:
        fail(f"The crew relay configuration {path} is missing.")
    if not stat.S_ISREG(info.st_mode):
        fail("The crew relay configuration must be a regular file.")
    if info.st_mode & 0o022:
        fail("The crew relay configuration must not be group- or world-writable.")
    if release_mode == "production" and info.st_uid != 0:
        fail("The production crew relay configuration must be owned by root.")
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        fail(f"The crew relay configuration is unreadable: {error}")
    roles = document.get("roles") if isinstance(document, dict) else None
    if document.get("schemaVersion") != 1 or not isinstance(roles, list):
        fail("The crew relay configuration has an unexpected shape.")
    origin = f"http://127.0.0.1:{host_port}"
    for role in roles:
        if (
            isinstance(role, dict)
            and role.get("role") == CREW_RELAY_LOGIN_CODES_ROLE
            and role.get("listen") == f"127.0.0.1:{MFA_LOOPBACK_PORT}"
            and any(
                isinstance(candidate, dict)
                and candidate.get("bindingId") == binding_id
                and candidate.get("origin") == origin
                for candidate in role.get("candidates", [])
            )
        ):
            return
    fail(
        "The crew relay does not forward login codes from 127.0.0.1:3220 to this "
        "binding on its host port."
    )


def validate_existing_mfa_sender_receipt(
    receipt_path: Path,
    configuration: dict[str, Any],
    payload: dict[str, Any],
    manifest_file_digest: str,
    repo_root: Path,
) -> str:
    expected_owner_uid = 0 if payload["mode"] == "production" else os.geteuid()
    receipt, _ = read_stable_private_canonical_json(
        receipt_path,
        "Installed Topomare MFA release receipt",
        expected_owner_uid,
        configuration["configGroupId"],
        expected_mode=0o440,
        maximum_bytes=8_193,
    )
    expected_keys = {
        "schemaVersion",
        "kind",
        "component",
        "releaseId",
        "sourceCommit",
        "version",
        "loopbackOrigin",
        "readinessHost",
        "readinessPath",
        "artifactSha256",
        "configurationSha256",
        "componentEvidence",
        "generatedAt",
        "receiptSha256",
    }
    if set(receipt) != expected_keys:
        fail("Installed Topomare MFA release receipt has an unexpected shape.")
    if (
        receipt.get("schemaVersion") != 1
        or receipt.get("kind") != "topomare-external-runtime-release"
        or receipt.get("component") != "wabp-mfa-sender"
        or receipt.get("loopbackOrigin") != "http://127.0.0.1:3220"
        or receipt.get("readinessHost") != "wabp-runtime.loopback.topomare.de"
        or receipt.get("readinessPath")
        != "/.well-known/topomare-mfa-runtime-readiness"
    ):
        fail("Installed Topomare MFA release receipt has an invalid fixed contract.")
    if (
        not isinstance(receipt.get("releaseId"), str)
        or EXTERNAL_RECEIPT_RELEASE_ID_RE.fullmatch(receipt["releaseId"]) is None
        or not isinstance(receipt.get("version"), str)
        or EXTERNAL_RECEIPT_VERSION_RE.fullmatch(receipt["version"]) is None
    ):
        fail("Installed Topomare MFA release receipt has invalid release metadata.")
    generated_at = receipt.get("generatedAt")
    if (
        not isinstance(generated_at, str)
        or EXTERNAL_RECEIPT_TIMESTAMP_RE.fullmatch(generated_at) is None
    ):
        fail("Installed Topomare MFA release receipt has an invalid timestamp.")
    try:
        canonical_timestamp = (
            datetime.fromisoformat(generated_at.replace("Z", "+00:00"))
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
        )
    except ValueError as error:
        fail(f"Installed Topomare MFA release receipt timestamp is invalid: {error}")
    if canonical_timestamp != generated_at:
        fail("Installed Topomare MFA release receipt timestamp is not canonical.")

    artifact_sha256 = manifest_file_digest.removeprefix("sha256:")
    configuration_sha256 = hashlib.sha256(
        canonical_json_bytes(configuration)
    ).hexdigest()
    gallery_boundary = piwigo_gallery_upload_boundary_evidence(repo_root)
    component_evidence = receipt.get("componentEvidence")
    delivery_routes = (
        component_evidence.get("deliveryRoutes")
        if isinstance(component_evidence, dict)
        else None
    )
    delivery_url = (
        delivery_routes[0].get("deliveryUrl")
        if isinstance(delivery_routes, list)
        and len(delivery_routes) == 2
        and isinstance(delivery_routes[0], dict)
        else None
    )
    if not isinstance(delivery_url, str):
        fail("Installed Topomare MFA release receipt has invalid delivery routes.")
    delivery_url = validate_mfa_delivery_url(delivery_url)
    expected_component_evidence = {
        "deliveryRoutes": [
            {
                "deliveryUrl": delivery_url,
                "purpose": "TOPOMARE_LOGIN_OTP",
                "idempotencyKeyFormat": "base64url-43",
            },
            {
                "deliveryUrl": mfa_password_recovery_delivery_url(delivery_url),
                "purpose": "TOPOMARE_PASSWORD_RECOVERY_OTP",
                "idempotencyKeyFormat": "password-recovery-plus-base64url-43",
            },
        ],
        "requestSchemaVersion": 2,
        "acceptedLocales": ["pt-PT", "en"],
        "authorization": "bearer-private-file",
        "recipientFormat": "e164",
        "codeFormat": "ascii-8-digits",
        "expiresInSeconds": 300,
        "successStatus": 204,
        "imageManifestSha256": artifact_sha256,
        "piwigoGalleryBoundaryContractId": gallery_boundary["contractId"],
        "piwigoGalleryBoundarySha256": gallery_boundary["sha256"],
    }
    if (
        receipt.get("sourceCommit") != payload["sourceCommit"]
        or receipt.get("artifactSha256") != artifact_sha256
        or receipt.get("configurationSha256") != configuration_sha256
        or receipt.get("componentEvidence") != expected_component_evidence
    ):
        fail(
            "Installed Topomare MFA release receipt does not bind the exact "
            "release manifest and receiver configuration."
        )
    receipt_sha256 = receipt.get("receiptSha256")
    if (
        not isinstance(receipt_sha256, str)
        or BARE_SHA256_RE.fullmatch(receipt_sha256) is None
    ):
        fail("Installed Topomare MFA release receipt self-digest is invalid.")
    receipt_body = {
        name: value for name, value in receipt.items() if name != "receiptSha256"
    }
    if hashlib.sha256(canonical_json_bytes(receipt_body)).hexdigest() != receipt_sha256:
        fail("Installed Topomare MFA release receipt self-digest is invalid.")
    return receipt_sha256


def resolve_operator_mfa_sender_receipt(
    rendered: dict[str, Any],
    payload: dict[str, Any],
    manifest_file_digest: str,
    repo_root: Path,
) -> Path | None:
    services = rendered.get("services")
    if not isinstance(services, dict):
        fail("Canonical Compose render has no service mapping.")
    operator_console = services.get("operator-console")
    if not isinstance(operator_console, dict):
        fail("Canonical Compose render has no operator-console service.")
    operator_environment = environment_map(operator_console, "operator-console")
    config_gid = operator_environment.get(
        "WABP_RUNTIME_TOPOMARE_MFA_WHATSAPP_CONFIG_GID"
    )
    if config_gid in (None, ""):
        return None
    if not isinstance(config_gid, str):
        fail("Rendered operator-console MFA launch metadata must use string values.")

    descriptor_raw = operator_environment.get(
        "WABP_OPERATOR_RUNTIME_DESCRIPTOR_FILE"
    )
    selected_env_file = operator_environment.get("BOT_ENV_FILE")
    if not isinstance(descriptor_raw, str) or not descriptor_raw.strip():
        fail("MFA receipt selection requires WABP_OPERATOR_RUNTIME_DESCRIPTOR_FILE.")
    if (
        not isinstance(selected_env_file, str)
        or ACCOUNT_ENV_FILE_RE.fullmatch(selected_env_file) is None
    ):
        fail("MFA receipt selection requires one named BOT_ENV_FILE.")
    descriptor_path = Path(descriptor_raw)
    descriptor_mounts = [
        volume
        for volume in operator_console.get("volumes", [])
        if isinstance(volume, dict)
        and volume.get("type") == "bind"
        and volume.get("source") == descriptor_raw
        and volume.get("target") == f"/app/{selected_env_file}"
    ]
    if len(descriptor_mounts) != 1:
        fail(
            "MFA receipt selection requires the exact selected runtime descriptor mount."
        )

    account_values = read_stable_private_runtime_descriptor(descriptor_path)
    for name in TOPOMARE_MFA_RUNTIME_DEPLOYMENT_KEYS:
        value = operator_environment.get(f"WABP_RUNTIME_{name}")
        if not isinstance(value, str):
            fail(f"Rendered operator-console launch metadata {name} must be a string.")
        account_values[name] = value.strip()
    piwigo_gid = operator_environment.get("PIWIGO_WABP_CONFIG_GID")
    if isinstance(piwigo_gid, str):
        account_values["PIWIGO_WABP_CONFIG_GID"] = piwigo_gid.strip()
    piwigo_host_directory = operator_environment.get(
        "WABP_RUNTIME_PIWIGO_WABP_CONFIG_DIR"
    )
    if isinstance(piwigo_host_directory, str):
        account_values["PIWIGO_WABP_CONFIG_DIR"] = piwigo_host_directory.strip()

    configured_raw = required_account_value(
        account_values, "TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE"
    )
    configured_path = Path(configured_raw)
    if (
        not configured_path.is_absolute()
        or os.path.normpath(configured_raw) != configured_raw
        or MFA_RUNTIME_RECEIPT_NAME_RE.fullmatch(configured_path.name) is None
    ):
        fail(
            "Configured Topomare MFA receipt must be one canonical release-receipt path."
        )
    receipt_root = configured_path.parent
    if (
        payload["mode"] == "production"
        and receipt_root != MFA_RUNTIME_RECEIPT_PRODUCTION_ROOT
    ):
        fail(
            "Production Topomare MFA receipt selection is outside the protected receipt root."
        )

    configuration = mfa_sender_configuration(
        account_values,
        configured_path,
        payload["mode"],
        require_new_receipt=False,
    )
    try:
        validate_existing_mfa_sender_receipt(
            configured_path,
            configuration,
            payload,
            manifest_file_digest,
            repo_root,
        )
        return configured_path
    except ManifestError:
        pass

    try:
        entries = list(receipt_root.iterdir())
    except OSError as error:
        fail(f"Cannot inspect protected Topomare MFA receipt directory: {error}")
    if len(entries) > 512:
        fail("Protected Topomare MFA receipt directory exceeds the selection limit.")
    matches: list[Path] = []
    for candidate in sorted(entries):
        if (
            candidate == configured_path
            or MFA_RUNTIME_RECEIPT_NAME_RE.fullmatch(candidate.name) is None
        ):
            continue
        try:
            validate_existing_mfa_sender_receipt(
                candidate,
                configuration,
                payload,
                manifest_file_digest,
                repo_root,
            )
        except ManifestError:
            continue
        matches.append(candidate)
    if not matches:
        fail(
            "No protected Topomare MFA receipt binds the selected runtime and "
            "verified release manifest."
        )
    if len(matches) != 1:
        fail(
            "Multiple protected Topomare MFA receipts bind the selected runtime "
            "and verified release manifest; selection is ambiguous."
        )
    return matches[0]


def open_strict_private_plan_directory(
    path_value: Path,
    expected_owner_uid: int,
    expected_group_gid: int,
) -> int:
    raw = str(path_value)
    if not path_value.is_absolute() or os.path.normpath(raw) != raw:
        fail("Topomare MFA runtime-config plan directory path is invalid.")
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
    no_follow = getattr(os, "O_NOFOLLOW", 0)
    descriptor: int | None = None
    try:
        descriptor = os.open(path_value.anchor, flags | no_follow)
        for component in path_value.parts[1:]:
            next_descriptor = os.open(
                component,
                flags | no_follow,
                dir_fd=descriptor,
            )
            os.close(descriptor)
            descriptor = next_descriptor
        metadata = os.fstat(descriptor)
        if (
            not stat.S_ISDIR(metadata.st_mode)
            or stat.S_IMODE(metadata.st_mode) != 0o700
            or metadata.st_uid != expected_owner_uid
            or metadata.st_gid != expected_group_gid
        ):
            os.close(descriptor)
            descriptor = None
            fail(
                "Topomare MFA runtime-config plan directory must be an exact "
                "private 0700 directory with the required owner."
            )
        return descriptor
    except OSError as error:
        if descriptor is not None:
            os.close(descriptor)
        fail(
            "Cannot open the Topomare MFA runtime-config plan directory "
            f"without following symlinks: {error}"
        )


def validate_mfa_runtime_config_plan_host_path(
    path_value: Path,
    release_mode: str,
    action: str,
) -> tuple[Path, str, int, int]:
    raw = str(path_value)
    if (
        not path_value.is_absolute()
        or os.path.normpath(raw) != raw
        or ":" in raw
    ):
        fail("Topomare MFA runtime-config --plan-file must be an exact absolute path.")
    if MFA_RUNTIME_CONFIG_PLAN_NAME_RE.fullmatch(path_value.name) is None:
        fail(
            "Topomare MFA runtime-config plan filename must have a 3-128 "
            "character safe stem ending in .json."
        )
    if release_mode == "production" and path_value.parent != MFA_RUNTIME_CONFIG_PLAN_HOST_ROOT:
        fail(
            "Production Topomare MFA runtime-config plans must be direct children "
            f"of {MFA_RUNTIME_CONFIG_PLAN_HOST_ROOT}."
        )
    expected_owner_uid = 62_003 if release_mode == "production" else os.geteuid()
    expected_group_gid = 62_003 if release_mode == "production" else os.getegid()
    directory_descriptor = open_strict_private_plan_directory(
        path_value.parent,
        expected_owner_uid,
        expected_group_gid,
    )
    try:
        try:
            metadata = os.stat(
                path_value.name,
                dir_fd=directory_descriptor,
                follow_symlinks=False,
            )
        except FileNotFoundError:
            metadata = None
        if action == "plan":
            if metadata is not None:
                fail(
                    "Topomare MFA runtime-config plan must not exist before "
                    "the O_EXCL plan operation."
                )
        elif metadata is None:
            fail("Topomare MFA runtime-config apply/rollback plan is missing.")
        elif (
            not stat.S_ISREG(metadata.st_mode)
            or stat.S_IMODE(metadata.st_mode) != 0o400
            or metadata.st_nlink != 1
            or metadata.st_uid != expected_owner_uid
            or metadata.st_gid != expected_group_gid
        ):
            fail(
                "Topomare MFA runtime-config apply/rollback plan must be an "
                "exact private 0400 single-link regular file."
            )
    finally:
        os.close(directory_descriptor)
    container_path = str(MFA_RUNTIME_CONFIG_PLAN_ROOT / path_value.name)
    return path_value.parent, container_path, expected_owner_uid, expected_group_gid


def validate_private_mfa_runtime_config_plan(
    path_value: Path,
    expected_owner_uid: int,
    expected_group_gid: int,
    expected_plan_sha256: str | None,
) -> dict[str, Any]:
    plan, _ = read_stable_private_canonical_json(
        path_value,
        "Topomare MFA runtime-config plan",
        expected_owner_uid,
        expected_group_gid,
        expected_mode=0o400,
    )
    plan_sha256 = plan.get("planSha256")
    if (
        not isinstance(plan_sha256, str)
        or BARE_SHA256_RE.fullmatch(plan_sha256) is None
    ):
        fail("Topomare MFA runtime-config plan self-digest is invalid.")
    plan_body = {name: value for name, value in plan.items() if name != "planSha256"}
    if hashlib.sha256(canonical_json_bytes(plan_body)).hexdigest() != plan_sha256:
        fail("Topomare MFA runtime-config plan self-digest is invalid.")
    if expected_plan_sha256 is not None and plan_sha256 != expected_plan_sha256:
        fail("Topomare MFA runtime-config plan does not match the expected digest.")
    for name in ("beforeConfigSha256", "afterConfigSha256"):
        value = plan.get(name)
        if not isinstance(value, str) or BARE_SHA256_RE.fullmatch(value) is None:
            fail("Topomare MFA runtime-config plan has an invalid config digest.")
    release_evidence = plan.get("releaseEvidence")
    if not isinstance(release_evidence, dict):
        fail("Topomare MFA runtime-config plan has invalid release evidence.")
    release_receipt_sha256 = release_evidence.get("releaseReceiptSha256")
    if (
        not isinstance(release_receipt_sha256, str)
        or BARE_SHA256_RE.fullmatch(release_receipt_sha256) is None
    ):
        fail("Topomare MFA runtime-config plan has invalid release evidence.")
    return plan


def validate_mfa_runtime_config_sync_result(
    raw: bytes,
    action: str,
    expected_plan_sha256: str | None,
    expected_release_receipt_sha256: str,
    expected_plan: dict[str, Any] | None,
) -> dict[str, Any]:
    if not 1 <= len(raw) <= 16 * 1024:
        fail("Topomare MFA runtime-config tool returned an invalid result.")
    try:
        result = json.loads(
            raw.decode("utf-8"), object_pairs_hook=reject_duplicate_keys
        )
    except (UnicodeDecodeError, json.JSONDecodeError):
        fail("Topomare MFA runtime-config tool returned an invalid result.")
    expected_keys = {
        "schemaVersion",
        "kind",
        "operation",
        "outcome",
        "keyCount",
        "planSha256",
        "beforeConfigSha256",
        "afterConfigSha256",
        "releaseReceiptSha256",
        "completedAt",
        "resultSha256",
    }
    if not isinstance(result, dict) or set(result) != expected_keys:
        fail("Topomare MFA runtime-config tool returned an invalid result.")
    allowed_outcomes = {
        "plan": {"changed"},
        "apply": {"changed", "already_applied"},
        "rollback": {"restored", "already_rolled_back"},
    }
    if (
        result.get("schemaVersion") != 1
        or result.get("kind")
        != "wabp-topomare-mfa-runtime-binding-config-result"
        or result.get("operation") != action
        or result.get("outcome") not in allowed_outcomes[action]
        or result.get("keyCount") != 8
        or result.get("releaseReceiptSha256")
        != expected_release_receipt_sha256
    ):
        fail("Topomare MFA runtime-config tool returned an invalid result.")
    for name in (
        "planSha256",
        "beforeConfigSha256",
        "afterConfigSha256",
        "releaseReceiptSha256",
        "resultSha256",
    ):
        value = result.get(name)
        if not isinstance(value, str) or BARE_SHA256_RE.fullmatch(value) is None:
            fail("Topomare MFA runtime-config tool returned an invalid result.")
    if (
        expected_plan_sha256 is not None
        and result["planSha256"] != expected_plan_sha256
    ):
        fail("Topomare MFA runtime-config tool result has the wrong plan digest.")
    if expected_plan is not None and (
        result["planSha256"] != expected_plan.get("planSha256")
        or result["beforeConfigSha256"]
        != expected_plan.get("beforeConfigSha256")
        or result["afterConfigSha256"]
        != expected_plan.get("afterConfigSha256")
    ):
        fail("Topomare MFA runtime-config tool result does not match its plan.")
    completed_at = result.get("completedAt")
    if (
        not isinstance(completed_at, str)
        or EXTERNAL_RECEIPT_TIMESTAMP_RE.fullmatch(completed_at) is None
    ):
        fail("Topomare MFA runtime-config tool returned an invalid result.")
    try:
        canonical_completed_at = (
            datetime.fromisoformat(completed_at.replace("Z", "+00:00"))
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
        )
    except ValueError:
        fail("Topomare MFA runtime-config tool returned an invalid result.")
    if canonical_completed_at != completed_at:
        fail("Topomare MFA runtime-config tool returned an invalid result.")
    result_body = {
        name: value for name, value in result.items() if name != "resultSha256"
    }
    if hashlib.sha256(canonical_json_bytes(result_body)).hexdigest() != result["resultSha256"]:
        fail("Topomare MFA runtime-config tool result self-digest is invalid.")
    if raw != canonical_json_bytes(result) + b"\n":
        fail("Topomare MFA runtime-config tool result bytes are not canonical.")
    return result


def validate_mfa_sender_compose_mounts(
    rendered: dict[str, Any], account_values: dict[str, str]
) -> None:
    services = rendered.get("services")
    if not isinstance(services, dict):
        fail("Account Compose render has no services for MFA mount validation.")
    expected = {
        "/run/wabp-topomare-mfa/bearer-token": account_values[
            "TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_HOST_FILE"
        ],
        "/run/wabp-topomare-mfa/fingerprint-key": account_values[
            "TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_HOST_FILE"
        ],
        "/run/wabp-topomare-mfa/runtime-release-receipt.json": account_values[
            "TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE"
        ],
    }
    config_gid = account_values["TOPOMARE_MFA_WHATSAPP_CONFIG_GID"]
    for service_name, service in services.items():
        if not isinstance(service, dict):
            fail(f"Rendered account service {service_name} is invalid.")
        environment = environment_map(service, service_name)
        mfa_environment = {
            name for name in environment if name.startswith("TOPOMARE_MFA_WHATSAPP_")
        }
        volumes = service.get("volumes", [])
        if not isinstance(volumes, list):
            fail(f"Rendered account service {service_name} volumes are invalid.")
        receiver_mount_entries = [
            volume
            for volume in volumes
            if isinstance(volume, dict) and volume.get("target") in expected
        ]
        receiver_mounts = {
            volume.get("target"): volume for volume in receiver_mount_entries
        }
        group_add = service.get("group_add", [])
        if not isinstance(group_add, list):
            fail(f"Rendered account service {service_name} group_add is invalid.")
        receiver_group_present = config_gid in {str(value) for value in group_add}
        if service_name != "bot":
            if receiver_mounts or mfa_environment or receiver_group_present:
                fail(
                    f"Rendered account service {service_name} must not receive "
                    "Topomare MFA configuration or mounts."
                )
            continue
        if not receiver_group_present:
            fail("Rendered account bot does not have the dedicated MFA configuration group.")
        expected_environment = {
            "TOPOMARE_MFA_WHATSAPP_CONFIG_GID": config_gid,
            "TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE": (
                "/run/wabp-topomare-mfa/bearer-token"
            ),
            "TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE": (
                "/run/wabp-topomare-mfa/fingerprint-key"
            ),
            "TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE": (
                "/run/wabp-topomare-mfa/runtime-release-receipt.json"
            ),
            "TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT": account_values.get(
                "TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT", "5"
            ),
            "TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT": account_values.get(
                "TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT", "60"
            ),
            "TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS": account_values.get(
                "TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS", "600"
            ),
            "TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS": account_values.get(
                "TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS", "2500"
            ),
            "TOPOMARE_MFA_WHATSAPP_VIA_CREW_RELAY": account_values.get(
                "TOPOMARE_MFA_WHATSAPP_VIA_CREW_RELAY", ""
            ).strip() or "false",
        }
        if mfa_environment != set(expected_environment):
            fail("Rendered account bot MFA receiver environment is not exact.")
        if any(
            environment.get(name) != value
            for name, value in expected_environment.items()
        ):
            fail("Rendered account bot does not have the exact MFA receiver environment.")
        if (
            len(receiver_mount_entries) != len(expected)
            or set(receiver_mounts) != set(expected)
        ):
            fail("Rendered account bot does not have the exact three MFA mounts.")
        for target, source in expected.items():
            mount = receiver_mounts[target]
            bind = mount.get("bind", {})
            if (
                mount.get("type") != "bind"
                or mount.get("source") != source
                or mount.get("read_only") is not True
                or not isinstance(bind, dict)
                or bind.get("create_host_path", False) is not False
            ):
                fail(f"Rendered account bot MFA mount {target} is not exact and read-only.")


def validate_mfa_delivery_url(value: str) -> str:
    expected = tuple(f"{origin}{MFA_LOGIN_PATH}" for origin in MFA_DELIVERY_ORIGINS)
    if value not in expected:
        fail(
            "Topomare MFA WhatsApp delivery URL must use exactly the canonical "
            "443 listener or the retained legacy 8443 rollback listener."
        )
    try:
        parsed = urlsplit(value)
    except ValueError as error:
        fail(f"Topomare MFA WhatsApp delivery URL is invalid: {error}")
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path != MFA_LOGIN_PATH
        or parsed.query
        or parsed.fragment
    ):
        fail(
            "Topomare MFA WhatsApp delivery URL must be one private HTTPS URL "
            "with the exact /v1/whatsapp/topomare-login-otp path."
        )
    return value


def mfa_password_recovery_delivery_url(delivery_url: str) -> str:
    normalized = validate_mfa_delivery_url(delivery_url)
    return f"{normalized.removesuffix(MFA_LOGIN_PATH)}{MFA_PASSWORD_RECOVERY_PATH}"


def mfa_account_descriptor(args: argparse.Namespace, repo_root: Path) -> tuple[Path, dict[str, str]]:
    selected_root = getattr(args, "env_root", None)
    if selected_root is None:
        env_path = strict_account_env_path(repo_root, args.env_file)
        return env_path, parse_account_env(env_path)
    env_root = selected_root.resolve()
    if args.mode == "production" and env_root != PRODUCTION_RUNTIME_CONFIG_ROOT:
        fail("Production MFA tools require the canonical private runtime root.")
    env_path = strict_account_env_path(env_root, args.env_file)
    return env_path, read_stable_private_runtime_descriptor(
        env_path, expected_owner_uid=62003 if args.mode == "production" else os.geteuid()
    )


def mfa_sender_receipt_command(args: argparse.Namespace) -> None:
    repo_root = args.repo_root.resolve()
    output_path = args.output.resolve()
    payload, file_digest, release_env = verify_manifest(
        args.manifest.resolve(),
        repo_root,
        required_mode=args.mode,
        expected_manifest_digest=args.manifest_sha256,
    )
    if not EXTERNAL_RECEIPT_COMMIT_RE.fullmatch(payload["sourceCommit"]):
        fail("Topomare external runtime receipts require a 40-hex source commit.")
    if not EXTERNAL_RECEIPT_RELEASE_ID_RE.fullmatch(args.release_id):
        fail("Topomare external runtime release ID is invalid.")
    if not EXTERNAL_RECEIPT_VERSION_RE.fullmatch(args.version):
        fail("Topomare external runtime release version is invalid.")
    generated_at = args.generated_at or (
        datetime.now(timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )
    if not EXTERNAL_RECEIPT_TIMESTAMP_RE.fullmatch(generated_at):
        fail("Topomare external runtime generatedAt must be an exact millisecond UTC timestamp.")
    try:
        if (
            datetime.fromisoformat(generated_at.replace("Z", "+00:00"))
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
            != generated_at
        ):
            fail("Topomare external runtime generatedAt is not canonical.")
    except ValueError as error:
        fail(f"Topomare external runtime generatedAt is invalid: {error}")

    env_path, account_values = mfa_account_descriptor(args, repo_root)
    project_name, session_id, binding_id, account_id = validate_account_env(
        account_values
    )
    release_env["WABP_RELEASE_IMAGE_MANIFEST"] = str(args.manifest.resolve())
    release_env["WABP_RELEASE_IMAGE_MANIFEST_SHA256"] = file_digest
    release_env["WABP_RELEASE_MODE"] = payload["mode"]
    release_env["WABP_RELEASE_SOURCE_COMMIT"] = payload["sourceCommit"]
    release_env["WABP_MANAGED_RUNTIME_LAUNCH_MODE"] = "release"
    release_env["BOT_ENV_FILE"] = env_path.name
    release_env["COMPOSE_PROJECT_NAME"] = project_name
    release_env["WHATSAPP_SESSION_ID"] = session_id
    release_env["RUNTIME_BINDING_ID"] = binding_id
    release_env["WHATSAPP_ACCOUNT_ID"] = account_id
    environment = account_compose_environment(repo_root, release_env, account_values)
    configuration = mfa_sender_configuration(
        account_values, output_path, payload["mode"]
    )
    rendered = render_and_validate_account_compose(
        payload,
        repo_root,
        env_path,
        project_name,
        environment,
        (session_id, binding_id, account_id),
    )
    validate_mfa_sender_compose_mounts(rendered, account_values)
    configuration_sha256 = hashlib.sha256(
        canonical_json_bytes(configuration)
    ).hexdigest()
    gallery_boundary = piwigo_gallery_upload_boundary_evidence(repo_root)
    artifact_sha256 = file_digest.removeprefix("sha256:")
    delivery_url = validate_mfa_delivery_url(args.delivery_url)
    body: dict[str, Any] = {
        "schemaVersion": 1,
        "kind": "topomare-external-runtime-release",
        "component": "wabp-mfa-sender",
        "releaseId": args.release_id,
        "sourceCommit": payload["sourceCommit"],
        "version": args.version,
        "loopbackOrigin": "http://127.0.0.1:3220",
        "readinessHost": "wabp-runtime.loopback.topomare.de",
        "readinessPath": "/.well-known/topomare-mfa-runtime-readiness",
        "artifactSha256": artifact_sha256,
        "configurationSha256": configuration_sha256,
        "componentEvidence": {
            "deliveryRoutes": [
                {
                    "deliveryUrl": delivery_url,
                    "purpose": "TOPOMARE_LOGIN_OTP",
                    "idempotencyKeyFormat": "base64url-43",
                },
                {
                    "deliveryUrl": mfa_password_recovery_delivery_url(delivery_url),
                    "purpose": "TOPOMARE_PASSWORD_RECOVERY_OTP",
                    "idempotencyKeyFormat": (
                        "password-recovery-plus-base64url-43"
                    ),
                },
            ],
            "requestSchemaVersion": 2,
            "acceptedLocales": ["pt-PT", "en"],
            "authorization": "bearer-private-file",
            "recipientFormat": "e164",
            "codeFormat": "ascii-8-digits",
            "expiresInSeconds": 300,
            "successStatus": 204,
            "imageManifestSha256": artifact_sha256,
            "piwigoGalleryBoundaryContractId": gallery_boundary["contractId"],
            "piwigoGalleryBoundarySha256": gallery_boundary["sha256"],
        },
        "generatedAt": generated_at,
    }
    receipt = {
        **body,
        "receiptSha256": hashlib.sha256(canonical_json_bytes(body)).hexdigest(),
    }
    write_new_group_readable_receipt(
        output_path,
        canonical_manifest_bytes(receipt),
        0 if payload["mode"] == "production" else os.geteuid(),
        configuration["configGroupId"],
    )
    print(
        json.dumps(
            {
                "receipt": str(output_path),
                "receiptSha256": receipt["receiptSha256"],
            },
            sort_keys=True,
        )
    )


def mfa_runtime_config_sync_command(args: argparse.Namespace) -> None:
    if args.action == "plan":
        if args.expected_plan_sha256 is not None:
            fail("The plan action rejects --expected-plan-sha256.")
        expected_plan_sha256 = None
    else:
        expected_plan_sha256 = args.expected_plan_sha256
        if (
            not isinstance(expected_plan_sha256, str)
            or BARE_SHA256_RE.fullmatch(expected_plan_sha256) is None
        ):
            fail(
                "The apply and rollback actions require one lowercase "
                "64-hex --expected-plan-sha256."
            )

    repo_root = args.repo_root.resolve()
    manifest_path = args.manifest.resolve()
    payload, file_digest, release_env = verify_manifest(
        manifest_path,
        repo_root,
        required_mode=args.mode,
        expected_manifest_digest=args.manifest_sha256,
    )
    env_path, account_values = mfa_account_descriptor(args, repo_root)
    project_name, session_id, binding_id, account_id = validate_account_env(
        account_values
    )
    release_env["WABP_RELEASE_IMAGE_MANIFEST"] = str(manifest_path)
    release_env["WABP_RELEASE_IMAGE_MANIFEST_SHA256"] = file_digest
    release_env["WABP_RELEASE_MODE"] = payload["mode"]
    release_env["WABP_RELEASE_SOURCE_COMMIT"] = payload["sourceCommit"]
    release_env["WABP_MANAGED_RUNTIME_LAUNCH_MODE"] = "release"
    release_env["BOT_ENV_FILE"] = env_path.name
    release_env["COMPOSE_PROJECT_NAME"] = project_name
    release_env["WHATSAPP_SESSION_ID"] = session_id
    release_env["RUNTIME_BINDING_ID"] = binding_id
    release_env["WHATSAPP_ACCOUNT_ID"] = account_id
    environment = account_compose_environment(repo_root, release_env, account_values)

    (
        plan_host_directory,
        plan_container_path,
        plan_owner_uid,
        plan_group_gid,
    ) = validate_mfa_runtime_config_plan_host_path(
        args.plan_file,
        payload["mode"],
        args.action,
    )
    approved_plan: dict[str, Any] | None = None
    if args.action != "plan":
        approved_plan = validate_private_mfa_runtime_config_plan(
            args.plan_file,
            plan_owner_uid,
            plan_group_gid,
            expected_plan_sha256,
        )

    receipt_host_path = Path(
        required_account_value(
            account_values, "TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE"
        )
    )
    if (
        not receipt_host_path.is_absolute()
        or os.path.normpath(str(receipt_host_path)) != str(receipt_host_path)
    ):
        fail(
            "TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE must be one "
            "exact absolute path."
        )
    configuration = mfa_sender_configuration(
        account_values,
        receipt_host_path,
        payload["mode"],
        require_new_receipt=False,
    )
    rendered = render_and_validate_account_compose(
        payload,
        repo_root,
        env_path,
        project_name,
        environment,
        (session_id, binding_id, account_id),
    )
    validate_mfa_sender_compose_mounts(rendered, account_values)
    release_receipt_sha256 = validate_existing_mfa_sender_receipt(
        receipt_host_path,
        configuration,
        payload,
        file_digest,
        repo_root,
    )

    if approved_plan is not None:
        if (
            approved_plan["releaseEvidence"]["releaseReceiptSha256"]
            != release_receipt_sha256
        ):
            fail(
                "Topomare MFA runtime-config plan does not bind the installed "
                "release receipt."
            )

    # Close the source/manifest check window before the only mutating boundary.
    if git_head(repo_root) != payload["sourceCommit"]:
        fail("Source HEAD changed while runtime-config sync was being verified.")
    require_clean_checkout(repo_root)
    _, current_manifest_bytes = load_manifest(manifest_path)
    if sha256_digest(current_manifest_bytes) != file_digest:
        fail("Release manifest changed while runtime-config sync was being verified.")
    if compose_file_digests(repo_root) != payload["compose"]["fileSha256s"]:
        fail("Canonical Compose files changed while runtime-config sync was being verified.")

    mount_mode = "rw" if args.action == "plan" else "ro"
    tool_arguments = [
        "--mode",
        args.action,
        "--plan-file",
        plan_container_path,
    ]
    if expected_plan_sha256 is not None:
        tool_arguments.extend(
            ["--expected-plan-sha256", expected_plan_sha256]
        )
    command = canonical_account_compose_argv(
        repo_root,
        env_path,
        project_name,
        environment,
        profiles=["account-runtime"],
        security_overlay=validate_security_overlay(args.security_overlay, args.mode),
        subcommand=[
            "run",
            "--rm",
            "--no-deps",
            "--pull",
            "never",
            "-T",
            "--volume",
            f"{plan_host_directory}:{MFA_RUNTIME_CONFIG_PLAN_ROOT}:{mount_mode}",
            "bot",
            "npm",
            "run",
            "--silent",
            "config:sync-topomare-mfa-runtime-binding",
            "--",
            *tool_arguments,
        ],
    )
    try:
        completed = subprocess.run(
            resolved_command(command, environment),
            cwd=repo_root,
            env=environment,
            capture_output=True,
            check=False,
        )
    except OSError as error:
        fail(f"Could not execute the private runtime-config sync container: {error}")
    if completed.returncode != 0:
        fail("The private Topomare MFA runtime-config sync container failed closed.")

    result = validate_mfa_runtime_config_sync_result(
        completed.stdout,
        args.action,
        expected_plan_sha256,
        release_receipt_sha256,
        approved_plan,
    )
    if args.action == "plan":
        installed_plan = validate_private_mfa_runtime_config_plan(
            args.plan_file,
            plan_owner_uid,
            plan_group_gid,
            result["planSha256"],
        )
        if (
            installed_plan["planSha256"] != result["planSha256"]
            or installed_plan["releaseEvidence"]["releaseReceiptSha256"]
            != release_receipt_sha256
        ):
            fail("Topomare MFA runtime-config plan/result digest mismatch.")
        validate_mfa_runtime_config_sync_result(
            completed.stdout,
            args.action,
            result["planSha256"],
            release_receipt_sha256,
            installed_plan,
        )
    else:
        installed_plan = validate_private_mfa_runtime_config_plan(
            args.plan_file,
            plan_owner_uid,
            plan_group_gid,
            expected_plan_sha256,
        )
        if installed_plan != approved_plan:
            fail("Topomare MFA runtime-config plan changed during the operation.")
    if validate_existing_mfa_sender_receipt(
        receipt_host_path,
        configuration,
        payload,
        file_digest,
        repo_root,
    ) != release_receipt_sha256:
        fail("Installed Topomare MFA release receipt changed during the operation.")
    sys.stdout.buffer.write(canonical_json_bytes(result) + b"\n")


def path_argument(value: str) -> Path:
    return Path(value)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Record and enforce exact, locally available WABP release images and "
            "the canonical rendered Compose model."
        )
    )
    subparsers = parser.add_subparsers(dest="subcommand", required=True)

    record = subparsers.add_parser(
        "record", help="Record exact local image IDs in a new manifest."
    )
    record.add_argument("--mode", choices=MODES, required=True)
    record.add_argument("--output", type=path_argument, required=True)
    record.add_argument("--application-ref", required=True)
    record.add_argument("--operator-console-ref", required=True)
    record.add_argument("--repo-root", type=path_argument, default=Path.cwd())
    record.set_defaults(handler=record_command)

    verify = subparsers.add_parser(
        "verify", help="Verify manifest bytes, source, images, and Compose model."
    )
    verify.add_argument("--manifest", type=path_argument, required=True)
    verify.add_argument("--mode", choices=MODES)
    verify.add_argument(
        "--manifest-sha256",
        default=os.environ.get("WABP_RELEASE_IMAGE_MANIFEST_SHA256"),
        help=(
            "Detached sha256:<64-hex> digest retained in release evidence; "
            "mandatory in production."
        ),
    )
    verify.add_argument("--repo-root", type=path_argument, default=Path.cwd())
    verify.set_defaults(handler=verify_command)

    run = subparsers.add_parser(
        "run",
        help=(
            "Verify the release, inject exact refs, and replace this process with "
            "canonical Compose up."
        ),
    )
    run.add_argument("--manifest", type=path_argument, required=True)
    run.add_argument("--mode", choices=MODES, required=True)
    run.add_argument(
        "--manifest-sha256",
        default=os.environ.get("WABP_RELEASE_IMAGE_MANIFEST_SHA256"),
        help=(
            "Detached sha256:<64-hex> digest retained in release evidence; "
            "mandatory in production."
        ),
    )
    run.add_argument("--repo-root", type=path_argument, default=Path.cwd())
    run.add_argument("--security-overlay", type=path_argument)
    run.add_argument("--coordinated-release-digest")
    run.add_argument("command", nargs=argparse.REMAINDER)
    run.set_defaults(handler=run_command)

    account_run = subparsers.add_parser(
        "account-run",
        help=(
            "Verify the release and a reviewed named-account env file, then "
            "execute one fixed container lifecycle operation through the host "
            "recovery path."
        ),
    )
    account_run.add_argument("--manifest", type=path_argument, required=True)
    account_run.add_argument("--mode", choices=MODES, required=True)
    account_run.add_argument(
        "--manifest-sha256",
        default=os.environ.get("WABP_RELEASE_IMAGE_MANIFEST_SHA256"),
        help=(
            "Detached sha256:<64-hex> release-evidence digest; mandatory in "
            "production."
        ),
    )
    account_run.add_argument("--repo-root", type=path_argument, default=Path.cwd())
    account_run.add_argument("--security-overlay", type=path_argument)
    account_run.add_argument("--coordinated-release-digest")
    account_run.add_argument(
        "--env-root",
        type=path_argument,
        default=Path.cwd(),
        help="Directory containing mutable .env.bot-<safe-id> runtime descriptors.",
    )
    account_run.add_argument("--env-file", type=path_argument, required=True)
    account_run.add_argument("--expected-runtime-binding-id")
    account_run.add_argument(
        "--action",
        choices=("start", "stop", "restart", "recycle", "migrate", "status"),
        required=True,
    )
    account_run.set_defaults(handler=account_run_command)

    console_run = subparsers.add_parser(
        "console-run",
        help=(
            "Verify the release and control only the operator console and its "
            "console companion; account bot runtimes remain independent."
        ),
    )
    console_run.add_argument("--manifest", type=path_argument, required=True)
    console_run.add_argument("--mode", choices=MODES, required=True)
    console_run.add_argument(
        "--manifest-sha256",
        default=os.environ.get("WABP_RELEASE_IMAGE_MANIFEST_SHA256"),
        help="Detached sha256:<64-hex> release-evidence digest.",
    )
    console_run.add_argument("--repo-root", type=path_argument, default=Path.cwd())
    console_run.add_argument("--security-overlay", type=path_argument)
    console_run.add_argument("--coordinated-release-digest")
    console_run.add_argument("--action", choices=("start", "stop", "status"), required=True)
    console_run.set_defaults(handler=console_run_command)

    coordinated_backup = subparsers.add_parser(
        "coordinated-backup",
        help=(
            "Stop every reviewed WABP writer, prove only healthy PostgreSQL and "
            "Redis remain, run the official backup, and emit a root-owned receipt."
        ),
    )
    coordinated_backup.add_argument("--manifest", type=path_argument, required=True)
    coordinated_backup.add_argument("--mode", choices=MODES, required=True)
    coordinated_backup.add_argument(
        "--manifest-sha256",
        default=os.environ.get("WABP_RELEASE_IMAGE_MANIFEST_SHA256"),
        help="Detached sha256:<64-hex> WABP image-manifest digest.",
    )
    coordinated_backup.add_argument("--repo-root", type=path_argument, default=Path.cwd())
    coordinated_backup.add_argument("--security-overlay", type=path_argument)
    coordinated_backup.add_argument("--coordinated-release-digest", required=True)
    coordinated_backup.add_argument(
        "--env-root",
        type=path_argument,
        default=PRODUCTION_RUNTIME_CONFIG_ROOT,
    )
    coordinated_backup.add_argument(
        "--receipt-root",
        type=path_argument,
        default=PRODUCTION_BACKUP_RECEIPT_ROOT,
    )
    coordinated_backup.add_argument("--reason", required=True)
    coordinated_backup.set_defaults(handler=coordinated_backup_command)

    mfa_sender_receipt = subparsers.add_parser(
        "mfa-receipt",
        help=(
            "Verify one release-managed account runtime and emit the exact "
            "Topomare WABP MFA sender external-runtime receipt."
        ),
    )
    mfa_sender_receipt.add_argument("--manifest", type=path_argument, required=True)
    mfa_sender_receipt.add_argument("--mode", choices=MODES, required=True)
    mfa_sender_receipt.add_argument(
        "--manifest-sha256",
        default=os.environ.get("WABP_RELEASE_IMAGE_MANIFEST_SHA256"),
        help="Detached sha256:<64-hex> WABP image-manifest digest.",
    )
    mfa_sender_receipt.add_argument("--repo-root", type=path_argument, default=Path.cwd())
    mfa_sender_receipt.add_argument("--env-root", type=path_argument)
    mfa_sender_receipt.add_argument("--env-file", type=path_argument, required=True)
    mfa_sender_receipt.add_argument("--delivery-url", required=True)
    mfa_sender_receipt.add_argument("--release-id", required=True)
    mfa_sender_receipt.add_argument(
        "--version",
        required=True,
        help=(
            "Independently reviewed WABP deployment-release semver bound to the "
            "attested artifact; it is not inferred from package.json."
        ),
    )
    mfa_sender_receipt.add_argument("--generated-at")
    mfa_sender_receipt.add_argument("--output", type=path_argument, required=True)
    mfa_sender_receipt.set_defaults(handler=mfa_sender_receipt_command)

    mfa_runtime_config_sync = subparsers.add_parser(
        "mfa-runtime-config-sync",
        help=(
            "Verify one exact release-managed MFA account runtime, then run "
            "the narrow plan/apply/rollback RuntimeBindingConfig sync in a "
            "bot-only one-shot container."
        ),
    )
    mfa_runtime_config_sync.add_argument(
        "--manifest", type=path_argument, required=True
    )
    mfa_runtime_config_sync.add_argument(
        "--mode", choices=MODES, required=True
    )
    mfa_runtime_config_sync.add_argument(
        "--manifest-sha256",
        default=os.environ.get("WABP_RELEASE_IMAGE_MANIFEST_SHA256"),
        help="Detached sha256:<64-hex> WABP image-manifest digest.",
    )
    mfa_runtime_config_sync.add_argument(
        "--repo-root", type=path_argument, default=Path.cwd()
    )
    mfa_runtime_config_sync.add_argument("--env-root", type=path_argument)
    mfa_runtime_config_sync.add_argument("--security-overlay", type=path_argument)
    mfa_runtime_config_sync.add_argument(
        "--env-file", type=path_argument, required=True
    )
    mfa_runtime_config_sync.add_argument(
        "--action", choices=("plan", "apply", "rollback"), required=True
    )
    mfa_runtime_config_sync.add_argument(
        "--plan-file",
        type=path_argument,
        required=True,
        help=(
            "Private host plan file. Production requires a direct child of "
            f"{MFA_RUNTIME_CONFIG_PLAN_HOST_ROOT}; the wrapper mounts only its "
            "0700 owner-62003 directory into the one-shot bot container."
        ),
    )
    mfa_runtime_config_sync.add_argument(
        "--expected-plan-sha256",
        help=(
            "Required lowercase 64-hex plan self-digest for apply/rollback; "
            "rejected for plan."
        ),
    )
    mfa_runtime_config_sync.set_defaults(handler=mfa_runtime_config_sync_command)
    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    try:
        args.handler(args)
    except ManifestError as error:
        print(f"WABP release image manifest error: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
