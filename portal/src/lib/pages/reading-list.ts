import type { AstroGlobal } from 'astro';
import { familyStudents, listGuardianDocuments, listPublishedDocs, versionName, categoryLabel, formatTag, CATEGORY_LABELS, PAGE_CATEGORY } from '@tca/school';
import { inReadingList, isStaffOnly, type DocViewer } from '@tca/school/document-access';

/** One thing on someone's Documents page: a written document (opens the reader) or a file (opens its preview). */
export type ReadingItem = {
	key: string; kind: 'page' | 'file'; id: string; title: string; tag: 'Page' | 'PDF' | 'File'; category: string;
	/** The household's own file ("For your family"). */
	mine: boolean;
	/** Staff only: marked so a teacher who is also a parent doesn't forward it. */
	staffOnly: boolean;
	href: string; updatedAt: string; meta: string;
	file?: { contentType: string; fileName: string; size: number };
};

export const FAMILY_GROUP = 'For your family';
const size = (bytes: number) => bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

/**
 * /documents for everyone who reads documents: families, staff and admins. Written and uploaded
 * documents together, each shown only if `inReadingList` (the shared rule) allows it; the
 * household's own files first, then by category. ?doc=<id> previews a file, ?category= and ?q= filter.
 */
export async function loadReadingList(Astro: AstroGlobal, family: NonNullable<AstroGlobal['locals']['family']>) {
	const roles = (Astro.locals.roles ?? family.roles) as string[];
	const params = Astro.url.searchParams;
	const [students, pages, files] = await Promise.all([
		familyStudents(family.id),
		listPublishedDocs(['public', 'families', 'staff']),
		listGuardianDocuments({ id: family.id, roles }),
	]);
	const viewer: DocViewer = { id: family.id, roles, grades: students.map((student) => student.grade) };
	const all: ReadingItem[] = [
		...pages.filter((doc) => inReadingList({ kind: 'page', audience: doc.audience }, viewer)).map((doc): ReadingItem => ({
			key: `page-${doc.id}`, kind: 'page', id: doc.id, title: doc.title, tag: 'Page', category: PAGE_CATEGORY, mine: false, staffOnly: isStaffOnly({ kind: 'page', audience: doc.audience }),
			href: `/documents/${doc.slug}`, updatedAt: doc.version.publishedAt, meta: doc.version.label || versionName(doc.version),
		})),
		// listGuardianDocuments already applies inReadingList to files.
		...files.map((doc): ReadingItem => ({
			key: `file-${doc.id}`, kind: 'file', id: doc.id, title: doc.title, tag: formatTag({ kind: 'file', contentType: doc.contentType, fileName: doc.fileName }),
			category: categoryLabel(doc.category), mine: doc.audience === 'family', staffOnly: isStaffOnly({ kind: 'file', audience: doc.audience }),
			href: `/documents?doc=${doc.id}`, updatedAt: doc.updatedAt, meta: size(doc.size),
			file: { contentType: doc.contentType, fileName: doc.fileName, size: doc.size },
		})),
	];
	const library = all.filter((item) => !item.mine);
	const categories = CATEGORY_LABELS.filter((label) => library.some((item) => item.category === label));
	const category = categories.find((label) => label === params.get('category')) ?? '';
	const q = params.get('q') || '';
	const needle = q.trim().toLowerCase();
	const match = (item: ReadingItem) => !needle || `${item.title} ${item.category}`.toLowerCase().includes(needle);
	const mine = all.filter((item) => item.mine && match(item) && !category).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
	const groups = categories.filter((label) => !category || label === category)
		.map((label) => [label, library.filter((item) => item.category === label && match(item)).sort((a, b) => a.title.localeCompare(b.title))] as const)
		.filter(([, items]) => items.length > 0);
	const selected = all.find((item) => item.kind === 'file' && item.id === params.get('doc'));
	return { roles, all, mine, groups, categories, category, q, selected, staff: roles.includes('staff') || roles.includes('admin') };
}
