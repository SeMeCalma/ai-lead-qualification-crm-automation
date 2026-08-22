const assert = require('node:assert/strict');
const test = require('node:test');

const {
  assertLocalTestDatabaseUrl,
  readPostgresLeaseDurationMs,
} = require('../src/postgres-config');

test('PostgreSQL integration URL accepts only loopback test databases', () => {
  assert.doesNotThrow(() =>
    assertLocalTestDatabaseUrl(
      'postgresql://local:local@127.0.0.1:55432/qualification_test',
    ),
  );
  assert.throws(
    () =>
      assertLocalTestDatabaseUrl(
        'postgresql://local:local@database.example/qualification_test',
      ),
    /loopback database ending in _test/,
  );
  assert.throws(
    () =>
      assertLocalTestDatabaseUrl(
        'postgresql://local:local@127.0.0.1:55432/qualification',
      ),
    /loopback database ending in _test/,
  );
});

test('PostgreSQL integration URL rejects every query parameter fail closed', () => {
  const base =
    'postgresql://local:local@127.0.0.1:55432/qualification_test';
  const unsafeQueries = [
    'host=database.example',
    'options=-csearch_path%3Dproduction',
    'port=5432',
    'application_name=review',
    'HOST=database.example',
    '%68ost=database.example',
  ];

  for (const query of unsafeQueries) {
    assert.throws(
      () => assertLocalTestDatabaseUrl(`${base}?${query}`),
      /must not contain query parameters/,
      query,
    );
  }

  assert.doesNotThrow(() => assertLocalTestDatabaseUrl(base));
});

test('PostgreSQL lease duration is bounded and deterministic', () => {
  assert.equal(readPostgresLeaseDurationMs(undefined), 30000);
  assert.equal(readPostgresLeaseDurationMs('1500'), 1500);
  assert.throws(() => readPostgresLeaseDurationMs('0'), /POSTGRES_LEASE_MS/);
  assert.throws(() => readPostgresLeaseDurationMs('1.5'), /POSTGRES_LEASE_MS/);
  assert.throws(() => readPostgresLeaseDurationMs('86400001'), /POSTGRES_LEASE_MS/);
});
