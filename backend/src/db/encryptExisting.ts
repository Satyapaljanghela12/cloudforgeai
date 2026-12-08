import { query } from './query';
import { logger } from '../utils/logger';
import { blindIndex, decrypt, decryptField, encrypt, isEncrypted } from '../utils/crypto';

/**
 * One-time (but idempotent, run on every startup) encryption of sensitive columns
 * that were written as plaintext before encryption was added.
 *
 * - Only rows whose value is not already in the "v1:..." format are touched.
 * - Each value is encrypted and decrypted back before writing, so a bad key can't
 *   replace data with something unreadable.
 * - The UPDATE matches the old value, so a row changed concurrently is left alone
 *   and picked up on the next run.
 * - Logs contain table, column, id and counts only, never values.
 *
 * Table and column names below are fixed constants, never user input.
 */

const TARGETS: ReadonlyArray<{ table: string; columns: readonly string[] }> = [
  { table: 'vm_connections', columns: ['host', 'port', 'username', 'private_key'] },
  { table: 'github_connections', columns: ['access_token'] },
  { table: 'git_repositories', columns: ['github_repo'] },
  { table: 'project_domains', columns: ['vm_host'] },
  { table: 'deployments', columns: ['url'] },
];

async function encryptColumn(table: string, column: string): Promise<{ encrypted: number; failed: number }> {
  const res = await query<{ id: string; value: string }>(
    `SELECT id, ${column}::text AS value FROM ${table} WHERE ${column} IS NOT NULL`,
  );
  let encrypted = 0;
  let failed = 0;
  for (const row of res.rows) {
    if (isEncrypted(row.value)) continue;
    try {
      const enc = encrypt(row.value);
      if (decrypt(enc) !== row.value) throw new Error('round-trip mismatch');
      const updated = await query(
        `UPDATE ${table} SET ${column} = $1 WHERE id = $2 AND ${column}::text = $3`,
        [enc, row.id, row.value],
      );
      if (updated.rowCount) encrypted++;
    } catch {
      failed++;
      logger.error('Failed to encrypt existing value', { table, column, id: row.id });
    }
  }
  return { encrypted, failed };
}

/** Fill github_repo_bidx for rows that don't have one yet. */
async function fillRepoBlindIndex(): Promise<{ filled: number; failed: number }> {
  const res = await query<{ id: string; github_repo: string }>(
    'SELECT id, github_repo FROM git_repositories WHERE github_repo_bidx IS NULL',
  );
  let filled = 0;
  let failed = 0;
  for (const row of res.rows) {
    try {
      const bidx = blindIndex(decryptField(row.github_repo));
      const updated = await query(
        'UPDATE git_repositories SET github_repo_bidx = $1 WHERE id = $2 AND github_repo_bidx IS NULL',
        [bidx, row.id],
      );
      if (updated.rowCount) filled++;
    } catch {
      failed++;
      logger.error('Failed to set blind index', { table: 'git_repositories', column: 'github_repo_bidx', id: row.id });
    }
  }
  return { filled, failed };
}

export async function encryptExistingData(): Promise<void> {
  // Blind index first, while the repo name may still be plaintext (decryptField handles both).
  const bidx = await fillRepoBlindIndex();
  if (bidx.filled || bidx.failed) {
    logger.info('Blind index backfill', { table: 'git_repositories', ...bidx });
  }

  for (const { table, columns } of TARGETS) {
    for (const column of columns) {
      try {
        const counts = await encryptColumn(table, column);
        if (counts.encrypted || counts.failed) {
          logger.info('Encrypted existing values', { table, column, ...counts });
        }
      } catch (err) {
        logger.error('Encrypting existing values failed', { table, column, error: (err as Error).message });
      }
    }
  }
}
