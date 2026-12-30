/** Fake, disposable identities shared by seed and local quick sign-in. */
export const DEV_PASSWORD = 'Trinity-dev-only-2026!';
export const DEV_ACCOUNTS = {
  admin: { email: 'admin@example.com', name: 'Morgan Ellis', roles: ['admin'] },
  staff: { email: 'staff@example.com', name: 'Claire Bennett', roles: ['staff'] },
  guardian: { email: 'guardian@example.com', name: 'Rachel Brooks', roles: ['guardian'] },
  prospect: { email: 'prospect@example.com', name: 'Daniel Parker', roles: ['prospect'] },
  // Board only (no Admin): Families, notes, Contacted and the on-call schedule read only.
  board: { email: 'board@example.com', name: 'Avery Lane', roles: ['board'] },
};
