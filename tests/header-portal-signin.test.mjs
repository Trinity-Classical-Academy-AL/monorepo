import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const header = read('src/components/Header.astro');
const { document } = parseHTML(`<html><body>${header.slice(header.indexOf('<header'), header.indexOf('</header>'))}</header></body></html>`);
const portalLinks = [...document.querySelectorAll('a')].filter((a) => /^\s*Portal sign-in\s*$/.test(a.textContent));

test('the school name no longer has a Family sign in pill beside it', () => {
	assert.doesNotMatch(header, /Family sign in|header-signin/);
});

test('Portal sign-in is the last, fifth item of the desktop menu', () => {
	const link = portalLinks.find((a) => a.closest('ol.nav-categories'));
	assert.ok(link, 'desktop Portal sign-in link');
	const item = link.closest('li');
	assert.equal(item.parentElement.lastElementChild, item);
	assert.equal(item.querySelector('span').textContent.trim(), 'V.');
	assert.equal(read('src/lib/nav.ts').match(/marker:\s*'/g).length, 4, 'four categories come before it');
	const trigger = document.querySelector('[data-category-trigger]');
	assert.equal(link.className, trigger.className, 'same type and hover as I–IV');
});

test('Portal sign-in is the last row of the phone menu and closes it', () => {
	const link = portalLinks.find((a) => a.closest('[data-mobile-nav]'));
	assert.ok(link, 'phone Portal sign-in link');
	const row = link.parentElement;
	assert.equal(row.parentElement.lastElementChild, row);
	assert.ok(link.hasAttribute('data-nav-link'));
	assert.equal(link.className, document.querySelector('[data-mobile-trigger]').className);
});

test('both Portal sign-in links go to the portal', () => {
	assert.equal(portalLinks.length, 2);
	// Astro's href={PORTAL_URL} is not HTML, so check it in the source.
	assert.equal(header.match(/href=\{PORTAL_URL\}/g).length, 2);
	assert.match(read('src/lib/links.ts'), /PORTAL_URL = 'https:\/\/portal\.trinityclassical\.academy'/);
});

test('Portal sign-in turns white over the home page video like the other items', () => {
	assert.match(
		header,
		/html:not\(\.is-scrolled\)\)\s*\.site-header\[data-home='true'\] \.nav-categories > li > a[^{]*\{\s*color: white;/,
	);
});

test('ClassReach Parent Login links stay under Families and in the footer', () => {
	assert.match(read('src/lib/nav.ts'), /label: 'Parent Login',\s*href: CLASSREACH_URL/);
	assert.match(read('src/components/Footer.astro'), /CLASSREACH_URL/);
});
