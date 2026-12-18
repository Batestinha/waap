# WAAPS (Plugin Store for WAAP)

WAAPS is the list of plugins WAAP installs from. It is used from the local operator console: it is not a hosted marketplace and it does not let a remote service push code into a bot.

The bot owner opens their own private operator console, reviews plugin metadata from WAAPS and any other configured plugin source, and explicitly chooses install, update, remove, trust, config, and per-scope enablement actions. These sources provide metadata and package source URLs only. Package download, checksum verification, installation, trust decisions, and runtime loading happen locally inside the bot app.

The console reads each source at most every 5 minutes (`CONSOLE_REGISTRY_CACHE_TTL_MS`), so a newly published release can take that long to appear.

Under **Platform → Plugins → Updates**, **Update all** installs available compatible releases across the bot accounts sharing the installation. Its result shows which plugins updated, were skipped, or failed. The batch continues if the browser tab closes. **Automatic updates** starts off and checks hourly when enabled. **Exclude from automatic updates** lets the owner pin individual plugins, including ones that are already current. If a new release requires changing an exempt dependency, the automatic check skips that release. A manual update includes exempt plugins.

Open **WAAPS** to browse and install plugins. **Manage** on an installed card opens **Platform → Plugins**, where Installed, Updates and Sources cover package administration and sideloading. Each installed package lists the Bot Profiles using it.

Open **Bots → Bot Profiles → Plugins** to enable or disable a plugin and open its settings or tools. The plugin selector keeps the current profile. The profile selector keeps the current plugin. **Profile plugins** returns to the selected profile’s list. **Operations → Diagnostics** shows plugin runtime status.

For trusted host automation, the operator-console image includes a local machine command at
`/app/dist/src/platform/operatorConsole/machineCli.js`. Invoke it with `docker exec` as
the container's UID 62003. It accepts only `plugin-update <plugin-id> <version>` and
`assistant-acknowledgement <scope-id> <runtime-binding-id> <text> <delay-seconds>`.
The command uses the console's plugin manager and validation, records a distinct
`wabp-console-machine@system` actor and `operator-console-machine` audit source, and
does not create an HTTP endpoint or browser session. Access to the Docker host is
the machine authorization boundary.

Per-plugin management detail also reports declared plugin-owned SQLite database files when a package declares `databases`. Removing a plugin preserves those files by default; operators must explicitly request data purge with the remove action's `purgeData` option or `/plugin remove plugin.id purge-data`.

## Architecture

- Local operator console: owns install, update, remove, trust, config, and scope enablement.
- WAAPS: the index at `https://batestinha.github.io/waaps/index.json`, configured by `WAAPS_INDEX_URL`.
- Other plugin sources: JSON indexes hosted anywhere the owner can reach, such as GitHub Pages.
- Package assets: archives hosted by plugin authors, commonly on GitHub Releases.
- Local authority: source metadata is advisory; the bot verifies package manifests and trust policy locally.
- No remote mutation: a plugin source cannot install, enable, update, or trust a plugin by itself.

The model is closest to HACS/Home Assistant Community Store: local admin UI, external community repositories, a default list, custom sources, and owner-controlled installs. This bot is stricter because plugins can request group-admin actions such as sending or deleting messages, removing members, locking groups, approving joins, or revoking invite links.

## Hosting Your Own Plugin Source

A plugin author or community can publish without owning a domain:

1. Create a GitHub repository for the metadata.
2. Commit an `index.json` file matching the index schema.
3. Enable GitHub Pages for the repository.
4. Publish plugin archives as GitHub Release assets.
5. Reference release asset HTTPS URLs from the index.

The bot owner adds the GitHub Pages URL under Platform → Plugins → **Sources** in their local operator console. Adding a source does not install anything.

## The WAAPS Index

WAAP loads the WAAPS index by default from:

```env
WAAPS_INDEX_URL=https://batestinha.github.io/waaps/index.json
```

Set `WAAPS_DISABLED=true` to hide WAAPS and stop loading it. Other plugin sources (added in the console, or listed in `PLUGIN_SOURCE_INDEX_PATHS`) remain owner-controlled. WAAPS can offer first-party plugins that are not bundled or installed by default. Its metadata is still advisory: local install, trust, configuration, and scope enablement remain operator decisions.

WAAPS distributes all official plugins, including AI Assistant (see [Official plugins](official-plugins.md)). An entry may name a successor in `supersededBy`, as WAAPS does for Moderation, Community Subgroups and Workspace Connector. Each optional plugin has its own source repository, lockfile, tests, localization catalogs, and immutable release archive. Opening WAAPS downloads metadata; installing a plugin downloads its archive and verifies its SHA-256 digest before publishing an immutable local installation. Publishing, installing, and loading packages do not require signing keys. Local development and operator loading policies remain authoritative during upgrades.

An existing installation must migrate in place before using an image that removes the old catalog files. Keep plugin IDs, scope instances, raw configuration JSON, enabled flags, plugin databases, and queued deliveries. Stage verified replacement packages first, then adopt installation references under the release recovery transaction. Never uninstall and reinstall to perform this migration. If staging, compatibility, state checks, or recovery evidence fails, retain the current release.

Integration tests prepare exact external source commits and archive checksums with `npm run test:fixtures`. They are stored under ignored `.cache/official-plugin-tests` and excluded from production builds and images. `node scripts/check-plugin-bundle.mjs --image` enforces that exclusion.

Every runtime load rechecks installed content-addressed packages before importing their code, including already cached modules. The recorded package identity, extracted contents and manifest must match. Package signatures and publisher-key settings are no longer part of loading policy.

The internal `pluginReleaseAdoption` service captures the global installation inventory and a digest of protected settings and records, prepares exactly the installed optional packages, and binds its plan to source, coordinated release, and recovery receipt digests. Adoption changes package references within the existing installation rows under one serializable database transaction and records a durable journal entry. A changed inventory or captured state stops adoption. Retrying a committed operation does not repeat it.

Rollback restores package references while retaining settings, records, delivery receipts, and migration progress accepted since adoption. Artifact verification is required in both directions. The restricted deployment adapter must fence all writers, verify the signed release and recovery evidence, retain predecessor artifacts, and prove compatible readers for accepted writes before calling this service. Resolved configuration compatibility uses the normal plugin manager, including scope and identity inheritance and derived clock defaults; stored configuration layers are never rewritten by adoption. This service alone does not activate a release or enable automatic deployments.

## Plugin Title And Author

Every plugin declares its own title and author. WAAP shows exactly what the plugin declares, as the title and a "by <author>" line, and never substitutes an index field, a category or the plugin ID.

- Packaged plugins declare both in `wa-plugin.json`, which must use `"schemaVersion"` 2 or 3 (3 for packages that declare `memberSubscriptions`):

  ```json
  {
    "schemaVersion": 2,
    "pluginId": "example.moderation-tools",
    "name": "Moderation Tools",
    "author": { "name": "Example Maintainers", "url": "https://github.com/example" }
  }
  ```

  `name` is the title people see: at most 80 characters, no surrounding whitespace, and never the plugin ID or another dotted identifier. `author.name` is required (at most 80 characters); `author.url` is optional and must be `https://`. No other author fields are allowed.
- WAAP refuses to install or update a package that doesn't declare them. `schemaVersion` 1 packages are no longer installable; ones installed before the rule keep loading and show "Author not declared" until they are updated.
- If the exported `BotPlugin.manifest` repeats `name` or `author`, they must match `wa-plugin.json`.
- Plugins bundled into WAAP declare `name` and `author` in their `PluginManifest`; WAAP will not start one that doesn't.
- WAAPS and other sources republish each plugin's declared `name` and `author` in its entry, so plugins that aren't installed yet show them too. WAAP rejects an index with an entry that lacks them.


```json
{
  "schemaVersion": 1,
  "registryName": "Example Community Plugins",
  "generatedAt": "2026-06-12T00:00:00.000Z",
  "plugins": [
    {
      "pluginId": "example.moderation-tools",
      "name": "Moderation Tools",
      "description": "Extra moderation workflows for managed groups.",
      "author": {
        "name": "Example Maintainers",
        "url": "https://github.com/example"
      },
      "trust": "verified",
      "homepageUrl": "https://github.com/example/wa-moderation-tools",
      "docsUrl": "https://github.com/example/wa-moderation-tools#readme",
      "license": "MIT",
      "tags": ["moderation", "managed-groups"],
      "versions": [
        {
          "version": "1.0.0",
          "coreApiRange": ">=0.2.0",
          "source": {
            "kind": "archive",
            "uri": "https://github.com/example/wa-moderation-tools/releases/download/v1.0.0/plugin.tgz"
          },
          "checksumSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "commands": ["/moderation-tools status"],
          "eventSubscriptions": ["message"],
          "requiredPermissions": ["plugin.moderation-tools.manage"],
          "requiredBotCapabilities": ["canDeleteMessages"],
          "dangerousActions": ["message.delete"],
          "backgroundJobs": [],
          "dependencies": [],
          "operatorConsole": {
            "configPaths": ["enabled"],
            "controls": [
              {
                "path": "enabled",
                "label": "Enabled",
                "description": "Enable moderation tools in this scope.",
                "order": 10,
                "schema": { "type": "boolean" },
                "ui": { "widget": "toggle" }
              }
            ],
            "internalConfigPaths": []
          }
        }
      ]
    }
  ]
}
```

Optional display fields include `category`, `tags`, `homepageUrl`, `docsUrl`, `changelogUrl`, `supportUrl`, `license`, `iconUrl`, `screenshots`, `privacyNotes`, `dataStored`, `networkAccess`, and `configUiSchema`. Do not rely on `configUiSchema` for security. Runtime config is still validated by the plugin config schema.

`operatorConsole` metadata in an index is advisory preview data. The installed package's `wa-plugin.json` is the local authority and must include matching `operatorConsole` metadata for plugin config paths. Each control may only represent plugin-scope config for that package's own plugin ID. Paths intentionally not surfaced in the console must appear in `internalConfigPaths` with a reason. When trusted plugin code is imported, the runtime compares package-declared config paths with the plugin's actual config defaults.

Every plugin operator-console control must declare `ui.helpText`. The console renders it as the operator-facing tooltip for that setting, and index/package validation rejects plugin controls that omit it.

## Publishing to WAAPS

The official plugins publish like this:

1. A plugin release runs the repository's release workflow on a merged commit. It builds `<plugin-id>-<version>.tgz` reproducibly, so the release archive has the same SHA-256 as a local build of that commit.
2. A WAAPS pull request adds a version entry to `plugins/<plugin-id>.json`. The entry repeats the manifest fields of the plugin's previous entry, taken from the new archive's `wa-plugin.json`, plus `source` (the release asset URL) and `checksumSha256`. WAAPS CI validates the index; merging it publishes the index on GitHub Pages.
3. Operators then see the release in their console (after the cache refresh, at most 5 minutes) and install it with **Update all** or from the plugin's page.

Publish a release only once the cores it needs (`coreApiRange`) are live where it will be installed; an older core refuses it.

## Third-Party Publishing

Publishing is intentionally decentralized:

1. The plugin author packages a plugin with a safe `wa-plugin.json` manifest.
2. The author publishes a release asset, usually a `.tgz` archive.
3. The author either submits a pull request to WAAPS or hosts an independent index.
4. The bot owner adds that index URL locally, if it is not WAAPS, and chooses what to install.

There are no public upload accounts, payments, ratings, comments, popularity metrics, or remotely driven bot changes in this design.

## Sideloading

Sideloading is an Advanced/Developer escape hatch. It is owner-only, audited, always available in the operator console, visibly unsafe when appropriate, and never auto-enabled.

Directory sideloads also require:

```env
PLUGIN_ALLOW_LOCAL_DEV=true
```

Unverified packages are not blocked by runtime policy. The operator console warns before proceeding and lets the operator continue or cancel.

Supported sideload source kinds are `directory`, `archive`, `npm`, and `git`. For this pass the operator console accepts source URI/path input only; it does not support multipart binary upload.

## Security Model

- Installs and updates never enable a plugin in any scope.
- Scope enablement is explicit and per scope.
- Dangerous actions must be declared and shown before install or update when source metadata provides them; the package manifest is verified locally before installation.
- Checksum verification is strict where metadata is provided.
- Remote package archive downloads require HTTPS, HTTPS-preserving redirects, and the `PLUGIN_MAX_PACKAGE_BYTES` limit.
- Source metadata is not authority. The local package manifest and trust policy are authority.
- Untrusted code is not imported for listings or install previews.
- Runtime code is imported only after compatibility checks and operator confirmation for unverified packages.
- `UNSAFE` installations load after operator confirmation; the warning is advisory and audited.
- In-process Node plugins are not a strong sandbox. Once loaded, trusted plugin code runs with normal Node process privileges.
- Updates that add dangerous actions should be reviewed before installation and before any scope is enabled.
- All install, update, remove, trust, enable, config, plugin-source, and sideload changes from the operator console are audited with `source: "operator-console"` metadata.


## Immutable release preparation

For private releases, an operator can stage the exact release archive at `PLUGIN_INSTALL_DIR/.archive-cache/<sha256>.tgz`. Use the lowercase digest from WAAPS and make the cache readable only by the deployment. The installer uses a staged copy only for a checksum-pinned HTTPS source, verifies its bytes, and keeps the original release URL in the installation record. If the archive is absent, the installer requests the published HTTPS URL.

Archive and Git packages are prepared privately and published by atomic rename under `PLUGIN_INSTALL_DIR/.artifacts/<plugin-id>/<version>/<source-sha256>-<content-sha256>`. The stored installation path binds the exact source artifact and extracted files. Preparing a candidate never replaces an existing version directory. Identical preparations reuse verified contents; changed bytes get a distinct path, and the manager rejects reuse of an already installed immutable version with a different source digest before importing code or running hooks. Legacy source-backed paths and local development directories remain readable.

Verification retains the pinned source checksum. It checks extracted files against their content identity and reports drift without adopting the changed checksum. Unreferenced prepared candidates may remain on disk after validation failure; release-aware retention must protect every active, previous and retained release before removing unreferenced artifacts.

`PluginPackageSourceService({ requireChecksum: true, ... })` is the preparation boundary for adoption and automated promotion. It accepts only archives with an explicit matching SHA-256 checksum. Source labels and operator trust arguments cannot bypass the checksum requirement. The ordinary manual sideload policy remains separate.

Both local and downloaded archives have a default 50 MiB compressed limit and 256 MiB expanded tar limit. Extraction validates header checksums, bounds, end markers and unique paths, rejects links/devices and ambiguous package roots, and never runs package code. Git preparation checks the private snapshot against the source before publishing it. Plugin installation, configuration adoption and data migrations remain separate operations.

Existing index entries using the retired `signed_bundle` source kind decode as ordinary archives; historical signature fields are ignored. The database migration converts installed source kinds to `ARCHIVE`, removes obsolete signature fields and publisher-key settings, and preserves package paths, checksums, versions, plugin data, and scope configuration. Index conversion changes only retired signing metadata: archive bytes, URLs, checksums, permissions, and compatibility remain immutable.
