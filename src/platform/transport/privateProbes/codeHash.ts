/**
 * sha256 of ./index.ts, the private-probe code. The console and the viewer engine are built
 * separately, and the console counts probe results from the viewer only when both were built
 * from the same probe code. tests/privateProbeCodeHash.test.ts fails until this is updated:
 *   sha256sum src/platform/transport/privateProbes/index.ts
 */
export const PRIVATE_PROBE_CODE_HASH = '3e19295b0c18a44f840cc3ef2d2a7bd5d6e0cf1671d3a863b18f535341eaaee6';
