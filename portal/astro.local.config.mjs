import config from './astro.config.mjs';
import { assertLocalDev } from '../packages/school/src/dev/local-guard.ts';
// Standalone Astro dev only: no adapter, so no Netlify emulator or account/config discovery.
// Production builds use astro.config.mjs, which picks the Netlify or Node adapter.
assertLocalDev();
// security: the trusted proxy hosts are for the deployed Node server only.
export default { ...config, adapter: undefined, security: undefined };
