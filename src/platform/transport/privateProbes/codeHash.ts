/**
 * sha256 of ./index.ts, the private-probe code. The console and the viewer engine are built
 * separately, and the console counts probe results from the viewer only when both were built
 * from the same probe code. tests/privateProbeCodeHash.test.ts fails until this is updated:
 *   sha256sum src/platform/transport/privateProbes/index.ts
 */
export const PRIVATE_PROBE_CODE_HASH = '5560b37895986f97e08005a0b273d4ff9a24f764ad2e0f56301c2cd446659060';
