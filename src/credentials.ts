import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { withDatabase } from './database.js';

export const maxPasswordBytes = 256;

// Migration 002 stores a 16-byte salt and a 64-byte scrypt(N=2^17,r=8,p=1) result.
function derive(password: Buffer, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, { N: 131072, r: 8, p: 1, maxmem: 160 * 1024 * 1024 },
      (error, key) => error ? reject(error) : resolve(key));
  });
}

export async function createPasswordVerifier(password: Buffer): Promise<{ salt: Buffer; hash: Buffer }> {
  const salt = randomBytes(16);
  return { salt, hash: await derive(password, salt) };
}

export async function verifyPassword(password: Buffer): Promise<boolean> {
  const { rows } = await withDatabase(2000, (client) => client.query<{ salt: Buffer; scrypt_hash: Buffer }>(
    'SELECT salt, scrypt_hash FROM public.operator_credentials WHERE singleton',
  ));
  if (!rows.length) return false;
  return timingSafeEqual(await derive(password, rows[0].salt), rows[0].scrypt_hash);
}
