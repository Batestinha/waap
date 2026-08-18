export function normalizeExactSqliteRow(row, expectedFields, label = 'SQLite row') {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) {
    throw new Error(`${label} must be one SQLite result row.`);
  }
  if (
    !Array.isArray(expectedFields) ||
    expectedFields.length === 0 ||
    expectedFields.some((field) => typeof field !== 'string' || field.length === 0) ||
    new Set(expectedFields).size !== expectedFields.length
  ) {
    throw new Error(`${label} has an invalid expected-field contract.`);
  }

  const actualKeys = Reflect.ownKeys(row);
  if (actualKeys.some((key) => typeof key !== 'string')) {
    throw new Error(`${label} contains a non-string field.`);
  }
  const actualFields = [...actualKeys].sort();
  const normalizedExpectedFields = [...expectedFields].sort();
  if (JSON.stringify(actualFields) !== JSON.stringify(normalizedExpectedFields)) {
    throw new Error(
      `${label} fields do not match the exact contract: expected ${JSON.stringify(normalizedExpectedFields)}, got ${JSON.stringify(actualFields)}.`,
    );
  }

  return Object.fromEntries(expectedFields.map((field) => [field, row[field]]));
}
