import { useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import { Database } from 'lucide-preact';
import type { Translator } from '../shared/i18n/types.ts';
import {
	billedInputTokens,
	cacheHitPercent,
	contextOccupancy,
	formatCompactTokens,
	formatExactTokens,
	type ContextOccupancy,
	type SessionTokenUsage,
} from '../shared/token-usage.ts';
import { useI18n } from './i18n-context.tsx';

/** Which meter panel, if any, is open below the composer. */
type OpenPanel = 'usage' | 'context' | undefined;

/** Ring geometry of the occupancy trigger: 14px viewBox, 2px stroke. */
const RING_RADIUS = 5.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

interface TokenUsageBarProps {
	/** Token accounting of the active session, absent before it reports any. */
	usage: SessionTokenUsage | undefined;
}

/**
 * Composer token meter, mirroring DeepSeek Harness: whole-session usage with
 * its cache-hit share, and the context-occupancy ring with the composition of
 * the next request. Both pills open their own panel above the composer.
 */
export function TokenUsageBar({ usage }: TokenUsageBarProps): JSX.Element | null {
	const { t } = useI18n();
	const [open, setOpen] = useState<OpenPanel>(undefined);
	const root = useRef<HTMLDivElement>(null);
	const occupancy = usage === undefined ? null : contextOccupancy(usage);

	useEffect(() => {
		if (open === undefined) {
			return;
		}
		const onPointerDown = (event: PointerEvent): void => {
			const target = event.target;
			if (root.current !== null && target instanceof Node && !root.current.contains(target)) {
				setOpen(undefined);
			}
		};
		const onKeyDown = (event: KeyboardEvent): void => {
			if (event.key === 'Escape') {
				setOpen(undefined);
			}
		};
		document.addEventListener('pointerdown', onPointerDown);
		document.addEventListener('keydown', onKeyDown);
		return () => {
			document.removeEventListener('pointerdown', onPointerDown);
			document.removeEventListener('keydown', onKeyDown);
		};
	}, [open]);

	// The meter unmounts its pills when the session loses its accounting; a
	// reopened panel must not reappear with the next reading.
	useEffect(() => {
		if (usage === undefined) {
			setOpen(undefined);
		}
	}, [usage]);

	if (usage === undefined) {
		return null;
	}
	const totals = usage.totals;
	const total = billedInputTokens(totals) + totals.outputTokens;
	const cacheHit = cacheHitPercent(totals);
	if (total === 0 && occupancy === null) {
		return null;
	}
	const toggle = (panel: OpenPanel): void => {
		setOpen(current => current === panel ? undefined : panel);
	};

	return (
		<div className="token-usage-bar" ref={root}>
			<div className="token-usage-anchor">
				<button
					type="button"
					className="token-usage-pill"
					aria-haspopup="dialog"
					aria-expanded={open === 'usage'}
					aria-label={usagePillLabel(total, cacheHit, t)}
					onClick={() => toggle('usage')}
				>
					<Database size={14} aria-hidden="true" />
					<span className="token-usage-pill-label">
						<span>{t('tokenCount', { count: formatCompactTokens(total, t) })}</span>
						{cacheHit === null
							? null
							: (
								<>
									<span className="token-usage-separator" aria-hidden="true">·</span>
									<span>{t('tokenCacheHitShort', { percent: cacheHit })}</span>
								</>
							)}
					</span>
				</button>
				{open === 'usage'
					? (
						<div
							className="token-usage-panel"
							role="dialog"
							aria-label={t('tokenUsageTitle')}
						>
							<TokenUsagePanel usage={usage} total={total} cacheHit={cacheHit} />
						</div>
					)
					: null}
			</div>
			{occupancy === null
				? null
				: (
					<div className="token-usage-anchor">
						<button
							type="button"
							className="token-usage-pill"
							aria-haspopup="dialog"
							aria-expanded={open === 'context'}
							aria-label={t('tokenContextAria', { percent: `${occupancy.percent}%` })}
							onClick={() => toggle('context')}
						>
							<ContextRing percent={occupancy.percent} />
							<span className="token-usage-pill-label">{occupancy.percent}%</span>
						</button>
						{open === 'context'
							? (
								<div
									className="token-usage-panel"
									role="dialog"
									aria-label={t('tokenContextUsed')}
								>
									<ContextPanel usage={usage} occupancy={occupancy} />
								</div>
							)
							: null}
					</div>
				)}
		</div>
	);
}

/** Panel listing the disjoint provider buckets behind the session total. */
function TokenUsagePanel({
	usage,
	total,
	cacheHit,
}: {
	usage: SessionTokenUsage;
	total: number;
	cacheHit: string | null;
}): JSX.Element {
	const { language, t } = useI18n();
	const count = (value: number): string => t('tokenCount', {
		count: formatExactTokens(value, language),
	});
	const totals = usage.totals;
	return (
		<>
			<div className="token-panel-heading">
				<span className="token-panel-heading-label">
					<Database size={14} aria-hidden="true" />
					<span>{t('tokenUsageTitle')}</span>
				</span>
				<span className="token-panel-heading-value">{count(total)}</span>
			</div>
			<div className="token-panel-rule" aria-hidden="true" />
			<dl className="token-panel-rows">
				{cacheHit === null ? null : (
					<>
						<dt>{t('tokenCacheHit')}</dt>
						<dd>{cacheHit}%</dd>
					</>
				)}
				<dt>{t('tokenUncachedInput')}</dt>
				<dd>{count(totals.uncachedInputTokens)}</dd>
				<dt>{t('tokenCacheRead')}</dt>
				<dd>{count(totals.cacheReadTokens)}</dd>
				{totals.cacheWriteTokens === 0
					? null
					: (
						<>
							<dt>{t('tokenCacheWrite')}</dt>
							<dd>{count(totals.cacheWriteTokens)}</dd>
						</>
					)}
				<dt>{t('tokenOutput')}</dt>
				<dd>{count(totals.outputTokens)}</dd>
			</dl>
		</>
	);
}

/** Panel showing occupancy plus the heuristic composition of the next request. */
function ContextPanel({
	usage,
	occupancy,
}: {
	usage: SessionTokenUsage;
	occupancy: ContextOccupancy;
}): JSX.Element {
	const { t } = useI18n();
	const breakdown = usage.breakdown;
	const breakdownTotal = breakdown === undefined
		? 0
		: breakdown.systemTokens + breakdown.toolsTokens + breakdown.messageTokens;
	const segments = breakdown === undefined || breakdownTotal === 0
		? [{ key: 'total', tone: undefined, width: occupancy.percent }]
		: [
			{ key: 'system', tone: 'system', width: occupancy.percent * breakdown.systemTokens / breakdownTotal },
			{ key: 'tools', tone: 'tools', width: occupancy.percent * breakdown.toolsTokens / breakdownTotal },
			{ key: 'messages', tone: 'messages', width: occupancy.percent * breakdown.messageTokens / breakdownTotal },
		];
	return (
		<>
			<div className="token-context-heading">
				<span className="token-context-headline">{t('tokenContextUsed')}</span>
				<span className="token-context-percent">{occupancy.percent}%</span>
				<span className="token-context-figures">
					{`~${formatCompactTokens(occupancy.usedTokens, t)} / ${formatCompactTokens(occupancy.contextWindow, t)}`}
				</span>
			</div>
			<div className="token-context-bar" aria-hidden="true">
				{segments
					.filter(segment => segment.width > 0)
					.map(segment => (
						<div
							className={`token-context-segment token-tone-${segment.tone ?? 'total'}`}
							key={segment.key}
							style={{ width: `${segment.width}%` }}
						/>
					))}
			</div>
			{breakdown === undefined
				? null
				: (
					<dl className="token-context-rows">
						<ContextRow tone="system" label={t('tokenContextSystem')} tokens={breakdown.systemTokens} />
						<ContextRow tone="tools" label={t('tokenContextTools')} tokens={breakdown.toolsTokens} />
						<ContextRow tone="messages" label={t('tokenContextMessages')} tokens={breakdown.messageTokens} />
					</dl>
				)}
		</>
	);
}

function ContextRow({
	tone,
	label,
	tokens,
}: {
	tone: 'system' | 'tools' | 'messages';
	label: string;
	tokens: number;
}): JSX.Element {
	const { t } = useI18n();
	return (
		<div className="token-context-row">
			<dt>
				<span className={`token-context-swatch token-tone-${tone}`} aria-hidden="true" />
				<span>{label}</span>
			</dt>
			<dd>{`~${formatCompactTokens(tokens, t)}`}</dd>
		</div>
	);
}

/** Occupancy ring drawn inside the second pill. */
function ContextRing({ percent }: { percent: number }): JSX.Element {
	return (
		<svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
			<circle className="token-ring-track" cx="7" cy="7" r={RING_RADIUS} />
			<circle
				className="token-ring-fill"
				cx="7"
				cy="7"
				r={RING_RADIUS}
				strokeDasharray={`${RING_CIRCUMFERENCE * percent / 100} ${RING_CIRCUMFERENCE}`}
				transform="rotate(-90 7 7)"
			/>
		</svg>
	);
}

/** Accessible label for the usage pill, matching its own visible reading. */
function usagePillLabel(total: number, cacheHit: string | null, t: Translator): string {
	const totalText = t('tokenCount', { count: formatCompactTokens(total, t) });
	return cacheHit === null
		? totalText
		: `${totalText} · ${t('tokenCacheHitShort', { percent: cacheHit })}`;
}
