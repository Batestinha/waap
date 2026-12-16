# Upstream-dependent components

Some core code can break, or needs updating, because someone else shipped
something. `ops/upstream-components.json` lists that code as components, so it
can be tested, repaired and eventually released separately from the rest of core.

Plugins are not part of this. They are developed and released independently, and
neither the registry nor the check looks at `src/plugins`.

## What counts

Code belongs to a component when at least one of these is true:

- It relies on undocumented behaviour that someone else controls, such as
  WhatsApp Web's modules or page structure.
- It calls a live outside service whose changes can break it.
- It depends on something that needs frequent security updates, such as Chromium.

Ordinary libraries (Fastify, Prisma, Zod) do not count.

An upstream is `live` when it changes without any change on our side, and
`pinned` when it changes only when WAAP updates it. Live upstreams need scheduled
tests; pinned ones need regular, tested updates.

## What stays in core

The transport contract and routing, rate limits, the message ledger, permissions,
audit, the database, and the compatibility monitor's schedule and reports.

## Registry fields

| Field | Meaning |
| --- | --- |
| `upstreams` (top level) | Each upstream's kind, and how to recognise it: npm `packages`, `hosts`, source `patterns`. |
| `ordinaryHosts` | Hosts that may appear in core source without being an upstream. |
| `paths` | The files a component owns. `*` stays in one directory, `**` crosses directories, `{a,b}` is either. |
| `upstreams` | The only upstreams those files may use. |
| `contract` | What the rest of core may rely on. |
| `offlineSuites`, `liveTests` | Suites in `webCompatibility/suites.ts` and the monitor's live checks. |
| `release`, `rollback` | `core` ships with WAAP, `sidecar` ships separately, `bundle` ships as data the core loads (below); how to go back. |
| `repairPaths`, `repairSuites` | What the maintainers' repair job may change (full-match regular expressions) and which failed suites select it. |
| `repairTestPaths` | The tests a repair may change instead. A repair changes code or tests, never both; a test-only repair is qualified and waits for review. |

## The check

`npm run boundary:check` fails when core code outside a component starts using an
upstream, when a component uses an upstream it does not declare, or when core
calls a host the registry does not know. Either move the code into a component or
declare it. `scripts/upstream-boundary.baseline.json` holds the uses that
predate the check and may only shrink; after removing one, run
`node scripts/check-upstream-boundary.mjs --update`.

The label and the release are separate decisions. Most components are only
labelled.

## Private-probe bundles

The private probes' page code, `runPrivateProbeInPage`, can ship without a WAAP release. A bundle is that one
function, compiled, with its sha256, the probes it covers, and the sha256 of the built-in code it was checked
against. The release controller verifies a signed bundle and writes it to the `privateProbes.bundle.v1` setting;
every bot and the console read the setting at most once a minute (`privateProbeBundles.ts`) and use the bundle only
when it fits their build exactly (`privateProbes/runner.ts`). Otherwise, and whenever the setting cannot be read,
the built-in code runs. A WAAP release that changes the built-in code sets an older bundle aside by itself.

The console sends the code it runs with each viewer `check`, to a viewer whose `/hello` lists `probe-runner`, so
console and viewer always count the same code. The viewer identity then names that code
(`viewer-engine-2:<sha256 prefix>`), and the monitor's next journeys run with a new bundle on every account.

Anything else in `privateProbes/index.ts` (probe list, descriptors, host-side code) still ships with WAAP.

