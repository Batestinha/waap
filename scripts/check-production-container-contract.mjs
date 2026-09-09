import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const read = (relativePath) => readFileSync(path.join(repoRoot, relativePath), 'utf8');
const dockerfile = read('Dockerfile');
const productionCompose = read('docker-compose.production.yml');
const topomareOperatorRuntime = read('ops/release/topomare-operator-runtime.mjs');
const topomareOperatorUnit = read('ops/release/topomare-operator-console.service');
const releaseTool = read('ops/release/image_manifest.py');
const inputs = JSON.parse(read('ops/container/production-inputs.json'));
const galleryBoundarySource = read('src/plugins/official/piwigo-gallery/upload-only-boundary.v1.json');
const galleryBoundaryCatalog = read('src/plugins/official-catalog/piwigo-gallery/upload-only-boundary.v1.json');
const galleryBoundary = JSON.parse(galleryBoundarySource);
const galleryBoundaryRuntime = read('src/plugins/official/piwigo-gallery/uploadOnlyBoundary.ts');
const galleryClient = read('src/plugins/official/piwigo-gallery/piwigoClient.ts');
const galleryCommands = read('src/plugins/official/piwigo-gallery/commands.ts');
const galleryExternalActions = read('src/plugins/official/piwigo-gallery/externalActions.ts');
const galleryPluginIndex = read('src/plugins/official/piwigo-gallery/index.ts');
const galleryCallback = read('src/platform/integrations/piwigoGalleryCallback/service.ts');

assert.equal(inputs.schemaVersion, 1, 'unsupported production-input manifest schema');
assert.match(inputs.reviewedAt, /^\d{4}-\d{2}-\d{2}$/u);
assert.deepEqual(inputs.supportedArchitectures, ['amd64', 'arm64']);

const baseEntries = Object.values(inputs.baseImages);
assert.equal(baseEntries.length, 3, 'every Dockerfile stage must have one reviewed base');
const fromReferences = [...dockerfile.matchAll(/^FROM\s+(\S+)(?:\s+AS\s+\S+)?$/gmu)]
  .map((match) => match[1]);
assert.deepEqual(
  [...fromReferences].sort(),
  baseEntries.map((entry) => entry.reference).sort(),
  'Dockerfile FROM references must exactly match the digest-pinned input manifest'
);
for (const reference of fromReferences) {
  assert.match(reference, /@sha256:[0-9a-f]{64}$/u, `mutable Dockerfile base: ${reference}`);
  assert.doesNotMatch(reference, /:[^/@\s]+@sha256:/u, `tag@digest base alias is not canonical: ${reference}`);
}

const snapshotTimestamp = inputs.debianSnapshot.timestamp;
assert.match(snapshotTimestamp, /^\d{8}T\d{6}Z$/u);
for (const archive of inputs.debianSnapshot.archives) {
  assert.ok(
    dockerfile.includes(`snapshot.debian.org/archive/${archive}/${snapshotTimestamp}`),
    `Dockerfile is missing reviewed ${archive} snapshot ${snapshotTimestamp}`
  );
}
for (const [packageName, version] of Object.entries(inputs.debianPackages)) {
  assert.ok(
    dockerfile.includes(`${packageName}=${version}`),
    `Dockerfile does not enforce ${packageName}=${version}`
  );
}

const remoteAdds = [...dockerfile.matchAll(/^ADD\s+--checksum=sha256:([0-9a-f]{64})\s+(https:\/\/\S+)\s+\S+$/gmu)]
  .map((match) => ({ sha256: match[1], url: match[2] }));
assert.equal(remoteAdds.length, inputs.postgresPackages.length);
for (const artifact of inputs.postgresPackages) {
  assert.match(artifact.sha256, /^[0-9a-f]{64}$/u);
  assert.ok(
    remoteAdds.some((entry) => entry.sha256 === artifact.sha256 && entry.url === artifact.url),
    `Dockerfile is missing content-addressed ${artifact.name} ${artifact.version} (${artifact.architecture})`
  );
}

assert.doesNotMatch(dockerfile, /https?:\/\/apt\.postgresql\.org\/pub\/repos\/apt\s/iu);
assert.doesNotMatch(dockerfile, /https?:\/\/download\.docker\.com\/linux\/debian/iu);
assert.doesNotMatch(dockerfile, /\b(?:apt-key|curl|gpg|wget)\b/iu);
assert.match(dockerfile, /rm -f \/etc\/apt\/sources\.list\.d\/\*/u);
assert.match(dockerfile, /case "\$architecture" in amd64\|arm64\)/u);

assert.match(productionCompose, /build: !reset null/u);
assert.match(productionCompose, /extra_hosts: !reset \[\]/u);
assert.doesNotMatch(productionCompose, /host\.docker\.internal|host\.containers\.internal|host-gateway/iu);
assert.doesNotMatch(productionCompose, /\/(?:var\/)?run\/docker\.sock/u);
assert.match(productionCompose, /^\s{2}user: "62003:62003"$/mu);
assert.match(dockerfile, /useradd --uid 62003 --gid 62003/u);
assert.match(dockerfile, /^USER topomare-wabp$/mu);
assert.doesNotMatch(productionCompose, /WABP_MANAGED_RUNTIME_LAUNCH_MODE: observe-only/u);
assert.doesNotMatch(productionCompose, /WABP_DOCKER_SOCKET_GID|WABP_OPERATOR_RUNTIME_DESCRIPTOR_FILE/u);
assert.match(productionCompose, /WABP_RUNTIME_CONFIG_ROOT: \/runtime-bindings/u);
assert.match(productionCompose, /WABP_LIFECYCLE_BROKER_SOCKET: \/run\/topomare\/wabp\/lifecycle\.sock/u);
assert.match(productionCompose, /WABP_COORDINATED_RELEASE_DIGEST is required/u);
assert.match(
  productionCompose,
  /^\s{6}TOPOMARE_OPERATOR_CONSOLE_TAILSCALE_TRUSTED_NETWORK_BYPASS: "false"$/mu
);
assert.match(
  productionCompose,
  /source: \/run\/topomare\/wabp\/lifecycle\.sock/u
);
assert.match(
  productionCompose,
  /target: \/run\/topomare\/wabp\/lifecycle\.sock/u
);
assert.match(productionCompose, /^\s{4}profiles: \[retired-tailscale\]$/mu);
assert.equal(
  productionCompose.match(/^\s{6}PIWIGO_WABP_CONFIG_DIR: \/run\/piwigo-wabp$/gmu)?.length,
  5
);
assert.equal(productionCompose.match(/^\s{6}BOT_INTERNAL_ADMIN_TOKEN: ""$/gmu)?.length, 2);
assert.equal(
  productionCompose.match(
    /^\s{6}BOT_INTERNAL_ADMIN_TOKEN_FILE: \/run\/piwigo-wabp\/wabp-bot-admin-token\.txt$/gmu
  )?.length,
  2
);
assert.match(productionCompose, /^\s{4}volumes: !override$/mu);
assert.match(productionCompose, /^\s{4}cap_drop:\n\s{6}- ALL$/mu);
assert.match(productionCompose, /no-new-privileges:true/u);
assert.equal(productionCompose.match(/pull_policy: never/gu)?.length, 4);
for (const service of ['migrate', 'bot', 'operator-console', 'worker', 'backup']) {
  assert.match(productionCompose, new RegExp(`^  ${service}:$`, 'mu'));
}
assert.equal(
  productionCompose.match(/\$\{WABP_APPLICATION_IMAGE:\?WABP_APPLICATION_IMAGE is release-manifest-owned\}/gu)?.length,
  4
);

for (const requiredRuntimeContract of [
  'http://127.0.0.1:3214',
  'http://127.0.0.1:3100',
  'https://wabp.topomare.de',
  'operator-runtime.loopback.topomare.de',
  '/.well-known/topomare-runtime-readiness',
  'topomare-external-runtime-readiness',
  'O_NOFOLLOW'
]) {
  assert.ok(
    topomareOperatorRuntime.includes(requiredRuntimeContract),
    `Topomare Operator runtime is missing ${requiredRuntimeContract}`
  );
}
assert.match(topomareOperatorRuntime, /values\.length === 1/u);
assert.match(topomareOperatorRuntime, /body\?\.service === "operator-console"/u);
assert.match(topomareOperatorUnit,
  /^ExecStart=\/opt\/topomare\/operator-console\/current\/topomare-operator-runtime$/mu);
assert.match(topomareOperatorUnit, /^User=10001$/mu);
assert.match(topomareOperatorUnit, /^Group=10001$/mu);
assert.doesNotMatch(topomareOperatorUnit, /whatsapp-bot-platform-operator-console\.service/u);
assert.equal(
  productionCompose.match(/\$\{WABP_OPERATOR_CONSOLE_IMAGE:\?WABP_OPERATOR_CONSOLE_IMAGE is release-manifest-owned\}/gu)?.length,
  1
);

for (const requiredToken of [
  'docker-compose.production.yml',
  'DOCKER_CONTEXT',
  'DOCKER_HOST',
  'value.get("build")',
  'FORBIDDEN_HOST_DEPENDENCY_NAMES',
  'piwigo_gallery_upload_boundary_evidence',
  'piwigoGalleryBoundaryContractId',
  'piwigoGalleryBoundarySha256'
]) {
  assert.ok(releaseTool.includes(requiredToken), `release gate is missing ${requiredToken}`);
}

assert.equal(
  galleryBoundaryCatalog,
  galleryBoundarySource,
  'official-catalog Gallery boundary must be byte-identical to the runtime contract'
);
assert.equal(
  galleryBoundarySource,
  `${JSON.stringify(sortValue(galleryBoundary), null, 2)}\n`,
  'Gallery upload-only boundary must use canonical sorted JSON bytes'
);
assert.deepEqual(galleryBoundary, {
  allowedCapabilities: [
    'integration-status',
    'media-type-discovery',
    'subject-bound-gallery-authorization',
    'upload-context-resolution',
    'media-upload',
    'upload-derived-announcement-media-download',
    'upload-observation'
  ],
  boundaryPurpose: 'authorized-gallery-upload-workflow-only',
  commands: ['/gallery status', '/gallery configure', '/gallery upload'],
  contractId: 'topomare.wabp-piwigo-gallery-upload-only.v1',
  credentialAuthority: 'topomare-central-identity',
  forbiddenEndUserCapabilities: [
    'account-linking',
    'authentication',
    'credential-migration',
    'credential-validation',
    'login',
    'one-time-password',
    'password',
    'password-reset',
    'registration'
  ],
  inboundPiwigoCallback: {
    action: 'piwigo.albumUploadObserved',
    authorization: 'topomare-oidc-service-bearer',
    httpMethod: 'POST',
    path: '/integrations/piwigo/album-upload-observed'
  },
  legacyRuntime: {
    accountLinking: 'forbidden',
    credentialVerification: 'forbidden',
    oneTimePasswords: 'forbidden',
    registration: 'forbidden',
    requiredRemovalMigration: '011_topomare_subject_cutover.sql',
    state: 'subject-bound-only'
  },
  outboundPiwigoApi: {
    authorization: {
      endUserCredentialDelegation: false,
      kind: 'topomare-oidc-client-credentials-bearer'
    },
    format: 'json',
    httpMethod: 'POST',
    methods: [
      'topomare.gallery.integrationStatus',
      'topomare.gallery.acceptedMediaTypes',
      'topomare.gallery.peopleForSubject',
      'topomare.gallery.resolveUploadForSubject',
      'topomare.gallery.uploadForSubject',
      'topomare.gallery.downloadAnnouncementMedia'
    ],
    path: '/ws.php'
  },
  permissions: ['piwigo-gallery.configure', 'piwigo-gallery.upload'],
  pluginId: 'official.piwigo-gallery',
  schemaVersion: 1
});
assert.match(dockerfile, /^COPY src \.\/src$/mu);
assert.match(
  galleryClient,
  /assertPiwigoGalleryOutboundMethod\(method\);\s+const bearer = await this\.#tokens\.accessToken\(\);/u
);
assert.match(galleryPluginIndex, /assertPiwigoGalleryPluginManifestBoundary\(piwigoGalleryManifest\);/u);
assert.match(galleryCallback, /piwigoGalleryUploadOnlyBoundary\.inboundPiwigoCallback\.path/u);
assert.match(galleryBoundaryRuntime, /Piwigo Gallery method is outside the upload-only integration boundary/u);
assert.match(
  galleryExternalActions,
  /assertPiwigoGalleryExternalAction\(PIWIGO_GALLERY_EXTERNAL_ACTIONS\.albumUploadObserved\);/u
);
assert.deepEqual(
  [...galleryCommands.matchAll(/router\.register\('([^']+)', '([^']+)'/gu)]
    .map((match) => `/${match[1]} ${match[2]}`),
  galleryBoundary.commands,
  'Gallery implementation command registrations must equal the boundary'
);

const galleryBoundarySha256 = createHash('sha256')
  .update(JSON.stringify(sortValue(galleryBoundary)))
  .digest('hex');

process.stdout.write(`${JSON.stringify({
  baseImages: baseEntries.length,
  debianPackages: Object.keys(inputs.debianPackages).length,
  postgresArtifacts: inputs.postgresPackages.length,
  piwigoGalleryBoundaryContractId: galleryBoundary.contractId,
  piwigoGalleryBoundarySha256: galleryBoundarySha256,
  productionCompose: 'fail-closed',
  reviewedAt: inputs.reviewedAt
})}\n`);

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, sortValue(entry)]));
  }
  return value;
}
