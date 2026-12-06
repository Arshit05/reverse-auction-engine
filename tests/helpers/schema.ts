// Test schemas are created and migrated as the owner role (TEST_MIGRATION_DATABASE_URL), while the
// tests themselves run as the app role (TEST_DATABASE_URL), as in production (CR-1).
import pg from 'pg';
import { runMigrations } from '../../scripts/migrate.ts';

function ownerPool(options?: string): pg.Pool {
  const url = process.env.TEST_MIGRATION_DATABASE_URL;
  if (!url) throw new Error('Missing environment variable: TEST_MIGRATION_DATABASE_URL');
  return new pg.Pool({ connectionString: url, max: 1, options });
}

/** Applies pending migrations in an existing schema as the owner. Returns the files applied. */
export async function migrateSchema(schema: string): Promise<string[]> {
  const pool = ownerPool(`-c search_path=${schema}`);
  try {
    return await runMigrations(pool);
  } finally {
    await pool.end();
  }
}

/** Creates the schema and applies all migrations in it as the owner. Returns the files applied. */
export async function provisionSchema(schema: string): Promise<string[]> {
  const admin = ownerPool();
  try {
    await admin.query(`CREATE SCHEMA ${schema}`); // generated identifier, never user input
  } finally {
    await admin.end();
  }
  return migrateSchema(schema);
}

export async function dropSchema(schema: string): Promise<void> {
  const pool = ownerPool();
  try {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  } finally {
    await pool.end();
  }
}
