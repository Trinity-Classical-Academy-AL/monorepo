/** Set by the hosts. Any of them, even empty, means this isn't a developer's machine. */
const DEPLOY_KEYS = [
  'NETLIFY', 'CONTEXT', 'DEPLOY_URL',
  'RAILWAY_ENVIRONMENT', 'RAILWAY_PROJECT_ID', 'RAILWAY_SERVICE_ID', 'RAILWAY_PUBLIC_DOMAIN', 'RAILWAY_PRIVATE_DOMAIN',
];

/** One boundary for destructive fixtures and local-only app features. Never include credentials in errors. */
export function isLocalDev(env: Record<string, string | undefined> = process.env): boolean {
  if (env.DEV_LOCAL !== '1' || DEPLOY_KEYS.some(key => env[key] !== undefined)) return false;
  try {
    const url = new URL(env.DATABASE_URL || '');
    return ['postgres:', 'postgresql:'].includes(url.protocol)
      && ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname)
      // postgres.js accepts connection overrides through query parameters.
      && [...url.searchParams.keys()].every(key => key === 'sslmode' && url.searchParams.get(key) === 'disable');
  } catch { return false; }
}

export function assertLocalDev(env: Record<string, string | undefined> = process.env): void {
  if (!isLocalDev(env)) throw new Error('Local dev refused: require DEV_LOCAL=1, a loopback Postgres DATABASE_URL, and no NETLIFY, CONTEXT, DEPLOY_URL or RAILWAY_* deploy environment variables.');
}
