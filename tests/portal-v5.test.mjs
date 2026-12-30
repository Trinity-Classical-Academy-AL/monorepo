import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('tours are calendar items in a side sheet, once or weekly, with published capacity and a 4 MB flyer limit (a Netlify function takes ~4.5 MB of file)', () => {
	const tours = read('portal/src/pages/admin/calendar.astro') + read('portal/src/components/pages/calendar/ItemFields.astro');
	const sheet = read('portal/src/components/ui/Sheet.astro');
	const css = read('portal/public/css/portal.css');
	const schema = read('packages/school/src/schema.ts');
	const defaults = read('src/lib/admissions/defaults.ts');
	assert.match(tours, /<Sheet /);
	assert.match(sheet, /overlayClass = 'ov ov-side'/);
	assert.match(tours, /name="published"/);
	assert.match(tours, /name="repeats"/);
	assert.match(tours, /Every 2 weeks/);
	assert.match(tours, /Every month/);
	// One date of a repeating item: change or delete just it, it and the ones after, or all (Google Calendar style).
	assert.match(tours, /This and following/);
	assert.match(read('portal/src/components/pages/calendar/DeleteItem.astro'), /name="scope" value="following"/);
	assert.match(css, /\.ssheet\{/);
	assert.match(schema, /published boolean/);
	assert.match(schema, /prospect_children/);
	assert.match(defaults, /4 \* 1024 \* 1024/);
});

test('the banner editor keeps the popup fields and the design validation copy', () => {
	const page = read('portal/src/pages/admin/website.astro') + read('portal/src/components/pages/website/BannerEditor.astro') + read('portal/src/lib/pages/website.ts');
	const validation = read('src/lib/admissions/validation.ts');
	assert.match(page, /<h1>Website<\/h1>/);
	assert.match(page, /Open the flyer popup/);
	assert.match(page, /name="rsvpUrl"/);
	assert.match(page, /Banner saved\. Live on the website now\./);
	assert.match(page, /4 MB/);
	assert.match(validation, /Shorten to 120 characters or fewer\./);
	assert.match(validation, /Stop date is before the start date\./);
});

test('request a tour no longer asks for phone or grades', () => {
	const tour = read('portal/src/pages/tour.astro') + read('portal/src/components/pages/tour/TourBooking.astro') + read('portal/src/components/pages/tour/OtherTimeSheet.astro');
	assert.match(tour, /How many people are coming\?/);
	assert.match(tour, /Days that work/);
	assert.doesNotMatch(tour, /Children’s grades/);
	assert.doesNotMatch(tour, /name="phone"/);
});

test('sign-in keeps the Google handoff out of the client router', () => {
	const page = read('portal/src/pages/index.astro');
	assert.match(page, /data-astro-reload/);
	assert.match(page, /Google sign-in didn’t finish/);
	assert.match(page, /You’re signed out/);
});
