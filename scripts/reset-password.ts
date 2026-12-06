// Sets a new password and signs the user out everywhere (SEC-007).
// Usage: npm run reset-password -- --email user@example.com
import type pg from 'pg';
import { writeAudit } from '../src/server/audit.ts';
import { hashPassword } from '../src/server/auth/password.ts';
import { withTransaction } from '../src/server/db.ts';
import { assertPassword, emailArgument, normaliseEmail, readPassword, runScript } from './lib.ts';

export async function resetPassword(pool: pg.Pool, email: string, password: string): Promise<void> {
  const address = normaliseEmail(email);
  assertPassword(password, address);
  const passwordHash = await hashPassword(password);
  await withTransaction(pool, async (client) => {
    const updated = await client.query<{ id: string }>(
      'UPDATE users SET password_hash = $2 WHERE email = $1 RETURNING id',
      [address, passwordHash],
    );
    const id = updated.rows[0]?.id;
    if (!id) throw new Error('No account with this email.');
    // The session middleware stores the signed-in user as session.userId.
    await client.query("DELETE FROM sessions WHERE sess ->> 'userId' = $1", [id]);
    await writeAudit(client, { type: 'password_reset', data: { userId: id } });
  });
}

if (import.meta.main) {
  await runScript(async (pool) => {
    const email = emailArgument();
    await resetPassword(pool, email, await readPassword());
    console.log('Password reset; existing sessions removed.');
  });
}
