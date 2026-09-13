/** Fixed official registry and publisher trust anchor, reviewed with the WABP release. */
export const WABS_OFFICIAL_REGISTRY_URL = 'https://batestinha.github.io/wabs/index.json';
export const WABS_OFFICIAL_PUBLISHER = {
  keyId: 'wabs-official-2026-09',
  publicKeyPem: '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA+5j3pA0nyuXqNiXRnPIManvvVr/V2uFUz86g0rNKZHU=\n-----END PUBLIC KEY-----\n',
  official: true
};
// SHA-256 of the DER public key: c7210bbd5344ce691ccdfb3124f6eb64d12f22f6330738439c584fcc8f431b41.
// Registry responses cannot change this trust anchor. Rotation requires a reviewed host policy change.
