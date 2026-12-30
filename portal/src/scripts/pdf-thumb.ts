// A PDF flyer's first page as a small image, drawn in the staff browser at upload time.
// Loaded on demand by the announcement composer only (pdf.js is a large chunk).
import { GlobalWorkerOptions, getDocument } from 'pdfjs-dist';
import workerSrc from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

GlobalWorkerOptions.workerSrc = workerSrc;

/** Page 1 at up to 900px wide: PNG if it fits the budget, else JPEG, else null. */
export async function pdfFirstPage(file: File, budget: number, signal?: AbortSignal): Promise<File | null> {
	const data = new Uint8Array(await file.arrayBuffer());
	if (signal?.aborted) return null;
	const task = getDocument({ data });
	// The composer gave up waiting: stop the worker too.
	signal?.addEventListener('abort', () => void task.destroy(), { once: true });
	try {
		const pdf = await task.promise;
		const page = await pdf.getPage(1);
		const base = page.getViewport({ scale: 1 });
		// At most 900px wide and 2400px tall, so a tall page shrinks rather than gets cut off.
		const viewport = page.getViewport({ scale: Math.min(2, 900 / base.width, 2400 / base.height) });
		const canvas = document.createElement('canvas');
		canvas.width = Math.ceil(viewport.width);
		canvas.height = Math.ceil(viewport.height);
		const context = canvas.getContext('2d');
		if (!context) return null;
		context.fillStyle = '#fff';
		context.fillRect(0, 0, canvas.width, canvas.height);
		await page.render({ canvas, canvasContext: context, viewport }).promise;
		const blob = (type: string, quality?: number) => new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
		const name = file.name.replace(/\.[^.]*$/, '');
		const png = await blob('image/png');
		if (png && png.size <= budget) return new File([png], `${name}-page1.png`, { type: 'image/png' });
		const jpeg = await blob('image/jpeg', 0.85);
		if (jpeg && jpeg.size <= budget) return new File([jpeg], `${name}-page1.jpg`, { type: 'image/jpeg' });
		return null;
	} finally {
		await task.destroy();
	}
}
