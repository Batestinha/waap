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

Current: `topomare-archive-ui-0.1.7.3773ee78230b.tgz`, built without source
changes from Platform commit `f44bd273ea8162f7732019059e4efa31d5841079`.
SHA-256: `3773ee78230b985a5ee5c1b6901ae8a527ccc68382a1a4afbda0c672acbd52d3`.
The shared reader uses the workspace palette for controls and sandboxed message
HTML, including light/dark theme changes. Mobile history retains its compact
pagination and action toolbar.

`topomare-archive-ui-0.1.0.cb2d5c2280df.tgz` is built from
`packages/archive-ui` at Topomare platform commit
`15c7e9fd1848fb8422c02762bacea02881cc071c` without source changes.
Run `npm run build --workspace @topomare/archive-ui`, then
`npm pack --workspace @topomare/archive-ui` in that checkout. The package's
build script copies CSS and emits a CommonJS copy export from the same
compiled English/Portuguese catalog. Authentication and response validation
remain in each application's adapter.

SHA-256: `cb2d5c2280dfa4efb9335e8db77a55fd2e38daf2510fb81e8f4a7cf622b4f84f`.
