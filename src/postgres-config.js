const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function assertLocalTestDatabaseUrl(connectionString) {
  let parsed;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new TypeError('POSTGRES_TEST_URL must be a valid PostgreSQL URL');
  }

  const databaseName = decodeURIComponent(parsed.pathname.slice(1));
  if (parsed.search !== '') {
    throw new TypeError(
      'PostgreSQL integration URLs must not contain query parameters',
    );
  }
  if (
    !['postgres:', 'postgresql:'].includes(parsed.protocol) ||
    !LOOPBACK_HOSTS.has(parsed.hostname) ||
    !databaseName.endsWith('_test')
  ) {
    throw new TypeError(
      'PostgreSQL integration commands require a loopback database ending in _test',
    );
  }
  return parsed;
}

function readPostgresLeaseDurationMs(value = process.env.POSTGRES_LEASE_MS) {
  const parsed = Number(value ?? 30000);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 86400000) {
    throw new TypeError('POSTGRES_LEASE_MS must be an integer from 1 to 86400000');
  }
  return parsed;
}

module.exports = { assertLocalTestDatabaseUrl, readPostgresLeaseDurationMs };
