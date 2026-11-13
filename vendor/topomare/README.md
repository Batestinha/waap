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

Current: `topomare-archive-ui-0.1.14.9c1aec9309d3.tgz`, built without source changes from Platform
commit `3262b45f` on branch `feat/whatsapp-formatting-20261113` (WhatsApp text formatting: `WhatsAppText`,
formatted conversation previews, and the CommonJS `@topomare/archive-ui/whatsapp-format` export the
archive HTML renderer uses).
SHA-256: `9c1aec9309d3a064ae562831332e5c91f8e15199549bc5d5424fc86eed4155ce`.
The shared reader supplies message previews, cached conversation photos, and
persisted pointer/keyboard resizing as well as community and retired nesting.

`topomare-archive-ui-0.1.0.cb2d5c2280df.tgz` is built from
`packages/archive-ui` at Topomare platform commit
`15c7e9fd1848fb8422c02762bacea02881cc071c` without source changes.
Run `npm run build --workspace @topomare/archive-ui`, then
`npm pack --workspace @topomare/archive-ui` in that checkout. The package's
build script copies CSS and emits a CommonJS copy export from the same
compiled English/Portuguese catalog. Authentication and response validation
remain in each application's adapter.

SHA-256: `cb2d5c2280dfa4efb9335e8db77a55fd2e38daf2510fb81e8f4a7cf622b4f84f`.
