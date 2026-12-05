import type { Translator } from './i18n/types.ts';
import { intlLocale, type Language } from './i18n/index.ts';
import {
	isNonNegativeInteger,
	isPositiveInteger,
	isRecord,
} from './value-validation.ts';

/**
 * Provider-reported token accounting for one session, mirroring DSH's
 * `tokenUsage` projection. The four buckets are disjoint; reasoning tokens are
 * already part of {@link SessionTokenUsageTotals.outputTokens}.
 */
export interface SessionTokenUsageTotals {
	uncachedInputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	outputTokens: number;
}

/** Heuristic composition of the next request, from DSH's `contextBreakdown`. */
export interface SessionContextBreakdown {
	systemTokens: number;
	toolsTokens: number;
	messageTokens: number;
}

/**
 * Token accounting and context occupancy for the active session.
 *
 * `pressureTokens` / `projectedTokens` / `contextWindow` come from DSH's
 * `contextPressure` projection: a last-wins provider sample, the estimate for
 * the next request, and the route capacity. They are deliberately not one
 * atomic observation, which is why occupancy is display-only.
 */
export interface SessionTokenUsage {
	totals: SessionTokenUsageTotals;
	/** Prompt size reported by the most recent request. */
	pressureTokens?: number;
	/** What the next request's prompt would cost. */
	projectedTokens?: number;
	/** Advertised route capacity, absent when the adapter declares none. */
	contextWindow?: number;
	breakdown?: SessionContextBreakdown;
}

/** Bounded context occupancy shown by the meter and its panel. */
export interface ContextOccupancy {
	percent: number;
	usedTokens: number;
	contextWindow: number;
}

/**
 * Sum the three disjoint prompt-side billing buckets.
 *
 * @param totals - accumulated session usage.
 * @returns billed input tokens, or 0 before the first request.
 */
export function billedInputTokens(totals: SessionTokenUsageTotals): number {
	return totals.uncachedInputTokens + totals.cacheReadTokens + totals.cacheWriteTokens;
}

/**
 * Display-ready cache-hit share of the session's prompt input.
 *
 * Ported from DSH's `formatCacheHitPercent`: a partial hit must never round up
 * to a full 100%, so a ratio whose plain rounding would reach 100 falls back to
 * the fewest extra decimal places that still show the miss.
 *
 * @param cacheReadTokens - prompt tokens served from cache.
 * @param promptTokens - aggregate prompt tokens.
 * @returns percentage text, or null when there was no prompt input.
 */
export function formatCacheHitPercent(
	cacheReadTokens: number,
	promptTokens: number,
): string | null {
	if (promptTokens === 0) {
		return null;
	}
	const missedInputTokens = promptTokens - cacheReadTokens;
	if (missedInputTokens === 0) {
		return '100';
	}
	const roundedUnits = roundedPercentUnits(cacheReadTokens, promptTokens);
	if (roundedUnits < 100) {
		return String(roundedUnits);
	}
	let distinguishingPlaces = 1;
	let scaledDoubleGap = missedInputTokens * 200;
	const denominatorTens = Math.floor(promptTokens / 10);
	while (scaledDoubleGap <= denominatorTens) {
		scaledDoubleGap *= 10;
		distinguishingPlaces += 1;
	}
	const denominatorOnes = promptTokens % 10;
	let roundedLoss = 5;
	for (let loss = 1; loss < 5; loss += 1) {
		const factor = loss * 2 + 1;
		const threshold = factor * denominatorTens + Math.floor(factor * denominatorOnes / 10);
		if (scaledDoubleGap <= threshold) {
			roundedLoss = loss;
			break;
		}
	}
	return `99.${'9'.repeat(distinguishingPlaces - 1)}${10 - roundedLoss}`;
}

/**
 * Cache-hit share of the accumulated session usage.
 *
 * @param totals - accumulated session usage.
 * @returns percentage text, or null before any billed input.
 */
export function cacheHitPercent(totals: SessionTokenUsageTotals): string | null {
	return formatCacheHitPercent(totals.cacheReadTokens, billedInputTokens(totals));
}

/**
 * Resolve bounded display occupancy from the pressure projection.
 *
 * @param usage - newest token-usage reading.
 * @returns occupancy, or null until both a sample and a capacity are known.
 */
export function contextOccupancy(usage: SessionTokenUsage): ContextOccupancy | null {
	const usedTokens = usage.projectedTokens ?? usage.pressureTokens;
	if (usedTokens === undefined || usage.contextWindow === undefined) {
		return null;
	}
	return {
		percent: Math.min(100, Math.round(usedTokens / usage.contextWindow * 100)),
		usedTokens,
		contextWindow: usage.contextWindow,
	};
}

/**
 * Compact token count: 517 / 12.2K / 517K / 1.2M.
 *
 * @param value - non-negative token count.
 * @param t - translator for the active interface language.
 * @returns compact display string.
 */
export function formatCompactTokens(value: number, t: Translator): string {
	const scaled = (candidate: number): string => candidate >= 100
		? String(Math.round(candidate))
		: String(Math.round(candidate * 10) / 10);
	if (value < 1_000) {
		return String(value);
	}
	if (value < 1_000_000) {
		return t('tokensThousand', { value: scaled(value / 1_000) });
	}
	return t('tokensMillion', { value: scaled(value / 1_000_000) });
}

/**
 * Exact token count with locale-owned digit grouping.
 *
 * @param value - non-negative token count.
 * @param language - active interface language.
 * @returns an unrounded display string.
 */
export function formatExactTokens(value: number, language: Language): string {
	return new Intl.NumberFormat(intlLocale(language)).format(value);
}

/** @returns whether `value` is one complete session token-usage reading. */
export function isSessionTokenUsage(value: unknown): value is SessionTokenUsage {
	if (!isRecord(value) || !isTokenUsageTotals(value.totals)) {
		return false;
	}
	return isOptionalNonNegative(value.pressureTokens)
		&& isOptionalNonNegative(value.projectedTokens)
		&& (value.contextWindow === undefined || isPositiveInteger(value.contextWindow))
		&& (value.breakdown === undefined || isContextBreakdown(value.breakdown));
}

function isTokenUsageTotals(value: unknown): value is SessionTokenUsageTotals {
	return isRecord(value)
		&& isNonNegativeInteger(value.uncachedInputTokens)
		&& isNonNegativeInteger(value.cacheReadTokens)
		&& isNonNegativeInteger(value.cacheWriteTokens)
		&& isNonNegativeInteger(value.outputTokens);
}

function isContextBreakdown(value: unknown): value is SessionContextBreakdown {
	return isRecord(value)
		&& isNonNegativeInteger(value.systemTokens)
		&& isNonNegativeInteger(value.toolsTokens)
		&& isNonNegativeInteger(value.messageTokens);
}

function isOptionalNonNegative(value: unknown): value is number | undefined {
	return value === undefined || isNonNegativeInteger(value);
}

/** Round a cache-read ratio to whole percentage units, ties rounded up. */
function roundedPercentUnits(cacheReadTokens: number, denominator: number): number {
	const scale = 100;
	const doubledScale = scale * 2;
	const denominatorQuotient = Math.floor(denominator / doubledScale);
	const denominatorRemainder = denominator % doubledScale;
	let lower = 0;
	let upper = scale;
	while (lower < upper) {
		const candidate = Math.floor((lower + upper + 1) / 2);
		const factor = candidate * 2 - 1;
		if (cacheReadTokens >= factor * denominatorQuotient
			+ Math.ceil(factor * denominatorRemainder / doubledScale)) {
			lower = candidate;
		} else {
			upper = candidate - 1;
		}
	}
	return lower;
}
