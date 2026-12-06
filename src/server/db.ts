// Connection pool and transaction helper.
import pg from 'pg';
import type { Logger } from 'pino';

export function createPool(databaseUrl: string, logger: Logger): pg.Pool {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: 10,
    connectionTimeoutMillis: 3000,
  });
  pool.on('error', (err) => logger.error({ errName: err.name }, 'idle database client error'));
  return pool;
}

/**
 * Runs work in one transaction: commit on success, rollback on any error (SEC-041).
 * Use only the given client inside; row locks are held until this returns.
 */
export async function withTransaction<T>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    // After a failed statement that work() swallowed, COMMIT silently rolls back: treat as failure.
    const end = await client.query('COMMIT');
    if (end.command !== 'COMMIT') throw new Error('transaction was rolled back');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {
      broken = true;
    });
    throw err;
  } finally {
    client.release(broken); // a client that cannot roll back is destroyed, not reused
  }
}
