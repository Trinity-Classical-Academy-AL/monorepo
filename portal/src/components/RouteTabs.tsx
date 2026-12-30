import { Tabs } from '@ark-ui/react/tabs';
import { navigate } from 'astro:transitions/client';

type Tab = { href: string; label: string; current: boolean; title?: string };

export function RouteTabs({ tabs, label }: { tabs: Tab[]; label: string }) {
	const current = tabs.find((tab) => tab.current)?.href ?? tabs[0]?.href ?? '';
	return (
		<Tabs.Root
			value={current}
			unmountOnExit={false}
			onValueChange={(details) => {
				if (details.value && details.value !== current) {
					void navigate(details.value);
				}
			}}
		>
			<Tabs.List className="ptabs" aria-label={label}>
				{tabs.map((tab) => (
					<Tabs.Trigger key={tab.href} value={tab.href} className={tab.current ? 'on' : undefined} asChild>
						<a href={tab.href} title={tab.title} aria-current={tab.current ? 'page' : undefined}>{tab.label}</a>
					</Tabs.Trigger>
				))}
				<Tabs.Indicator />
			</Tabs.List>
		</Tabs.Root>
	);
}
