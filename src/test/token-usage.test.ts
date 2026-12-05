import * as assert from 'node:assert';
import { createTranslator } from '../shared/i18n/index.ts';
import {
	billedInputTokens,
	cacheHitPercent,
	contextOccupancy,
	formatCacheHitPercent,
	formatCompactTokens,
	formatExactTokens,
	isSessionTokenUsage,
	type SessionTokenUsage,
	type SessionTokenUsageTotals,
} from '../shared/token-usage.ts';

const totals: SessionTokenUsageTotals = {
	uncachedInputTokens: 110_041,
	cacheReadTokens: 8_006_272,
	cacheWriteTokens: 0,
	outputTokens: 86_828,
};

const usage: SessionTokenUsage = {
	totals,
	pressureTokens: 189_000,
	projectedTokens: 190_000,
	contextWindow: 1_000_000,
	breakdown: { systemTokens: 2_000, toolsTokens: 7_100, messageTokens: 163_000 },
};

suite('Session token usage', () => {
	test('sums the three disjoint prompt-side billing buckets', () => {
		assert.strictEqual(billedInputTokens(totals), 8_116_313);
		assert.strictEqual(
			billedInputTokens({ ...totals, cacheWriteTokens: 12 }),
			8_116_325,
		);
	});

	test('keeps a partial cache hit below a full 100%', () => {
		assert.strictEqual(formatCacheHitPercent(8_006_272, 8_116_313), '99');
		assert.strictEqual(formatCacheHitPercent(999, 1_000), '99.9');
		assert.strictEqual(formatCacheHitPercent(9_999, 10_000), '99.99');
		assert.strictEqual(formatCacheHitPercent(999_999, 1_000_000), '99.9999');
		assert.strictEqual(formatCacheHitPercent(8_116_313, 8_116_313), '100');
		assert.strictEqual(formatCacheHitPercent(0, 500), '0');
		assert.strictEqual(formatCacheHitPercent(0, 0), null);
	});

	test('reports the cache-hit share of the accumulated usage', () => {
		assert.strictEqual(cacheHitPercent(totals), '99');
		assert.strictEqual(
			cacheHitPercent({ ...totals, cacheReadTokens: 0, outputTokens: 10 }),
			'0',
		);
		assert.strictEqual(
			cacheHitPercent({
				uncachedInputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				outputTokens: 0,
			}),
			null,
		);
	});

	test('prefers the projected pressure and bounds occupancy at 100%', () => {
		assert.deepStrictEqual(contextOccupancy(usage), {
			percent: 19,
			usedTokens: 190_000,
			contextWindow: 1_000_000,
		});
		const sampledOnly = contextOccupancy({ totals, pressureTokens: 45_000, contextWindow: 100_000 });
		assert.deepStrictEqual(sampledOnly, { percent: 45, usedTokens: 45_000, contextWindow: 100_000 });
		assert.deepStrictEqual(
			contextOccupancy({ totals, projectedTokens: 2_000_000, contextWindow: 100_000 }),
			{ percent: 100, usedTokens: 2_000_000, contextWindow: 100_000 },
		);
		assert.strictEqual(contextOccupancy({ totals, projectedTokens: 1_000 }), null);
		assert.strictEqual(contextOccupancy({ totals }), null);
	});

	test('formats compact and exact counts in the interface language', () => {
		const en = createTranslator('en');
		const zh = createTranslator('zh-cn');
		assert.strictEqual(formatCompactTokens(517, en), '517');
		assert.strictEqual(formatCompactTokens(12_200, en), '12.2K');
		assert.strictEqual(formatCompactTokens(517_000, en), '517K');
		assert.strictEqual(formatCompactTokens(8_203_141, en), '8.2M');
		assert.strictEqual(formatCompactTokens(8_203_141, zh), '8.2M');
		assert.strictEqual(formatCompactTokens(1_000_000, en), '1M');
		assert.strictEqual(formatExactTokens(8_203_141, 'en'), '8,203,141');
		assert.strictEqual(formatExactTokens(8_203_141, 'de'), '8.203.141');
	});

	test('accepts only complete, non-negative usage readings', () => {
		assert.ok(isSessionTokenUsage(usage));
		assert.ok(isSessionTokenUsage({ totals }));
		assert.ok(!isSessionTokenUsage(undefined));
		assert.ok(!isSessionTokenUsage({ totals: { ...totals, outputTokens: -1 } }));
		assert.ok(!isSessionTokenUsage({ totals: { uncachedInputTokens: 1, outputTokens: 2 } }));
		assert.ok(!isSessionTokenUsage({ totals, contextWindow: 0 }));
		assert.ok(!isSessionTokenUsage({ totals, projectedTokens: 1.5 }));
		assert.ok(!isSessionTokenUsage({
			totals,
			breakdown: { systemTokens: 1, toolsTokens: 2 },
		}));
	});
});
