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

`topomare-archive-ui-0.1.0.bca67fc8b3bd.tgz` is built from
`packages/archive-ui` at Topomare platform commit
`b5699285a52f61da8d0af13385dc16c8856b30aa` without source changes.
Run `npm run build --workspace @topomare/archive-ui`, then
`npm pack --workspace @topomare/archive-ui` in that checkout. The package's
build script copies CSS and emits a CommonJS copy export from the same
compiled English/Portuguese catalog. Authentication and response validation
remain in each application's adapter.

SHA-256: `bca67fc8b3bdf4b89f350e22852d6922b282509fd7f4a3b14fadd8f2934601d1`.
