import path from 'node:path';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import netlify from '@astrojs/netlify';
import node from '@astrojs/node';
import react from '@astrojs/react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'astro/config';

const root = path.dirname(fileURLToPath(import.meta.url));
const cssHash = createHash('sha256');
for (const file of ['fonts.css', 'portal.css', 'responsive.css', 'app.css']) {
	cssHash.update(readFileSync(path.join(root, 'public/css', file)));
}
const cssVersion = cssHash.digest('hex').slice(0, 12);

// Production is on Netlify until the Railway cutover (docs/railway-migration.md), so Netlify is the default
// even without the NETLIFY variable, which only its hosted builds are sure to set. The standalone Node server is
// built when asked for (PORTAL_ADAPTER=node, as in build:node) or on Railway.
const { PORTAL_ADAPTER, NETLIFY, RAILWAY_ENVIRONMENT, RAILWAY_PROJECT_ID, RAILWAY_SERVICE_ID } = process.env;
const onRailway = !NETLIFY && Boolean(RAILWAY_ENVIRONMENT || RAILWAY_PROJECT_ID || RAILWAY_SERVICE_ID);
const useNetlify = PORTAL_ADAPTER !== 'node' && (PORTAL_ADAPTER === 'netlify' || !onRailway);
const site = 'https://portal.trinityclassical.academy';

/**
 * Hosts the Node server answers as. Behind Railway's proxy the server itself speaks plain HTTP, and
 * Astro only believes the Host and X-Forwarded-* headers for hosts listed here. Without this every
 * request looks like http://localhost, so form posts fail the same-origin check and cookies lose Secure.
 * Read at build time: RAILWAY_PUBLIC_DOMAIN is also set during Railway builds.
 */
function trustedHosts() {
	const hosts = [site, process.env.PORTAL_ORIGIN, process.env.RAILWAY_PUBLIC_DOMAIN && `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`]
		.filter((value) => value && URL.canParse(value))
		.map((value) => new URL(value).hostname);
	return [
		...[...new Set(hosts)].map((hostname) => ({ hostname, protocol: 'https' })),
		{ hostname: 'localhost', protocol: 'http' },
		{ hostname: '127.0.0.1', protocol: 'http' },
	];
}

export default defineConfig({
	output: 'server',
	// Authentication uses signed TCA cookies; Astro sessions are unused.
	session: false,
	// Prefetching is ours (src/scripts/prefetch.ts): the browser's copy of a private, revalidated page is never reused.
	prefetch: false,
	// CI's e2e server runs `astro dev`; the dev toolbar would sit over the page and catch clicks.
	devToolbar: { enabled: !process.env.CI },
	adapter: useNetlify ? netlify() : node({ mode: 'standalone' }),
	...(useNetlify ? {} : { security: { allowedDomains: trustedHosts() } }),
	integrations: [react()],
	site,
	vite: {
		define: { 'import.meta.env.PORTAL_CSS_VERSION': JSON.stringify(cssVersion) },
		plugins: [tailwindcss(), {
			name: 'local-dev-allowed-hosts',
			apply: 'serve',
			config: () => process.env.DEV_ALLOWED_HOSTS ? { server: { allowedHosts: process.env.DEV_ALLOWED_HOSTS.split(',').map(host => host.trim()).filter(Boolean) } } : {},
		}],
		envDir: path.resolve(root, '..'),
		server: { fs: { allow: [path.resolve(root, '..')] } },
		ssr: { noExternal: ['@tca/school'], external: ['postgres', '@netlify/blobs', '@aws-sdk/client-s3'] },
	},
});
