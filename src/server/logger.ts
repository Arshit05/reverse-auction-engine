import { pino, type DestinationStream, type Logger } from 'pino';

const SECRET_KEYS = [
  'password', 'passwordHash', 'password_hash', 'token', 'tokenHash', 'cookie',
  'authorization', 'sessionId', 'sessionSecret', 'databaseUrl', 'gstin', 'contactPhone',
];

/** Safety net only (SEC-050): do not pass secrets or personal data to the logger at all. */
export function createLogger(destination?: DestinationStream): Logger {
  const paths = SECRET_KEYS.flatMap((key) => [key, `*.${key}`, `*.*.${key}`]);
  return pino({ redact: { paths, censor: '[redacted]' } }, destination);
}

/** Removes invite tokens from request paths before they are logged. */
export function safePath(path: string): string {
  return path.replace(/(\/invites?\/)[^/?#]+/gi, '$1[redacted]');
}
