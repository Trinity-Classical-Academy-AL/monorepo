import { Dialog } from '@ark-ui/react/dialog';
import { navigate } from 'astro:transitions/client';
import type { ReactNode } from 'react';
import { closesInPlace } from '../lib/dialogs';

// Closing only drops the dialog's own keys (/account?dialog=name → /account): the page behind is
// already right, so update the address without fetching or re-rendering it (scripts/interactions.ts).
async function go(href: string) {
	const target = new URL(href, location.href);
	await navigate(target.href, closesInPlace(new URL(location.href), target) ? { info: { portalDialog: true } } : undefined);
}

export function ArkDialog({ label, closeHref, children }: { label: string; closeHref: string; children: ReactNode }) {
	return (
		<Dialog.Root
			defaultOpen
			lazyMount={false}
			unmountOnExit={false}
			closeOnInteractOutside
			onOpenChange={(details) => {
				if (!details.open) window.setTimeout(() => void go(closeHref), 140);
			}}
		>
			<Dialog.Positioner className="ov">
				<Dialog.Content className="dlg" aria-label={label}>
					{children}
				</Dialog.Content>
			</Dialog.Positioner>
		</Dialog.Root>
	);
}
