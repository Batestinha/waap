/**
 * sha256 of ./index.ts, the private-probe code. The console and the viewer engine are built
 * separately, and the console counts probe results from the viewer only when both were built
 * from the same probe code. tests/privateProbeCodeHash.test.ts fails until this is updated:
 *   sha256sum src/platform/transport/privateProbes/index.ts
 */
export const PRIVATE_PROBE_CODE_HASH = '45996fc2f0078f7ce1e9d792b5784f8fba2cfefbdd92f322912787f9603f59ca';
