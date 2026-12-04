/**
 * sha256 of ./index.ts, the private-probe code. The console and the viewer engine are built
 * separately, and the console counts probe results from the viewer only when both were built
 * from the same probe code. tests/privateProbeCodeHash.test.ts fails until this is updated:
 *   sha256sum src/platform/transport/privateProbes/index.ts
 */
export const PRIVATE_PROBE_CODE_HASH = '301cf40515ca18d1aa17117416fb0d4649607c29233cc9bbcc8ae24df885c8cb';
