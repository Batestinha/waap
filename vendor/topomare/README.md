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

Current: `topomare-archive-ui-0.1.27.3ad578dc838b.tgz`, built from Platform
`dfacc5de` (branch feat/ui-kit-skins-20261214: skin-aware timelines (Material bubbles, Breeze NeoChat-style, Adwaita Fractal-style); the open chat reads as a conversation, oldest to newest,
with "Load earlier messages" and "Jump to latest"; refresh, downloads, order and page navigation sit
in the overflow menu; Material and Breeze skins).

SHA-256: `3ad578dc838b7d2a147ddc53047115a558fc4882366821fd78745cc7c4a3a7bc`.

`archive-ui.json` records the same tarball, SHA-256 and full platform commit. WABP's release tools
(`wabp-maintainers/archive_ui_lockstep.py`) refuse a WABP release whose archive-ui differs from the one the live
platform serves to the members' archive: release the platform first, then WABP.
The shared reader supplies message previews, cached conversation photos, and
persisted pointer/keyboard resizing as well as community and retired nesting.

The other `topomare-archive-ui-*.tgz` files are earlier builds, kept for retained
releases; the sections below describe some of them.

`topomare-archive-ui-0.1.0.cb2d5c2280df.tgz` is built from
`packages/archive-ui` at Topomare platform commit
`15c7e9fd1848fb8422c02762bacea02881cc071c` without source changes.
Run `npm run build --workspace @topomare/archive-ui`, then
`npm pack --workspace @topomare/archive-ui` in that checkout. The package's
build script copies CSS and emits a CommonJS copy export from the same
compiled English/Portuguese catalog. Authentication and response validation
remain in each application's adapter.

SHA-256: `cb2d5c2280dfa4efb9335e8db77a55fd2e38daf2510fb81e8f4a7cf622b4f84f`.

## Archive UI 0.1.16

- Artifact: `topomare-archive-ui-0.1.16.dbde8ad002db.tgz`
- SHA-256: `dbde8ad002dbd16603572145132e9da84f3982e02f92f9b21caa95c82b34b6e2`
- Upstream: `Batestinha/topomare-platform` at `8a27460abb5b11ef87ccb2f3a6f594d89db9d22d`
- Automatic row insertion preserves the current document and visible message; the new-message button only scrolls.

## Archive UI 0.1.17

- Artifact: `topomare-archive-ui-0.1.17.0804ce2b6f10.tgz`
- SHA-256: `0804ce2b6f108e003f9ef4ff82758facfe8ae42f85471028f05964e066b76f91`
- Upstream: `Batestinha/topomare-platform` at `b62936d8a86f29aaf330bfda5c955b11971f46e3`
- The arrival indicator clears when the newest message becomes visible in an active reader, whether reached by scrolling or the jump control. No additional requests are made.

## Archive UI 0.1.18

- Artifact: `topomare-archive-ui-0.1.18.9ba1ac98995d.tgz`
- SHA-256: `9ba1ac98995de15cc3746a8429c6b3dc35bcbbe35d999bc6965c48ce49c27b47`
- Upstream: `Batestinha/topomare-platform` at `5f8ff7c259da5551c2d47e20ad1bc79aa312518f`
- Chat-list excerpts name sticker packs, contacts, button and list prompts, templates, interactive messages, group invites, calls, scheduled calls, products, and orders when the last message has no text.

## Archive UI 0.1.18 live events

- Artifact: `topomare-archive-ui-0.1.18.ef93a5b77453.tgz`
- SHA-256: `ef93a5b774533216936258b52d0f3ab6072a889b6a9618c02531a777c4fba321`
- Upstream: `Batestinha/topomare-platform` at `cf106e9f85c6354a60e93d0e176b575519370927`
- An open chat replaces a bubble when its reaction or text changes, drops a removed reaction line, and inserts an edit or poll vote at the live edge.

## Archive UI 0.1.18 operator menu

- Artifact: `topomare-archive-ui-0.1.18.c5c2ff42e175.tgz`
- SHA-256: `c5c2ff42e1758f899d57faf6f647de3c4348b1707d36e811c5aeabc638b00d56`
- Upstream: `Batestinha/topomare-platform` at `9046de540e92fb0895de7ea157305533fb7d3b05`
- The operator menu loads actions for every message type and the archive offers sticker delivery.

## Archive UI 0.1.19

- Artifact: `topomare-archive-ui-0.1.19.605ea6c81982.tgz`
- SHA-256: `605ea6c81982710023ea6157e3804fa07a3f8e4744aab4e08c77d6f8a11d9b7f`
- Upstream: `Batestinha/topomare-platform` at `c0f3cf090265d39f2ac2c34556c12205341786d1`
- `features.arrivalSignal` lets the host say a message is on its way. The open chat then checks at once and after 0.5, 1, 2, 4 and 8 s, instead of at its idle cadence of up to a minute. The console's composers signal each queued send.
- Same build recipe as above. Rebuilding 9046de54 with it reproduces `c5c2ff42e175` byte for byte.

## Archive UI 0.1.20

`ChatList` and its model (`chat-list-model`) are the one conversation list of both
workspaces. People, standalone groups and communities differ in shape, glyph and
accent together; a community's groups are nested under it; former or retired groups
fold at the end; category chips and a sort menu (recent, A–Z, Z–A, most messages,
most members, oldest) are built in. The host owns the data, its header and its
filters, and adds host-only marks with `rowAside`. `ArchiveBrowser` uses it too, so
an archive-ui update moves both lists together. Rebuild with `npm run build` in
`packages/archive-ui` and `npm pack`; the 0.1.19 build reproduced its vendored
tarball byte for byte the same way.
