# Preserving installed language catalogs during source updates

Source-backed packs store a source baseline separately from the effective catalog. Refresh compares the old source, the current stored text and the incoming source. Untouched defaults advance, new keys are added, and customized values or deliberate deletions are retained. Missing plugin namespaces are retained even when a plugin is disabled or uninstalled. The operator language page reports the count of conflicts; the account-scoped language-packs API contains their namespace, key and reason.

An installation without a trusted source baseline is conservative: different existing values are kept and reported as unknown-baseline conflicts. Do not infer that every existing value is an untouched default. Scope duplication carries baselines, source provenance and conflicts along with the stored catalog.

Before the first rollout:

1. Capture all source-backed installations against the previous release's original language-pack files using `npm run language-pack:baselines -- --capture --source-commit <exact-previous-commit> --file <private-capture-path>`. The capture implementation can run with the old database schema and writes a new private file. The deployment process must verify the supplied commit against the previous signed release and run with the previous source mounted at its original paths.
2. Keep the capture with the verified recovery set. Apply the additive baseline migration before starting new catalog writers.
3. Seed with `npm run language-pack:baselines -- --seed --source-commit <exact-previous-commit> --file <private-capture-path>`. This serializable transaction writes only source metadata; it rejects mismatched accounts, identities, sources, catalog drift and a different existing baseline. Take a new capture from the previous source if user edits made the capture stale.
4. Refresh and verify the effective catalog, customized values, conflicts and retained namespaces. Repeated seeding is safe only while the captured catalog and source baseline still match; it is deliberately not an undo operation after new defaults have been accepted.

Installed plugin packages may contribute locale fragments through the language source provider. Contributions must carry the exact catalog digest and package provenance. Runtime source composition validates locale and namespace uniqueness; it does not fetch registries or give packages deployment authority.

Refresh uses an update timestamp fence. A concurrent database edit aborts that refresh without overwriting the edit. Reload reports the failure and keeps the prior in-memory catalog until the next explicit reload or startup.

## Installed plugin catalogs

Standalone archives can include `locales/<normalized locale>/<messageNamespace>.json`. The namespace must equal the plugin ID or be nested beneath it; every message key must begin with that namespace. WABP reads these as data without importing the plugin. The installed identity, package version, compatibility range and package checksum bind the contribution. Symbolic links, foreign namespaces, duplicate sources and catalogs over 4 MiB are rejected.

These are shared package defaults. The refresh merges them separately into each account's installed language pack through the same three-way preservation path. A plugin package update can advance untouched defaults and add keys, while customized text and deliberate deletions remain. Removing a package does not delete its retained language catalogs or source baseline. No extra locale installation step is required for an existing source-backed language pack.
