# Official Plugins

WABP includes two plugins: `official.doas` and `official.nl-assistant`. They live under `src/plugins/official` and are exported through `BUNDLED_PLUGINS`. Scope enablement and configuration remain explicit; `DEFAULT_PLUGINS` is empty.

Every other maintained official plugin lives in its own repository and is listed in [WABS](https://github.com/Batestinha/wabs). WABP fetches the registry metadata when browsing the catalog and downloads a signed package only when installing or updating that plugin. Its code, private dependencies, migrations, and translations are absent from the WABP image.

| Plugin ID | Repository |
| --- | --- |
| `official.address-book-sync` | [Address Book Sync](https://github.com/Batestinha/wabp-plugin-address-book-sync) |
| `official.community-events` | [Community Events](https://github.com/Batestinha/wabp-plugin-community-events) |
| `official.community-permanent-member-tag` | [Permanent Member Tag](https://github.com/Batestinha/wabp-plugin-community-permanent-member-tag) |
| `official.community-subgroups` | [Community Subgroups](https://github.com/Batestinha/wabp-plugin-community-subgroups) |
| `official.geocoder` | [Geocoder](https://github.com/Batestinha/wabp-plugin-geocoder) |
| `official.piwigo-gallery` | [Piwigo Gallery](https://github.com/Batestinha/wabp-plugin-piwigo-gallery) |
| `official.poll-assistant` | [Poll Assistant](https://github.com/Batestinha/wabp-plugin-poll-assistant) |
| `official.send-group-history` | [Send Group History](https://github.com/Batestinha/wabp-plugin-send-group-history) |
| `official.weather` | [Weather](https://github.com/Batestinha/wabp-plugin-weather) |
| `official.workspace-connector` | [Workspace Connector](https://github.com/Batestinha/wabp-plugin-workspace-connector) |

Each repository owns its documentation, package manifest, tests, dependency lockfile, and release workflow. Host capabilities are exposed through the versioned `@wabs/plugin-sdk`; package manifests declare their compatible core API range. The host owns transport, authorization, durable jobs, scope clocks, and safe console renderers. Plugin packages contribute declarative controls and bounded operations.

The shared scope clock resolves the selected scope, then its nearest configured ancestor, then UTC. Events infer their IANA timezone from the coordinates selected during geocoder disambiguation. An event group's operations use that event timezone where relevant; existing UTC deadlines and stored event timezone snapshots remain stable. Poll message templates, mentions, and announcement decisions are owned by Poll Assistant, which preserves created deliveries across retries and later setting changes.

Use Plugin Catalog to install a package, then Plugin Management to enable and configure it for a scope. A registry entry cannot grant trust or trigger a deployment. Authorized dependency maintenance must satisfy the same local compatibility, validation, and recovery policy as other application releases.

Existing installations migrate by adopting verified package references while retaining the same plugin IDs, scope settings, enablement, data, and queued work. Retired plugin settings remain preserved even when no maintained package is available. See [Plugin Store](plugin-store.md) for installation and migration requirements.

Integration tests use the exact repository commits and archive versions in `tests/fixtures/official-plugins.lock.json`. Run `npm run test:fixtures` before invoking Vitest directly; `npm test` prepares them automatically. The resulting ignored `.cache` is development data and is excluded from images.

The [previous plugin reference](historical/official-plugins-before-wabs.md) is retained for interpreting old releases and settings. It includes retired plugins and describes the earlier in-image distribution model.
