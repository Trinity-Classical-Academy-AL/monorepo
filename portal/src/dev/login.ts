import { randomUUID } from 'node:crypto';
import { db, dbReady, getFamily, issueFamilySession, FAMILY_COOKIE } from '@tca/school';
import { isLocalDev } from '../../../packages/school/src/dev/local-guard.ts';
import { DEV_ACCOUNTS } from '../../../packages/school/src/dev/accounts.ts';
import { landingAfterAuth, originOk } from '../lib/security.ts';
import { signInLanding } from '../lib/landing.ts';
import type { APIContext } from 'astro';

/** Imported only inside import.meta.env.DEV; production has no route or switcher. */
export async function devLogin(context: APIContext): Promise<Response> {
  if (!isLocalDev()) return new Response('Not found', { status: 404 });
  if (context.request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  if (!originOk(context.request) || context.request.headers.get('sec-fetch-site') === 'cross-site') return new Response('Forbidden', { status: 403 });
  const form = await context.request.formData();
  const role = String(form.get('role') || '');
  const options = {httpOnly:true, sameSite:'lax' as const, path:'/', secure:context.url.protocol==='https:'};
  if(role==='signed-out') {
    context.cookies.delete(FAMILY_COOKIE, {path:'/'});
    context.cookies.delete('tca_after_login', {path:'/'});
    return context.redirect('/',303);
  }
  // A brand-new family every time: no children, no application, nothing booked.
  if(role==='fresh') {
    await dbReady();
    const id = randomUUID(), stamp = Date.now(), email = `fresh-${stamp}@example.com`;
    await db()`insert into families (id, name, email, phone, password_hash, roles) values (${id}, ${`Fresh ${String(stamp).slice(-4)}`}, ${email}, '', '', ${[]})`;
    await getFamily(id); // creates its sign-in row
    context.cookies.set(FAMILY_COOKIE, issueFamilySession(id, email), options);
    return context.redirect(landingAfterAuth(context.cookies, [], email),303);
  }
  if (!Object.hasOwn(DEV_ACCOUNTS, role)) return new Response('Unknown dev role', {status:400});
  const account = DEV_ACCOUNTS[role as keyof typeof DEV_ACCOUNTS];
  await dbReady();
  const [family] = await db()`select id, roles from families where lower(email) = ${account.email}`;
  if (!family) return new Response('Run npm run dev:seed first.', {status:409});
  context.cookies.set(FAMILY_COOKIE, issueFamilySession(String(family.id), account.email), options);
  // Like every sign-in: back to the page that asked for it, else the home of the person's own access (lib/landing.ts).
  return context.redirect(await signInLanding(context.cookies, String(family.id), account.email),303);
}

export async function withDevTools(context: APIContext, next: () => Promise<Response>): Promise<Response> {
  if (!isLocalDev()) return context.url.pathname === '/dev/login' ? new Response('Not found',{status:404}) : next();
  if(context.url.pathname === '/dev/login') return devLogin(context);
  const menuOn = process.env.DEV_ROLES_MENU !== "off"; // CI e2e: keep local mode, hide the menu
  // Signed in: a "Dev: switch role" submenu inside the account menu (AccountMenu, MobileMenu render it).
  if(menuOn) context.locals.devMenu = `<details class="ap-dev" data-dev-roles><summary><span>Dev: switch role</span><svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg></summary><form action="/dev/login" method="post" data-astro-reload>${[...Object.keys(DEV_ACCOUNTS),'fresh','signed-out'].map(role=>`<button name="role" value="${role}" role="menuitem"${role in DEV_ACCOUNTS?` title="${DEV_ACCOUNTS[role as keyof typeof DEV_ACCOUNTS].email}"`:''}>${role}</button>`).join('')}</form></details>`;
  const response = await next();
  if(!menuOn)return response;
  if(!response.headers.get('content-type')?.includes('text/html'))return response;
  const text = await response.text();
  // No account menu on the page (signed out): the floating menu, bottom left.
  if(text.includes('data-dev-roles'))return new Response(text,{status:response.status,headers:response.headers});
  const buttons = [...Object.keys(DEV_ACCOUNTS),'fresh','signed-out'].map(role=>`<button name="role" value="${role}" style="padding:4px 8px;font:12px system-ui;cursor:pointer">${role}</button>`).join(' ');
  const markup = `<details data-dev-roles style="position:fixed;bottom:8px;left:8px;z-index:2147483647;background:#fff;color:#222;border:1px solid #aaa;border-radius:8px;padding:6px;font:12px system-ui"><summary style="cursor:pointer">Dev roles</summary><form action="/dev/login" method="post" data-astro-reload style="display:flex;gap:4px;margin-top:6px">${buttons}</form></details>`;
  return new Response(text.replace('</body>',markup+'</body>'),{status:response.status,headers:response.headers});
}
