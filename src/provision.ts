import { isUtf8 } from 'node:buffer';
import { createPasswordVerifier, maxPasswordBytes } from './credentials.js';
import { DatabaseConfigurationError, withDatabase } from './database.js';

const defaultMinPasswordBytes = 1;

function fail(message: string): void {
  console.error(`Provisioning failed. ${message}`);
  process.exitCode = 1;
}

async function readPassword(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > maxPasswordBytes + 1) throw new Error();
    chunks.push(chunk);
  }
  const input = Buffer.concat(chunks);
  return input.at(-1) === 10 ? input.subarray(0, -1) : input;
}

async function provision(): Promise<void> {
  const configuredMin = process.env.ROADMAP_MIN_PASSWORD_BYTES;
  const minPasswordBytes = configuredMin === undefined ? defaultMinPasswordBytes : Number(configuredMin);
  if ((configuredMin !== undefined && /[^0-9]/.test(configuredMin)) ||
      !Number.isInteger(minPasswordBytes) || minPasswordBytes < 1 || minPasswordBytes > maxPasswordBytes) {
    return fail(`Invalid configuration. Set ROADMAP_MIN_PASSWORD_BYTES to an integer from 1 to ${maxPasswordBytes}.`);
  }
  if (process.argv.length !== 2 || process.stdin.isTTY) {
    return fail('Invalid password input. Supply the password through stdin without command-line arguments.');
  }

  let password: Buffer;
  try {
    password = await readPassword();
  } catch {
    return fail(`Invalid password input. Supply one line of at most ${maxPasswordBytes} UTF-8 bytes through stdin.`);
  }
  try {
    if (!isUtf8(password) || password.length < minPasswordBytes || password.length > maxPasswordBytes ||
        password.includes(10) || password.includes(13) || password.includes(0)) {
      return fail(`Invalid password input. Supply one line of ${minPasswordBytes} to ${maxPasswordBytes} UTF-8 bytes without NUL or carriage return.`);
    }
    const { salt, hash } = await createPasswordVerifier(password);
    try {
      await withDatabase(2000, (client) => client.query(
        `INSERT INTO public.operator_credentials (singleton, salt, scrypt_hash) VALUES (true, $1, $2)
         ON CONFLICT (singleton) DO UPDATE SET salt = EXCLUDED.salt, scrypt_hash = EXCLUDED.scrypt_hash`,
        [salt, hash],
      ));
    } catch (error) {
      if (error instanceof DatabaseConfigurationError) {
        return fail('Invalid database configuration. Set PGHOST, PGUSER and PGDATABASE.');
      }
      return fail('Database write failed. Check database connectivity, migration 002 and provisioning permissions.');
    }
    console.log('Operator password set.');
  } finally {
    password.fill(0);
  }
}

provision().catch(() => fail('Could not generate the operator password verifier.'));
