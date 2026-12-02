#!/usr/bin/env node
// WABP is a neutral WhatsApp automation host: community behaviour belongs to
// plugins. This check is a ratchet. It fails when steady-state host code gains
// a community plugin ID or community business rule that the baseline does not
// already record, and asks for the baseline to shrink when coupling is removed.
//
//   node scripts/check-neutral-host-boundary.mjs           # check
//   node scripts/check-neutral-host-boundary.mjs --update  # rewrite the baseline after removing coupling
//
// Historical migration adapters are exempt by an explicit path list. Add a path
// there only for code that converts old data and is not on a steady-state path.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const root = process.cwd();
const baselinePath = join(root, 'scripts/neutral-host-boundary.baseline.json');

/** Host code on steady-state paths: routing, authorization, jobs, assistant prompts, console. */
const scannedRoots = ['src'];

/** Explicitly scoped migration adapters and retired-plugin bookkeeping. */
const migrationAdapters = [
  'src/platform/pluginRuntime/hostContracts.ts',
  'src/platform/pluginRuntime/manager/communityAdminMigration.ts',
  'src/platform/pluginRuntime/manager/communityAdminRelease.ts',
  'src/platform/pluginRuntime/manager/officialPluginIdMigration.ts',
  'src/platform/pluginRuntime/manager/retiredCommunityAdminPlugins.ts',
  'src/platform/pluginRuntime/manager/memberRulesMigration.ts',
  'src/platform/pluginRuntime/manager/workspaceSplitRelease.ts',
  'src/platform/pluginRuntime/manager/workspacePluginCutover.ts',
  'src/platform/pluginRuntime/manager/retiredPluginAliases.ts',
  'src/platform/pluginRuntime/manager/pluginReidMigration.ts',
  'src/platform/pluginRuntime/manager/pluginReidRelease.ts',
  'src/platform/operatorConsole/controlCatalog/legacyInstalledPluginPanels.ts',
  'src/tools/'
];

/**
 * A bundled plugin is a plugin, not host code: its own manifest may name the peers it integrates with (the same
 * metadata a WABS plugin declares in wa-plugin.json). Only the manifest file; the plugin's code stays scanned.
 */
const bundledPluginManifests = [
  'src/plugins/official/nl-assistant/manifest.ts'
];

/**
 * Where a deployment's own integration may name that deployment: its integration directory and its sign-in
 * provider for the operator console (one of the console's sign-in providers).
 */
const deploymentIntegrationPaths = [
  'src/platform/integrations/',
  'src/platform/operatorConsole/auth.ts'
];

const rules = [
  { id: 'community-plugin-id', pattern: /official\.(community-[a-z-]+|onboarding[a-z-]*|send-group-history|archive-courier|workspace-calendar|integration-manager|poll-assistant)\b/g },
  // Integration plugins (gallery, chat archive): measured since 12-01; the host keeps their deployment
  // integration (upload callback contract, archive web service) until the portability work moves it.
  { id: 'integration-plugin-id', pattern: /official\.(piwigo-gallery|chat-archive)\b|['"]piwigo-gallery\.[a-z-]+['"]/g },
  { id: 'community-scope-kind', pattern: /\bCOMMUNITY_LIKE\b/g },
  { id: 'community-inheritance-policy', pattern: /\b[Cc]ommunityInheritancePolicy\b|\bcommunityPolicy\b/g },
  { id: 'member-standing', pattern: /\b[Mm]emberStanding\w*/g },
  // One deployment's integration (Topomare and its Piwigo gallery) belongs in src/platform/integrations/, which the
  // runtime reaches only through deploymentIntegrations.ts. Measured since 12-02; the baseline records what remains
  // (env-key lists, control descriptors, container launch settings) and may only shrink.
  { id: 'deployment-topomare', pattern: /topomare|piwigo/gi, exempt: deploymentIntegrationPaths }
];

function walk(dir) {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      return entry === 'node_modules' || entry === 'dist' ? [] : walk(path);
    }
    return /\.(ts|tsx|mts|cts)$/.test(entry) && !/\.test\.(ts|tsx)$/.test(entry) ? [path] : [];
  });
}

/**
 * Vendored cross-service contracts: byte-pinned copies of an agreement owned by another service. Their
 * identifiers are part of that agreement (its SHA-256 is checked against the other side), so they cannot change
 * here. They are opt-in deployment integrations, inert unless configured, never steady-state host behaviour.
 */
const vendoredContracts = [
  // Topomare gallery upload-only boundary; the deployment's container contract pins its hash.
  'src/platform/integrations/piwigoGalleryCallback/contracts/uploadOnlyBoundary.ts'
];

function isAdapter(file) {
  return bundledPluginManifests.includes(file)
    || vendoredContracts.includes(file)
    || migrationAdapters.some((adapter) => adapter.endsWith('/') ? file.startsWith(adapter) : file === adapter);
}

const counts = {};
for (const scanRoot of scannedRoots) {
  for (const path of walk(join(root, scanRoot))) {
    const file = relative(root, path).split(sep).join('/');
    if (isAdapter(file)) {
      continue;
    }
    const text = readFileSync(path, 'utf8');
    for (const rule of rules) {
      if (rule.exempt?.some((path) => path.endsWith('/') ? file.startsWith(path) : file === path)) continue;
      const matches = text.match(rule.pattern)?.length ?? 0;
      if (matches > 0) {
        counts[file] ??= {};
        counts[file][rule.id] = matches;
      }
    }
  }
}

const sorted = Object.fromEntries(Object.keys(counts).sort().map((file) => [file, counts[file]]));
if (process.argv.includes('--update')) {
  writeFileSync(baselinePath, `${JSON.stringify(sorted, null, 2)}\n`);
  console.log(`Wrote ${relative(root, baselinePath)} (${Object.keys(sorted).length} files).`);
  process.exit(0);
}

const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
const grown = [];
const shrunk = [];
for (const [file, fileCounts] of Object.entries(sorted)) {
  for (const [rule, count] of Object.entries(fileCounts)) {
    const allowed = baseline[file]?.[rule] ?? 0;
    if (count > allowed) {
      grown.push(`${file}: ${rule} ${allowed} → ${count}`);
    } else if (count < allowed) {
      shrunk.push(`${file}: ${rule} ${allowed} → ${count}`);
    }
  }
}
for (const [file, fileCounts] of Object.entries(baseline)) {
  for (const [rule, allowed] of Object.entries(fileCounts)) {
    if (!sorted[file]?.[rule]) {
      shrunk.push(`${file}: ${rule} ${allowed} → 0`);
    }
  }
}

if (grown.length > 0) {
  console.error('Community or deployment behaviour is growing inside the WABP host. Ship it through its plugin,');
  console.error('a reusable WhatsApp capability, or the deployment\'s integration (src/platform/integrations/) instead:');
  for (const line of grown) console.error(`  ${line}`);
  process.exit(1);
}
if (shrunk.length > 0) {
  console.error('Host coupling went down. Lock that in with `node scripts/check-neutral-host-boundary.mjs --update`:');
  for (const line of shrunk) console.error(`  ${line}`);
  process.exit(1);
}
console.log(`Neutral host boundary holds (${Object.keys(sorted).length} files still on the baseline).`);
