/**
 * sha256 of ./index.ts, the private-probe code. The console and the viewer engine are built
 * separately, and the console counts probe results from the viewer only when both were built
 * from the same probe code. tests/privateProbeCodeHash.test.ts fails until this is updated:
 *   sha256sum src/platform/transport/privateProbes/index.ts
 */
export const PRIVATE_PROBE_CODE_HASH = '6d3148af4a30e7a9b5d8992fc61a071673daf6f87c00ecb8ca19ea7590196abf';
