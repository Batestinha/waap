# Vendored Topomare contracts

`topomare-contracts-0.1.0-wabp.e6616d6.tgz` is compiled without source edits
from `packages/contracts` at Topomare platform commit
`e6616d61f42a11814907c61c4afac2af14e96726`. Its package identity is
`@topomare/contracts@0.1.0-wabp.e6616d6`.

The upstream package is ESM. WABP's server is CommonJS, so the recorded build
uses TypeScript's CommonJS target and adds only the package `main`, `types`,
version, and upstream `zod` dependency. The tarball includes its full build
recipe and provenance; no contract source or schema is changed.

SHA-256:

```text
a0d4ed26415a3dc27f497d5f0ec25f0501778e4b0239d0baa756c51fa300ccd1
```

The WABP Piwigo callback receiver imports the request, payload, receipt, and
action schemas from this package. Do not copy those schemas into WABP or add a
compatibility parser. Updating the contract requires a new versioned artifact,
provenance entry, dependency path, and contract tests.

## Shared archive browser

Current: `topomare-archive-ui-0.1.3.dfb6564d3a27.tgz`, built without source
changes from Platform commit `75b9bdf3e2aa018a0862d4d732d91879eba294ce`.
SHA-256: `dfb6564d3a2736a302ef2eef0b09c2962978dc71eb0136b96fee69dd541ca8db`.
Adds bounded, reauthorized HTML prefetch, deferred media, and Go to message with
full-chat context and media return navigation. Interactive requests remain
runtime-authorized; offline exports retain their existing media behavior.
Embedded page changes use fresh frames so browser Back returns to the media
view in one step, including when no search filters were applied.

`topomare-archive-ui-0.1.0.cb2d5c2280df.tgz` is built from
`packages/archive-ui` at Topomare platform commit
`15c7e9fd1848fb8422c02762bacea02881cc071c` without source changes.
Run `npm run build --workspace @topomare/archive-ui`, then
`npm pack --workspace @topomare/archive-ui` in that checkout. The package's
build script copies CSS and emits a CommonJS copy export from the same
compiled English/Portuguese catalog. Authentication and response validation
remain in each application's adapter.

SHA-256: `cb2d5c2280dfa4efb9335e8db77a55fd2e38daf2510fb81e8f4a7cf622b4f84f`.
