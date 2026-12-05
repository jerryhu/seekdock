/**
 * Serve DSH's token-meter projections to the SeekDock extension host.
 *
 * The SDK wire carries durable session events only, so the aggregates DSH
 * already derives from that log — whole-session provider usage, context
 * pressure, and the heuristic context composition — are read through DSH's
 * own `sessionProjections` registry over a short private socket instead of
 * being re-implemented in the extension. A session that is not live is served
 * from DSH's persisted projection cache, which is never wrong but may lag the
 * log, so the host can show the last known usage of a reopened conversation.
 */

import { rm } from 'node:fs/promises';
import { createServer } from 'node:net';

export const name = 'seekdock-token-usage';
export const inject = ['sessions', 'sessionProjections', 'sessionPersistence', 'sessionProjectionCache'];

const PROJECTION_KEYS = ['tokenUsage', 'contextPressure', 'contextBreakdown'];

export function apply(ctx) {
	const socketPath = process.env.SEEKDOCK_TOKEN_USAGE_SOCKET;
	if (socketPath === undefined || socketPath.length === 0) {
		throw new Error('SeekDock: SEEKDOCK_TOKEN_USAGE_SOCKET is not set.');
	}

	const server = createServer({ allowHalfOpen: true }, (socket) => {
		let input = '';
		let answered = false;
		socket.setEncoding('utf8');
		socket.on('error', (error) => {
			ctx.logger.warn(`SeekDock token-usage socket error: ${String(error)}`);
		});

		const answer = () => {
			if (answered) {
				return;
			}
			const boundary = input.indexOf('\n');
			if (boundary < 0 && !socket.readableEnded) {
				return;
			}
			answered = true;
			const text = boundary < 0 ? input : input.slice(0, boundary);
			void handle(ctx, text).then((response) => {
				if (!socket.destroyed) {
					socket.end(`${JSON.stringify(response)}\n`);
				}
			});
		};

		socket.on('data', (chunk) => {
			input += chunk;
			answer();
		});
		socket.on('end', answer);
	});

	ctx.effect(() => (async () => {
		if (process.platform !== 'win32') {
			await rm(socketPath, { force: true });
		}
		await new Promise((resolve, reject) => {
			server.once('error', reject);
			server.listen(socketPath, () => {
				server.off('error', reject);
				resolve();
			});
		});
		return () => new Promise((resolve) => {
			server.close(() => {
				if (process.platform === 'win32') {
					resolve();
				} else {
					void rm(socketPath, { force: true }).finally(resolve);
				}
			});
		});
	})(), 'seekdock.token-usage.listen');
}

async function handle(ctx, text) {
	let request;
	try {
		request = JSON.parse(text);
	} catch {
		return { ok: false, message: 'Invalid token-usage request.' };
	}
	if (typeof request?.sessionId !== 'string' || request.sessionId.length === 0) {
		return { ok: false, message: 'A session id is required.' };
	}

	try {
		const snapshot = await readSnapshot(ctx, request.sessionId);
		if (snapshot === undefined) {
			return {
				ok: false,
				code: 'missing',
				message: `No token accounting is available for ${request.sessionId}.`,
			};
		}
		const totals = snapshot.values?.tokenUsage;
		if (totals === undefined) {
			return {
				ok: false,
				code: 'missing',
				message: 'The session has no reported token usage yet.',
			};
		}
		const pressure = snapshot.values?.contextPressure;
		const breakdown = snapshot.values?.contextBreakdown;
		return {
			ok: true,
			totals: {
				uncachedInputTokens: totals.uncachedInputTokens,
				cacheReadTokens: totals.cacheReadTokens,
				cacheWriteTokens: totals.cacheWriteTokens,
				outputTokens: totals.outputTokens,
			},
			...(typeof pressure?.pressureTokens === 'number'
				? { pressureTokens: pressure.pressureTokens }
				: {}),
			...(typeof pressure?.projectedTokens === 'number'
				? { projectedTokens: pressure.projectedTokens }
				: {}),
			...(typeof pressure?.contextWindow === 'number'
				? { contextWindow: pressure.contextWindow }
				: {}),
			...(breakdown === undefined
				? {}
				: {
					breakdown: {
						systemTokens: breakdown.systemTokens,
						toolsTokens: breakdown.toolsTokens,
						messageTokens: breakdown.messageTokens,
					},
				}),
		};
	} catch (error) {
		return {
			ok: false,
			message: error instanceof Error ? error.message : String(error),
		};
	}
}

/**
 * Read one session's projection cut, live when DSH holds the session and from
 * the persisted checkpoint otherwise.
 *
 * @param ctx - runtime context owning the projection services.
 * @param sessionId - session to read.
 * @returns the snapshot cut, or undefined when neither source can serve it.
 */
async function readSnapshot(ctx, sessionId) {
	const session = ctx.sessions.get(sessionId);
	if (session !== undefined) {
		return ctx.sessionProjections.snapshot(session, PROJECTION_KEYS);
	}
	const stored = await ctx.sessionPersistence.stat(sessionId);
	if (stored === undefined) {
		return undefined;
	}
	return ctx.sessionProjectionCache.cachedSnapshot(stored.header, PROJECTION_KEYS);
}
