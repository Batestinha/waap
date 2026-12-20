import { readFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { compareSemver, satisfiesSemverRange } from '../semver';
import { PLUGIN_CORE_API_VERSION } from '../coreApiVersion';
import versions from './upgradeVersions.json';

export const minimumSdkVersion = '0.3.117';
const releases: Readonly<Record<string, string>> = versions;
type Build = { pluginId: string; version: string; sdkVersion?: string | undefined; coreApiRange: string };
const stable = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;

function blocked(build: Build, reason: string): never {
  const target = Object.hasOwn(releases, build.pluginId) ? releases[build.pluginId] : undefined;
  const action = target ? 'Upgrade to ' + target + ' or later' : 'Install a build made with SDK ' + minimumSdkVersion + ' or newer';
  throw new Error(build.pluginId + ' ' + build.version + ' cannot be activated (' + reason + '). ' + action + ' on the transition core.');
}

export function assertSupportedBuild(build: Build): void {
  if (!build.sdkVersion || !stable.test(build.sdkVersion) || compareSemver(build.sdkVersion, minimumSdkVersion) < 0) {
    blocked(build, 'missing or outdated SDK');
  }
  const minimum = Object.hasOwn(releases, build.pluginId) && releases[build.pluginId];
  if (minimum && (!stable.test(build.version) || compareSemver(build.version, minimum) < 0)) blocked(build, 'outdated plugin');
  if (!satisfiesSemverRange(PLUGIN_CORE_API_VERSION, build.coreApiRange)) blocked(build, 'incompatible Core API');
}

/** Read the build inputs without resolving or importing the package entrypoint. */
export async function assertPackageBuild(build: Build, directory?: string | null): Promise<void> {
  assertSupportedBuild(build);
  if (!directory) blocked(build, 'package directory unavailable');
  const json = async (relative: string) => {
    const file = join(directory, relative);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error('Invalid build evidence');
    return JSON.parse(await readFile(file, 'utf8'));
  };
  try {
    const [manifest, sdk, provenance] = await Promise.all([
      json('wa-plugin.json'), json('node_modules/@waaps/plugin-sdk/package.json'), json('provenance.json')
    ]);
    if (manifest.pluginId === build.pluginId && manifest.version === build.version
        && manifest.coreApiRange === build.coreApiRange && manifest.sdkVersion === build.sdkVersion
        && sdk.name === '@waaps/plugin-sdk' && sdk.version === build.sdkVersion
        && provenance.sdk?.version === build.sdkVersion && /^[a-f0-9]{64}$/.test(provenance.sdk.sha256)) return;
  } catch { /* Supply the same actionable upgrade instruction for unavailable files. */ }
  blocked(build, 'SDK build evidence missing or inconsistent');
}
