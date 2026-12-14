# materialcn, vendored

Upstream: https://github.com/guillermo-rebolledo/materialcn (MIT, see LICENSE), commit 26284459f542e62645314726e2735ecffd58fa5d.

Copied: `src/components/ui` (without stories, tests, type-check files and the carousel), `src/lib/utils.ts`, `src/lib/palettes.ts`,
`src/components/theme-context.ts`, the shape, spacing, typography, elevation, state, z-index and layout tokens, `theme.css`,
the colour `@theme` mapping, and the utilities of `src/index.css`. Changes: `@/` imports made relative, `--font-sans` dropped
from theme.css (the host app keeps its font), class-variance-authority replaced by lib/cva.ts (our own, same call shape). Not copied: materialcn's colours (the kit maps the M3 roles onto each app's
palette in ../styles.css), its motion tokens, tw-animate-css and its base layer.

The kit's antd-shaped components (../components) are built from these. Apps may also import them directly from `@m3/ui/material`.
