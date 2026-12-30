import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('tuition page hosts the 2027-2028 policy and keeps last year reachable', () => {
	const page = read('src/pages/resources/tuition.astro');
	const pdfPath = 'public/TCA-Tuition-and-Fee-Policy-2027-2028.pdf';

	assert.equal(existsSync(new URL(`../${pdfPath}`, import.meta.url)), true);
	assert.match(page, /2027-2028 school year/);
	assert.match(page, /\/TCA-Tuition-and-Fee-Policy-2027-2028\.pdf/);
	assert.match(page, /View Fullscreen/);
	assert.match(page, /Download PDF/);
	assert.match(page, />\s*2026-2027\s*</);
	assert.match(page, /pubId=c9ee76dac49eb9ec373f369b391aa6cd/);
	assert.doesNotMatch(page, /flipbook/i);
	assert.doesNotMatch(page, /on Issuu/);
	assert.match(page, /does not apply when tuition is paid with CHOOSE Act funds/);
	assert.match(page, /May 1 and October 1/);
});
