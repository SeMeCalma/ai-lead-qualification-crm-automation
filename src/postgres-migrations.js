const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MIGRATION_LOCK_ID = '5184702193081642';
const migrationsDirectory = path.join(__dirname, '..', 'migrations');

function migrationFiles() {
  return fs
    .readdirSync(migrationsDirectory)
    .filter((filename) => /^\d{3}_[a-z0-9_]+\.sql$/.test(filename))
    .sort();
}

async function runPostgresMigrations(pool) {
  if (typeof pool?.connect !== 'function') {
    throw new TypeError('migration runner requires a PostgreSQL pool');
  }

  const client = await pool.connect();
  const applied = [];
  try {
    await client.query('BEGIN');
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version text PRIMARY KEY,
        checksum text NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$'),
        applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
      )
    `);
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [
      MIGRATION_LOCK_ID,
    ]);

    for (const filename of migrationFiles()) {
      const sql = fs.readFileSync(path.join(migrationsDirectory, filename), 'utf8');
      const checksum = createHash('sha256').update(sql, 'utf8').digest('hex');
      const existing = await client.query(
        'SELECT checksum FROM schema_migrations WHERE version = $1',
        [filename],
      );
      if (existing.rowCount === 1) {
        if (existing.rows[0].checksum !== checksum) {
          throw new TypeError('an applied PostgreSQL migration has changed');
        }
        continue;
      }

      await client.query(sql);
      await client.query(
        'INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)',
        [filename, checksum],
      );
      applied.push(filename);
    }

    await client.query('COMMIT');
    return applied;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error instanceof TypeError) throw error;
    const safeError = new Error('PostgreSQL migration failed');
    safeError.internal_error_code = 'postgres_migration_failed';
    throw safeError;
  } finally {
    client.release();
  }
}

module.exports = { runPostgresMigrations };
