const SAFE_EXTENSION_NAME = /^[a-z_][a-z0-9_-]*$/u;

export function normalizePostgresExtensionNames(value, label = 'PostgreSQL extension contract') {
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array.`);
  }
  const names = value.map((entry) => {
    if (typeof entry !== 'string' || !SAFE_EXTENSION_NAME.test(entry)) {
      throw new Error(`${label} contains an unsafe or unsupported extension name.`);
    }
    return entry;
  });
  if (new Set(names).size !== names.length) {
    throw new Error(`${label} contains a duplicate extension name.`);
  }
  return names.sort();
}

export function assertPostgresExtensionContract(expected, actual, label = 'PostgreSQL restore') {
  const expectedNames = normalizePostgresExtensionNames(expected, `${label} expected extensions`);
  const actualNames = normalizePostgresExtensionNames(actual, `${label} actual extensions`);
  if (JSON.stringify(actualNames) !== JSON.stringify(expectedNames)) {
    throw new Error(
      `${label} extension mismatch: expected ${JSON.stringify(expectedNames)}, got ${JSON.stringify(actualNames)}.`
    );
  }
  return actualNames;
}
