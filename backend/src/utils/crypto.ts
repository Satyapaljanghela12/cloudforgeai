import crypto from 'crypto';
import { config } from '../config/env';

/**
 * Symmetric encryption for secrets stored in the database (env var values).
 *
 * AES-256-GCM with a random 12-byte IV per value. The stored format is
 * "v1:<iv>:<authTag>:<ciphertext>", all base64. GCM's auth tag means a
 * tampered value fails to decrypt instead of returning garbage.
 *
 * Key: ENCRYPTION_KEY from .env (any string; hashed to 32 bytes). If it's not
 * set, we derive one from JWT_SECRET so dev works out of the box. Set a
 * dedicated ENCRYPTION_KEY in production: rotating JWT_SECRET would otherwise
 * make stored values unreadable.
 */

const key = crypto
  .createHash('sha256')
  .update(process.env.ENCRYPTION_KEY || `cloudforge-env:${config.jwtSecret}`)
  .digest();

export function encrypt(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
}

export function decrypt(stored: string): string {
  const [version, ivB64, tagB64, dataB64] = stored.split(':');
  if (version !== 'v1' || !ivB64 || !tagB64 || dataB64 === undefined) {
    throw new Error('Unrecognised encrypted value format');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
}
