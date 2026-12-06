// Creates a buyer account: the only way one is created (SEC-007).
// Usage: npm run seed:buyer -- --email buyer@example.com [--display-name "Acme Metals Pvt Ltd"]
//        npm run seed:buyer -- --email buyer@example.com --display-name "..." --name-only   (existing buyer)
// The display name is the buyer's BUSINESS name, not a personal name. It is shown publicly on invite pages.
import { parseArgs } from 'node:util';
import type pg from 'pg';
import { writeAudit } from '../src/server/audit.ts';
import { hashPassword } from '../src/server/auth/password.ts';
import { withTransaction } from '../src/server/db.ts';
import { assertPassword, normaliseEmail, readPassword, runScript } from './lib.ts';

export async function seedBuyer(pool: pg.Pool, email: string, password: string, displayName?: string): Promise<string> {
  const address = normaliseEmail(email);
  assertPassword(password, address);
  const name = displayName === undefined ? null : normaliseDisplayName(displayName);
  const passwordHash = await hashPassword(password);
  return withTransaction(pool, async (client) => {
    // An existing account is never overwritten or promoted.
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, role, display_name) VALUES ($1, $2, 'buyer', $3)
       ON CONFLICT (email) DO NOTHING RETURNING id`,
      [address, passwordHash, name],
    );
    const id = inserted.rows[0]?.id;
    if (!id) throw new Error('An account with this email already exists.');
    await writeAudit(client, { type: 'buyer_seeded', data: { userId: id } });
    return id;
  });
}

export function normaliseDisplayName(input: string): string {
  const name = input.trim();
  if (name.length < 1 || name.length > 80) throw new Error('Display name must be 1 to 80 characters.');
  return name;
}

/** Sets the display name of an existing buyer. Only the name changes; never a password or role. */
export async function setBuyerDisplayName(pool: pg.Pool, email: string, displayName: string): Promise<void> {
  const r = await pool.query(`UPDATE users SET display_name = $2 WHERE email = $1 AND role = 'buyer'`, [
    normaliseEmail(email), normaliseDisplayName(displayName),
  ]);
  if (r.rowCount !== 1) throw new Error('No buyer account with this email.');
}

if (import.meta.main) {
  await runScript(async (pool) => {
    const { values } = parseArgs({
      options: { email: { type: 'string' }, 'display-name': { type: 'string' }, 'name-only': { type: 'boolean' } },
    });
    if (!values.email) throw new Error('Usage: --email <address> [--display-name <business name>]');
    const email = normaliseEmail(values.email);
    const name = values['display-name'];
    if (values['name-only']) {
      if (name === undefined) throw new Error('Usage: --name-only needs --display-name <business name>');
      await setBuyerDisplayName(pool, email, name);
      console.log('Display name updated.');
      return;
    }
    await seedBuyer(pool, email, await readPassword(), name);
    console.log('Buyer account created.');
  });
}
