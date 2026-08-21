const variableName = 'WABP_MFA_POSTGRES_TEST_DATABASE_URL';
const raw = process.env[variableName]?.trim() ?? '';

if (!raw) {
  fail(`${variableName} is required for the Topomare MFA PostgreSQL predeploy gate.`);
}

let parsed;
try {
  parsed = new URL(raw);
} catch {
  fail(`${variableName} must be a valid PostgreSQL URL.`);
}

if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
  fail(`${variableName} must use the PostgreSQL protocol.`);
}
const databaseName = decodeURIComponent(parsed.pathname.slice(1)).trim().toLowerCase();
if (!databaseName || ['postgres', 'template0', 'template1'].includes(databaseName)) {
  fail(`${variableName} must select a dedicated non-system test database.`);
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}
