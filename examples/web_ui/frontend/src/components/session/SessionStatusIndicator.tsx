import type { SessionStatus } from '@/api';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useTranslation } from '@/i18n/useI18n';
import { cn } from '@/lib/utils';

type IndicatorStatus = SessionStatus | 'missing';

const STATUS_STYLES: Record<IndicatorStatus, string> = {
	running: 'bg-blue-500 motion-safe:animate-pulse',
	completed: 'bg-emerald-500',
	failed: 'bg-destructive',
	interrupted: 'bg-muted-foreground',
	idle: 'bg-muted-foreground/35',
	awaiting_permission: 'bg-amber-500 motion-safe:animate-pulse',
	awaiting_external_result: 'bg-cyan-500 motion-safe:animate-pulse',
	missing: 'bg-muted-foreground/20',
};

interface SessionStatusIndicatorProps {
	status: SessionStatus | null;
	className?: string;
}

/** Compact, accessible execution-state marker for sidebar rows. */
export function SessionStatusIndicator({ status, className }: SessionStatusIndicatorProps) {
	const { t } = useTranslation();
	const displayStatus: IndicatorStatus = status ?? 'missing';
	const label = t(`session-status.${displayStatus}`);

	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<span
					role="img"
					aria-label={label}
					data-session-status={displayStatus}
					className={cn(
						'inline-flex size-4 shrink-0 items-center justify-center',
						className,
					)}
				>
					<span
						aria-hidden="true"
						className={cn('size-2 rounded-full', STATUS_STYLES[displayStatus])}
					/>
				</span>
			</TooltipTrigger>
			<TooltipContent side="right" sideOffset={6}>
				{label}
			</TooltipContent>
		</Tooltip>
	);
}
