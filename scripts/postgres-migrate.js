const { Pool } = require('pg');

const { assertLocalTestDatabaseUrl } = require('../src/postgres-config');
const { runPostgresMigrations } = require('../src/postgres-migrations');

const connectionString =
  process.env.POSTGRES_TEST_URL ??
  'postgresql://lead_qualification:local_dev_only@127.0.0.1:55432/lead_qualification_test';

async function main() {
  assertLocalTestDatabaseUrl(connectionString);
  const pool = new Pool({ connectionString, max: 2, connectionTimeoutMillis: 5000 });
  try {
    const applied = await runPostgresMigrations(pool);
    process.stdout.write(
      `${JSON.stringify({ status: 'succeeded', applied_migrations: applied })}\n`,
    );
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(
      `${JSON.stringify({
        status: 'failed',
        internal_error_code:
          error?.internal_error_code ?? 'postgres_migration_failed',
      })}\n`,
    );
    process.exitCode = 1;
  });
}

module.exports = { main };
