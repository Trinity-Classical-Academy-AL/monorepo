// How much of one upload request the flyer's page-1 preview may use. Uploads go through a
// Netlify function: 6 MB per request after Base64 (4/3). Read 6 MB as 6,000,000 bytes and keep
// room for headers, so all files plus the letter stay under 4.4 MB.
export const REQUEST_FILES_MAX = 4_400_000;
export const PREVIEW_MAX = 1024 * 1024;

/** Bytes left for the preview, given the flyer and the rest of the form (0 = send no preview). */
export function previewBudget(flyerBytes: number, otherBytes: number): number {
	return Math.max(0, Math.min(PREVIEW_MAX, REQUEST_FILES_MAX - flyerBytes - otherBytes));
}
