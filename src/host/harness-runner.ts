import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { connect } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, win32 } from 'node:path';
import { DeepSeekHarness, RequestTimeoutError } from '@deepseek-ai/dsh-sdk-client';
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import {
	sameModelSelection,
	type ModelSelection,
} from '../shared/model-selection.ts';
import type { PermissionCatalog } from '../shared/rpc.ts';
import { isSessionTokenUsage, type SessionTokenUsage } from '../shared/token-usage.ts';
import { isRecord } from '../shared/value-validation.ts';
import {
	isWorkspaceChangesSummary,
	isWorkspaceFileDiff,
	type WorkspaceChangeSet,
	type WorkspaceChangesSummary,
	type WorkspaceFileDiff,
} from '../shared/workspace-changes.ts';
import {
	HarnessEventTranslator,
	type HarnessActivityEvent,
} from './harness-events.ts';

/** Budget for one `initialize` handshake, measured from runtime spawn. */
const INITIALIZE_TIMEOUT_MS = 30_000;

/**
 * Handshake attempts before the runtime is reported as unreachable. The
 * packaged runtime is a large native executable, so a cold start has to page
 * in its binary while the rest of the editor is still settling. When that
 * startup loses the race the SDK reports a request timeout although the
 * process is healthy; it also reaps the failed runtime and installs a fresh
 * client, so one retry boots a second process with a warm page cache.
 */
const START_ATTEMPTS = 2;

/** Connection attempts for a bridge that publishes its socket during boot. */
const BRIDGE_CONNECT_ATTEMPTS = 3;

/** Pause between those attempts, long enough for `listen()` to complete. */
const BRIDGE_CONNECT_RETRY_MS = 150;

interface HarnessRunnerOptions {
	cwd: string;
	dshHome: string;
	homePath: string;
	patchPath: string;
	/** Generated patch containing enabled MCP client rows. */
	mcpPatchPath: string;
	/** Secret-valued environment entries referenced by the MCP patch. */
	mcpEnv: Readonly<Record<string, string>>;
	systemPromptPath: string;
	runtimeLauncherPath: string;
	runtimePath: string;
	/** Socket the runtime's approval bridge connects to. */
	approvalSocketPath: string;
	/** Socket the runtime's plan-review bridge connects to. */
	planReviewSocketPath: string;
	/** Current composer model route, read whenever a runtime is created. */
	modelSelection: () => ModelSelection;
}

interface AskOptions {
	/** Restore a persisted session before prompting it. */
	resume?: boolean;
}

interface BridgeRequest<T> {
	socketPath: string;
	payload: Record<string, unknown>;
	label: string;
	parse: (value: unknown) => T | undefined;
	invalidResponseMessage: string;
	timeoutMs?: number;
}

export interface AskResult {
	/** Final visible text committed by DSH for this turn. */
	answer: string;
	/** Whether the turn ended because the user stopped it. */
	interrupted: boolean;
}

/** One user-invocable skill reported by the DSH registry. */
export interface RuntimeSkillSummary {
	name: string;
	description: string;
	source: string;
	modelInvocable: boolean;
	path?: string;
}

/** A selected skill with its current instruction file body. */
export interface RuntimeSkillDefinition extends RuntimeSkillSummary {
	content: string;
}

/**
 * Owns one DSH runtime subprocess and runs answer turns on named sessions.
 */
export class HarnessRunner {
	private activeSessionId: string | undefined;
	private activeApiKey: string | undefined;
	private activeModelSelection: ModelSelection | undefined;
	private cancelInFlight: Promise<boolean> | undefined;
	private cancelRequested = false;
	private harness: DeepSeekHarness | undefined;
	private readonly liveSessions = new Set<string>();
	private readonly cancelSocketPath = createRuntimeSocketPath('cancel');
	private readonly permissionSocketPath = createRuntimeSocketPath('permission');
	private readonly skillSocketPath = createRuntimeSocketPath('skill');
	private readonly sessionTitleSocketPath = createRuntimeSocketPath('session-title');
	private readonly planSocketPath = createRuntimeSocketPath('plan');
	private readonly workspaceChangesSocketPath = createRuntimeSocketPath('workspace-changes');
	private readonly tokenUsageSocketPath = createRuntimeSocketPath('token-usage');
	private running = false;

	constructor(private readonly options: HarnessRunnerOptions) { }

	get busy(): boolean {
		return this.running;
	}

	/**
	 * Answer one prompt on a DSH session. Reusing the id resumes its persisted
	 * history inside DSH rather than reconstructing conversation state here.
	 *
	 * @param sessionId - DSH session to create or resume.
	 * @param prompt - User question.
	 * @param apiKey - DeepSeek API key read from VS Code SecretStorage.
	 * @param onEvent - Observer for text, tool, and approval activity.
	 * @param options - Resume behavior for a persisted session.
	 * @returns the final assistant response and whether the user stopped it.
	 */
	async ask(
		sessionId: string,
		prompt: string,
		apiKey: string,
		onEvent: (event: HarnessActivityEvent) => void = () => { },
		options: AskOptions = {},
	): Promise<AskResult> {
		if (this.running) {
			throw new Error('SeekDock is still waiting for the previous answer.');
		}
		this.running = true;
		this.activeSessionId = sessionId;
		this.cancelInFlight = undefined;
		this.cancelRequested = false;
		try {
			const harness = await this.ensureHarness(apiKey);
			await this.makeSessionLive(harness, sessionId, options.resume === true);
			const translator = new HarnessEventTranslator(sessionId);
			let turnError: string | undefined;
			let receivedVisibleContent = false;
			let interrupted = false;
			const result = await harness.run(prompt, {
				sessionId,
				onNotification: (notification) => {
					if (this.cancelRequested && this.cancelInFlight === undefined) {
						this.cancelInFlight = requestCancellation(this.cancelSocketPath, sessionId, 5_000)
							.then((result) => {
								interrupted ||= result.interrupted;
								if (result.interrupted) {
									this.cancelRequested = false;
								}
								return result.interrupted;
							})
							.catch((error) => {
								console.error('SeekDock: pending stop request failed', error);
								return false;
							})
							.finally(() => {
								this.cancelInFlight = undefined;
							});
					}
					for (const event of translator.translate(notification)) {
						if (event.type === 'turnError') {
							turnError = event.message;
						} else {
							if (event.type === 'assistantMessage' && event.interrupted === true) {
								interrupted = true;
							}
							if (event.type === 'assistantStreamDelta') {
								receivedVisibleContent ||= event.delta.text.trim().length > 0;
							} else if (event.type === 'assistantMessage') {
								receivedVisibleContent ||= event.blocks.some(
									block => block.text.trim().length > 0,
								);
							}
							onEvent(event);
						}
					}
				},
			});
			const answer = result.finalResponse.trim();
			if (answer.length === 0 && !receivedVisibleContent && !interrupted) {
				throw new Error(turnError ?? 'DeepSeek returned no text answer.');
			}
			this.liveSessions.add(sessionId);
			return { answer, interrupted };
		} catch (error) {
			try {
				await this.reset();
			} catch (cleanupError) {
				console.error('SeekDock: failed to clean up the DeepSeek Harness runtime', cleanupError);
			}
			throw error;
		} finally {
			this.running = false;
			this.activeSessionId = undefined;
			this.cancelInFlight = undefined;
			this.cancelRequested = false;
		}
	}

	/**
	 * Request that DSH stop the active root-agent turn. The request waits only
	 * for cancellation admission; the existing run settles through DSH's
	 * normal aborted-turn persistence path.
	 *
	 * @returns whether the stop was accepted immediately or queued until the
	 * prompt reaches the live Agent.
	 */
	async cancel(): Promise<boolean> {
		const sessionId = this.activeSessionId;
		const harness = this.harness;
		if (!this.running || sessionId === undefined) {
			return false;
		}
		if (harness === undefined) {
			this.cancelRequested = true;
			return true;
		}
		const result = await requestCancellation(this.cancelSocketPath, sessionId, 5_000);
		if (!result.accepted || !result.interrupted) {
			// The prompt may not have reached the Agent yet. Re-issue the stop on
			// the first notification instead of letting this click become an idle no-op.
			this.cancelRequested = true;
		}
		return true;
	}

	/**
	 * Start the runtime and complete its initialization handshake without
	 * creating a session or sending a model request.
	 *
	 * @param apiKey - DeepSeek API key used by the runtime process.
	 * @returns after the runtime profile and model route are ready.
	 */
	async warmUp(apiKey: string): Promise<void> {
		if (this.running) {
			throw new Error('SeekDock is still waiting for the previous answer.');
		}
		try {
			const harness = await this.ensureHarness(apiKey);
			await startHarness(harness);
		} catch (error) {
			try {
				await this.reset();
			} catch (cleanupError) {
				console.error('SeekDock: failed to clean up the DeepSeek Harness runtime', cleanupError);
			}
			throw error;
		}
	}

	/** Close the current runtime so the next turn uses a changed API key. */
	async invalidate(): Promise<void> {
		if (this.running) {
			throw new Error('The API key cannot be changed while SeekDock is answering.');
		}
		await this.reset();
	}

	/** Reap the runtime subprocess. */
	async dispose(): Promise<void> {
		await this.reset();
	}

	/** @returns whether a runtime process is currently attached. */
	isRuntimeReady(): boolean {
		return this.harness !== undefined;
	}

	/** @returns whether DSH currently holds this session open. */
	isSessionLive(sessionId: string): boolean {
		return this.liveSessions.has(sessionId);
	}

	/**
	 * Make one session live without sending a prompt. Permission presets can
	 * only be read and switched on a live DSH session, so the composer prepares
	 * a session before its first message.
	 *
	 * @param sessionId - session to create or resume.
	 * @param options - whether the id refers to persisted history.
	 */
	async prepareSession(sessionId: string, options: AskOptions = {}): Promise<void> {
		const harness = this.harness;
		if (harness === undefined) {
			throw new Error('DeepSeek Harness runtime is not ready.');
		}
		await this.makeSessionLive(harness, sessionId, options.resume === true);
	}

	/**
	 * Rename one live session through DSH's log-backed title service.
	 *
	 * @param sessionId - live session to rename.
	 * @param title - raw user title; DSH normalizes and persists it.
	 * @returns the accepted title after its durability barrier.
	 */
	async renameSession(sessionId: string, title: string): Promise<string> {
		const response = await this.sessionTitleRequest({ sessionId, title });
		if (!response.ok || response.title === undefined) {
			throw new Error(response.message ?? 'DeepSeek Harness rejected the session rename.');
		}
		return response.title;
	}

	/**
	 * Wait for an automatic title provider request already in flight, then
	 * drain its persistence barrier so the next history projection sees it.
	 *
	 * @param sessionId - live session whose automatic title may still be settling.
	 * @returns the accepted title, or undefined when the session has none.
	 */
	async waitForSessionTitle(sessionId: string): Promise<string | undefined> {
		const response = await this.sessionTitleRequest(
			{ action: 'wait', sessionId },
			70_000,
		);
		if (!response.ok) {
			throw new Error(response.message ?? 'DeepSeek Harness failed to wait for the session title.');
		}
		return response.title;
	}

	/** @returns DSH's process-level permission catalog. */
	async permissionCatalog(): Promise<PermissionCatalog> {
		const response = await this.permissionRequest({ action: 'catalog' });
		if (!response.ok || response.catalog === undefined) {
			throw new Error(response.message ?? 'DeepSeek Harness returned no permission catalog.');
		}
		return response.catalog;
	}

	/**
	 * Read one live session's permission selection.
	 *
	 * @param sessionId - live session to read.
	 * @returns the catalog and the current preset when DSH has the session open.
	 */
	async permissionState(
		sessionId: string,
	): Promise<{ catalog: PermissionCatalog; current?: string }> {
		const response = await this.permissionRequest({ action: 'state', sessionId });
		if (response.catalog === undefined) {
			throw new Error(response.message ?? 'DeepSeek Harness returned no permission catalog.');
		}
		if (!response.ok) {
			// A session that is not live yet still has a usable catalog; the
			// caller shows the configured default until the session exists.
			return { catalog: response.catalog };
		}
		return {
			catalog: response.catalog,
			...(response.current === undefined ? {} : { current: response.current }),
		};
	}

	/**
	 * Switch one live session's permission preset through DSH's service.
	 *
	 * @param sessionId - live session to change.
	 * @param preset - preset value from the catalog.
	 * @returns the confirmed current preset.
	 */
	async setPermission(sessionId: string, preset: string): Promise<string> {
		const response = await this.permissionRequest({ action: 'set', sessionId, preset });
		if (!response.ok || response.current === undefined) {
			throw new Error(response.message ?? 'DeepSeek Harness rejected the permission change.');
		}
		return response.current;
	}

	/**
	 * Read plan mode through DSH's process-local plan service.
	 *
	 * @param sessionId - live session to read.
	 * @returns the logged state and an optional pending selection.
	 */
	async planModeState(
		sessionId: string,
	): Promise<{ active: boolean; pending?: boolean }> {
		const response = await this.planModeRequest({ action: 'state', sessionId });
		if (!response.ok || response.active === undefined) {
			throw new Error(response.message ?? 'DeepSeek Harness returned no plan-mode state.');
		}
		return {
			active: response.active,
			...(response.pending === undefined ? {} : { pending: response.pending }),
		};
	}

	/**
	 * Select plan mode through DSH's plan service.
	 *
	 * @param sessionId - live session to change.
	 * @param active - whether plan mode should be active.
	 * @returns the state confirmed by DSH after the selection.
	 */
	async setPlanMode(
		sessionId: string,
		active: boolean,
	): Promise<{ active: boolean; pending?: boolean }> {
		const response = await this.planModeRequest({ action: 'set', sessionId, active });
		if (!response.ok || response.active === undefined) {
			throw new Error(response.message ?? 'DeepSeek Harness rejected the plan-mode change.');
		}
		return {
			active: response.active,
			...(response.pending === undefined ? {} : { pending: response.pending }),
		};
	}

	/**
	 * Read the live changed-file summary announced by one workspace event.
	 *
	 * @param sessionId - session that appended the event.
	 * @param seq - workspace/changes event sequence.
	 * @returns the validated summary, or undefined once DSH no longer serves it.
	 */
	async workspaceChanges(
		sessionId: string,
		seq: number,
	): Promise<WorkspaceChangeSet | undefined> {
		const response = await this.workspaceChangesRequest({ action: 'summary', sessionId, seq });
		if (!response.ok || response.summary === undefined) {
			return undefined;
		}
		return {
			sessionId,
			seq,
			...response.summary,
		};
	}

	/**
	 * Read one session's token-meter projections.
	 *
	 * A live session is folded by DSH's projection registry; a stored one is
	 * served from DSH's persisted checkpoint, which may trail the log but never
	 * disagrees with it.
	 *
	 * @param sessionId - session whose usage is displayed.
	 * @returns the reading, or undefined before any provider usage exists.
	 */
	async tokenUsage(sessionId: string): Promise<SessionTokenUsage | undefined> {
		// The runtime publishes its plugin sockets while the profile loads, so
		// the handshake can resolve before this one is listening. One short
		// retry covers the case where the host reads usage right after `ready`.
		for (let attempt = 1; ; attempt += 1) {
			try {
				const response = await this.tokenUsageRequest({ sessionId });
				return response.ok ? response.usage : undefined;
			} catch (error) {
				if (attempt >= BRIDGE_CONNECT_ATTEMPTS || !isBridgeUnavailable(error)) {
					throw error;
				}
				await delay(BRIDGE_CONNECT_RETRY_MS);
			}
		}
	}

	/**
	 * Read one changed file's live turn-start/turn-end comparison.
	 *
	 * @param sessionId - session that appended the event.
	 * @param seq - workspace/changes event sequence.
	 * @param index - file index in the announced summary.
	 * @returns the comparison, or undefined once DSH no longer serves it.
	 */
	async workspaceFileDiff(
		sessionId: string,
		seq: number,
		index: number,
	): Promise<WorkspaceFileDiff | undefined> {
		const response = await this.workspaceChangesRequest({
			action: 'diff',
			sessionId,
			seq,
			index,
		});
		return response.ok ? response.diff : undefined;
	}

	/**
	 * Read the user-invocable skill catalog from DSH's registry.
	 *
	 * @returns skill metadata without loading instruction bodies.
	 */
	async skillCatalog(): Promise<RuntimeSkillSummary[]> {
		const response = await this.skillRequest({ action: 'list', cwd: this.options.cwd });
		if (!response.ok || response.skills === undefined) {
			throw new Error(response.message ?? 'DeepSeek Harness returned no skill catalog.');
		}
		return response.skills;
	}

	/**
	 * Resolve one skill to its current instruction file and content.
	 *
	 * @param name - exact DSH skill name.
	 * @returns the selected skill definition.
	 */
	async skillDefinition(name: string): Promise<RuntimeSkillDefinition> {
		const response = await this.skillRequest({ action: 'get', name, cwd: this.options.cwd });
		if (!response.ok || response.skill === undefined) {
			throw new Error(response.message ?? `Skill not found: ${name}`);
		}
		return response.skill;
	}

	private async permissionRequest(
		payload: Record<string, unknown>,
	): Promise<PermissionBridgeResponse> {
		return this.requestBridge({
			socketPath: this.permissionSocketPath,
			payload,
			label: 'permission',
			parse: parsePermissionResponse,
			invalidResponseMessage: 'DeepSeek Harness returned an invalid permission response.',
		});
	}

	private async planModeRequest(
		payload: Record<string, unknown>,
	): Promise<PlanModeBridgeResponse> {
		return this.requestBridge({
			socketPath: this.planSocketPath,
			payload,
			label: 'plan-mode',
			parse: parsePlanModeResponse,
			invalidResponseMessage: 'DeepSeek Harness returned an invalid plan-mode response.',
		});
	}

	private async skillRequest(
		payload: Record<string, unknown>,
	): Promise<SkillBridgeResponse> {
		return this.requestBridge({
			socketPath: this.skillSocketPath,
			payload,
			label: 'skill',
			parse: parseSkillResponse,
			invalidResponseMessage: 'DeepSeek Harness returned an invalid skill response.',
		});
	}

	private async sessionTitleRequest(
		payload: Record<string, unknown>,
		timeoutMs?: number,
	): Promise<SessionTitleBridgeResponse> {
		return this.requestBridge({
			socketPath: this.sessionTitleSocketPath,
			payload,
			label: 'session-title',
			parse: parseSessionTitleResponse,
			invalidResponseMessage: 'DeepSeek Harness returned an invalid session-title response.',
			timeoutMs,
		});
	}

	private async workspaceChangesRequest(
		payload: Record<string, unknown>,
	): Promise<WorkspaceChangesBridgeResponse> {
		return this.requestBridge({
			socketPath: this.workspaceChangesSocketPath,
			payload,
			label: 'workspace-changes',
			parse: parseWorkspaceChangesResponse,
			invalidResponseMessage: 'DeepSeek Harness returned an invalid workspace-changes response.',
			timeoutMs: 15_000,
		});
	}

	private async tokenUsageRequest(
		payload: Record<string, unknown>,
	): Promise<TokenUsageBridgeResponse> {
		return this.requestBridge({
			socketPath: this.tokenUsageSocketPath,
			payload,
			label: 'token-usage',
			parse: parseTokenUsageResponse,
			invalidResponseMessage: 'DeepSeek Harness returned an invalid token-usage response.',
		});
	}

	private async requestBridge<T>(request: BridgeRequest<T>): Promise<T> {
		// A bridge response is untrusted at this boundary. Parse it before any
		// caller reads fields that TypeScript cannot verify at runtime.
		const response = await requestControl(
			request.socketPath,
			request.payload,
			request.timeoutMs ?? 5_000,
			request.label,
		);
		const parsed = request.parse(response);
		if (parsed === undefined) {
			throw new Error(request.invalidResponseMessage);
		}
		return parsed;
	}

	private async ensureHarness(apiKey: string): Promise<DeepSeekHarness> {
		const selection = this.options.modelSelection();
		if (this.harness !== undefined
			&& this.activeApiKey === apiKey
			&& this.activeModelSelection !== undefined
			&& sameModelSelection(this.activeModelSelection, selection)) {
			return this.harness;
		}
		await this.reset();
		await mkdir(this.options.dshHome, { recursive: true });
		await mkdir(this.options.homePath, { recursive: true });
		const agentsHome = join(homedir(), '.agents');
		this.harness = new DeepSeekHarness({
			cwd: this.options.cwd,
			// pkg mounts /snapshot on the process cwd drive and only extracts
			// native addons from C:/V: snapshots. VS Code's Uri.fsPath lowercases
			// the drive letter, so normalize it here.
			processCwd: runtimeProcessCwd(this.options.homePath),
			dshBin: this.options.runtimeLauncherPath,
			dshHome: this.options.dshHome,
			env: {
				...process.env,
				DEEPSEEK_API_KEY: apiKey,
				DSH_AGENTS_HOME: agentsHome,
				HOME: this.options.homePath,
				SEEKDOCK_CANCEL_SOCKET: this.cancelSocketPath,
				SEEKDOCK_APPROVAL_SOCKET: this.options.approvalSocketPath,
				SEEKDOCK_PLAN_REVIEW_SOCKET: this.options.planReviewSocketPath,
				SEEKDOCK_DSH_RUNTIME: this.options.runtimePath,
				SEEKDOCK_PERMISSION_SOCKET: this.permissionSocketPath,
				SEEKDOCK_PLAN_SOCKET: this.planSocketPath,
				SEEKDOCK_SKILL_SOCKET: this.skillSocketPath,
				SEEKDOCK_SESSION_TITLE_SOCKET: this.sessionTitleSocketPath,
				SEEKDOCK_TOKEN_USAGE_SOCKET: this.tokenUsageSocketPath,
				SEEKDOCK_WORKSPACE_CHANGES_SOCKET: this.workspaceChangesSocketPath,
				SEEKDOCK_SYSTEM_PROMPT_PATH: this.options.systemPromptPath,
				SEEKDOCK_USER_SKILL_DIR: join(agentsHome, 'skills'),
				SEEKDOCK_WORKSPACE_SKILL_DIR: join(resolve(this.options.cwd), '.agents', 'skills'),
				...this.options.mcpEnv,
				USERPROFILE: this.options.homePath,
			},
			initializeTimeoutMs: INITIALIZE_TIMEOUT_MS,
			patches: [this.options.patchPath, this.options.mcpPatchPath],
			profile: 'sdk',
			provider: 'deepseek-official',
			model: selection.model,
			reasoningEffort: ReasoningEffortId(selection.reasoningEffort),
			shutdownTimeoutMs: 3_000,
		});
		this.activeApiKey = apiKey;
		this.activeModelSelection = selection;
		return this.harness;
	}

	private async makeSessionLive(
		harness: DeepSeekHarness,
		sessionId: string,
		resume: boolean,
	): Promise<void> {
		if (this.liveSessions.has(sessionId)) {
			return;
		}
		await startHarness(harness);
		if (!resume) {
			// Working-directory access creates an unknown session without
			// starting a model turn, which lets the picker switch its preset
			// before the first prompt.
			await harness.session(sessionId).getWorkingDirectory();
		} else {
			try {
				await harness.resumeSession(sessionId);
			} catch (error) {
				if (isMissingSessionError(error)) {
					await harness.session(sessionId).getWorkingDirectory();
				} else if (!isAlreadyOpenError(error)) {
					throw error;
				}
			}
		}
		this.liveSessions.add(sessionId);
	}

	private async reset(): Promise<void> {
		const harness = this.harness;
		this.harness = undefined;
		this.activeApiKey = undefined;
		this.activeModelSelection = undefined;
		this.liveSessions.clear();
		if (harness !== undefined) {
			await harness.close();
		}
	}
}

/** Create the id used for a new SeekDock conversation. */
export function createSessionId(): string {
	return `seekdock-${randomUUID()}`;
}

/** The subset of the SDK harness whose runtime lifecycle SeekDock drives. */
interface HarnessStarter {
	start(): Promise<void>;
}

/**
 * Initialize the runtime, retrying once when the handshake times out.
 *
 * Only a timeout is retried: it is the one failure a healthy runtime reports
 * when the process was merely slower to boot than the handshake budget. A
 * crashed or unlaunchable runtime rejects differently and would only repeat.
 *
 * @param harness - harness whose runtime should complete its handshake.
 * @returns after the runtime profile and model route are ready.
 */
export async function startHarness(harness: HarnessStarter): Promise<void> {
	for (let attempt = 1; ; attempt += 1) {
		try {
			await harness.start();
			return;
		} catch (error) {
			if (attempt >= START_ATTEMPTS || !(error instanceof RequestTimeoutError)) {
				throw error;
			}
			console.warn(
				`SeekDock: DeepSeek Harness did not finish initializing in `
				+ `${INITIALIZE_TIMEOUT_MS}ms; retrying with a fresh runtime `
				+ `(attempt ${attempt + 1} of ${START_ATTEMPTS})`,
			);
		}
	}
}

/**
 * Choose the runtime process cwd pkg's Windows snapshot loader can handle.
 *
 * pkg mounts `/snapshot` on the process cwd drive but extracts native addons
 * only from `C:\snapshot`/`V:\snapshot`, comparing prefixes case-sensitively.
 * VS Code's `Uri.fsPath` lowercases the drive letter, so passing the runtime
 * home through unchanged made `koffi.node` load from `\?\c:\snapshot\...`.
 *
 * @param preferred - SeekDock runtime home, normally under the data root.
 * @param platform - Node platform, injectable for tests.
 * @returns the preferred path with an uppercase C: drive, or `C:\` elsewhere.
 */
export function runtimeProcessCwd(
	preferred: string,
	platform: NodeJS.Platform = process.platform,
): string {
	if (platform !== 'win32') {
		return preferred;
	}
	const absolute = win32.resolve(preferred);
	if (absolute.slice(0, 2).toUpperCase() === 'C:') {
		return `C:${absolute.slice(2)}`;
	}
	// pkg never mounts the snapshot on another drive; keeping the runtime home
	// there would leave koffi inside the virtual snapshot.
	return 'C:\\';
}

function isAlreadyOpenError(error: unknown): boolean {
	return readErrorMessage(error).includes('already open');
}

function isMissingSessionError(error: unknown): boolean {
	return readErrorMessage(error).includes('not found');
}

/** @returns whether a bridge socket is not accepting connections yet. */
function isBridgeUnavailable(error: unknown): boolean {
	const code = (error as { code?: unknown } | undefined)?.code;
	return code === 'ENOENT' || code === 'ECONNREFUSED';
}

function delay(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

function readErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

interface PermissionBridgeResponse {
	ok: boolean;
	catalog?: PermissionCatalog;
	current?: string;
	code?: string;
	message?: string;
}

interface PlanModeBridgeResponse {
	ok: boolean;
	active?: boolean;
	pending?: boolean;
	code?: string;
	message?: string;
}

interface SkillBridgeResponse {
	ok: boolean;
	skills?: RuntimeSkillSummary[];
	skill?: RuntimeSkillDefinition;
	code?: string;
	message?: string;
}

interface SessionTitleBridgeResponse {
	ok: boolean;
	title?: string;
	code?: string;
	message?: string;
}

interface WorkspaceChangesBridgeResponse {
	ok: boolean;
	summary?: WorkspaceChangesSummary;
	diff?: WorkspaceFileDiff;
	code?: string;
	message?: string;
}

interface TokenUsageBridgeResponse {
	ok: boolean;
	usage?: SessionTokenUsage;
	code?: string;
	message?: string;
}

function parsePermissionResponse(value: unknown): PermissionBridgeResponse | undefined {
	if (!isRecord(value) || typeof value.ok !== 'boolean') {
		return undefined;
	}
	const catalog = value.catalog;
	if (catalog !== undefined && !isPermissionCatalog(catalog)) {
		return undefined;
	}
	return {
		ok: value.ok,
		...(catalog === undefined ? {} : { catalog }),
		...(typeof value.current === 'string' ? { current: value.current } : {}),
		...(typeof value.code === 'string' ? { code: value.code } : {}),
		...(typeof value.message === 'string' ? { message: value.message } : {}),
	};
}

function parsePlanModeResponse(value: unknown): PlanModeBridgeResponse | undefined {
	if (!isRecord(value) || typeof value.ok !== 'boolean') {
		return undefined;
	}
	if (value.active !== undefined && typeof value.active !== 'boolean') {
		return undefined;
	}
	if (value.pending !== undefined && typeof value.pending !== 'boolean') {
		return undefined;
	}
	return {
		ok: value.ok,
		...(typeof value.active === 'boolean' ? { active: value.active } : {}),
		...(typeof value.pending === 'boolean' ? { pending: value.pending } : {}),
		...(typeof value.code === 'string' ? { code: value.code } : {}),
		...(typeof value.message === 'string' ? { message: value.message } : {}),
	};
}

function parseSkillResponse(value: unknown): SkillBridgeResponse | undefined {
	if (!isRecord(value) || typeof value.ok !== 'boolean') {
		return undefined;
	}
	if (value.skills !== undefined) {
		if (!Array.isArray(value.skills) || !value.skills.every(isRuntimeSkillSummary)) {
			return undefined;
		}
		return {
			ok: value.ok,
			skills: value.skills,
			...(typeof value.code === 'string' ? { code: value.code } : {}),
			...(typeof value.message === 'string' ? { message: value.message } : {}),
		};
	}
	if (value.skill !== undefined) {
		if (!isRuntimeSkillDefinition(value.skill)) {
			return undefined;
		}
		return {
			ok: value.ok,
			skill: value.skill,
			...(typeof value.code === 'string' ? { code: value.code } : {}),
			...(typeof value.message === 'string' ? { message: value.message } : {}),
		};
	}
	return {
		ok: value.ok,
		...(typeof value.code === 'string' ? { code: value.code } : {}),
		...(typeof value.message === 'string' ? { message: value.message } : {}),
	};
}

function parseSessionTitleResponse(value: unknown): SessionTitleBridgeResponse | undefined {
	if (!isRecord(value) || typeof value.ok !== 'boolean') {
		return undefined;
	}
	if (value.title !== undefined && (typeof value.title !== 'string' || value.title.length === 0)) {
		return undefined;
	}
	return {
		ok: value.ok,
		...(typeof value.title === 'string' ? { title: value.title } : {}),
		...(typeof value.code === 'string' ? { code: value.code } : {}),
		...(typeof value.message === 'string' ? { message: value.message } : {}),
	};
}

function parseWorkspaceChangesResponse(
	value: unknown,
): WorkspaceChangesBridgeResponse | undefined {
	if (!isRecord(value) || typeof value.ok !== 'boolean') {
		return undefined;
	}
	if (value.summary !== undefined && !isWorkspaceChangesSummary(value.summary)) {
		return undefined;
	}
	if (value.diff !== undefined && !isWorkspaceFileDiff(value.diff)) {
		return undefined;
	}
	return {
		ok: value.ok,
		...(value.summary === undefined ? {} : { summary: value.summary }),
		...(value.diff === undefined ? {} : { diff: value.diff }),
		...(typeof value.code === 'string' ? { code: value.code } : {}),
		...(typeof value.message === 'string' ? { message: value.message } : {}),
	};
}

function parseTokenUsageResponse(value: unknown): TokenUsageBridgeResponse | undefined {
	if (!isRecord(value) || typeof value.ok !== 'boolean') {
		return undefined;
	}
	if (value.ok) {
		// The bridge flattens the projection values; rebuilding the reading here
		// keeps one validated shape for both the live and the cached source.
		const usage: unknown = {
			totals: value.totals,
			...(value.pressureTokens === undefined ? {} : { pressureTokens: value.pressureTokens }),
			...(value.projectedTokens === undefined ? {} : { projectedTokens: value.projectedTokens }),
			...(value.contextWindow === undefined ? {} : { contextWindow: value.contextWindow }),
			...(value.breakdown === undefined ? {} : { breakdown: value.breakdown }),
		};
		if (!isSessionTokenUsage(usage)) {
			return undefined;
		}
		return { ok: true, usage };
	}
	return {
		ok: false,
		...(typeof value.code === 'string' ? { code: value.code } : {}),
		...(typeof value.message === 'string' ? { message: value.message } : {}),
	};
}

function isRuntimeSkillSummary(value: unknown): value is RuntimeSkillSummary {
	return isRecord(value)
		&& typeof value.name === 'string'
		&& value.name.length > 0
		&& typeof value.description === 'string'
		&& typeof value.source === 'string'
		&& typeof value.modelInvocable === 'boolean'
		&& (value.path === undefined || typeof value.path === 'string');
}

function isRuntimeSkillDefinition(value: unknown): value is RuntimeSkillDefinition {
	return isRecord(value)
		&& typeof value.content === 'string'
		&& isRuntimeSkillSummary(value);
}

function isPermissionCatalog(value: unknown): value is PermissionCatalog {
	if (!isRecord(value)
		|| !Array.isArray(value.options)
		|| !Array.isArray(value.defaultOptions)
		|| typeof value.defaultPreset !== 'string') {
		return false;
	}
	const isOption = (option: unknown): boolean => isRecord(option)
		&& typeof option.value === 'string'
		&& option.value.length > 0
		&& typeof option.name === 'string'
		&& (option.description === undefined || typeof option.description === 'string');
	return value.options.every(isOption)
		&& value.defaultOptions.every(isOption)
		&& value.defaultPreset.length > 0;
}

/** Send one JSON line to a private runtime socket and read one JSON line back. */
function requestControl(
	socketPath: string,
	payload: Record<string, unknown>,
	timeoutMs: number,
	label: string,
): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const socket = connect(socketPath);
		let response = '';
		let settled = false;
		const finish = (error?: Error): void => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			if (error !== undefined) {
				reject(error);
				return;
			}
			try {
				resolve(JSON.parse(response));
			} catch (parseError) {
				reject(new Error(`DeepSeek Harness returned an invalid ${label} response.`, {
					cause: parseError,
				}));
			}
		};
		const timer = setTimeout(() => {
			finish(new Error(`DeepSeek Harness did not answer the ${label} request in time.`));
		}, timeoutMs);
		socket.setEncoding('utf8');
		socket.once('connect', () => {
			// Do not half-close: on Windows named pipes a FIN can close the
			// writable side before the bridge sends its response.
			socket.write(`${JSON.stringify(payload)}\n`);
		});
		socket.on('data', chunk => {
			response += chunk;
		});
		socket.once('error', error => finish(error));
		socket.once('end', () => finish());
	});
}

function requestCancellation(
	socketPath: string,
	sessionId: string,
	timeoutMs: number,
): Promise<{ accepted: boolean; interrupted: boolean }> {
	return new Promise((resolve, reject) => {
		const socket = connect(socketPath);
		let response = '';
		let settled = false;
		const finish = (error?: Error): void => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			if (error !== undefined) {
				reject(error);
				return;
			}
			try {
				const result: unknown = JSON.parse(response);
				if (!isRecord(result) || typeof result.accepted !== 'boolean') {
					reject(new Error('DeepSeek Harness returned an invalid stop response.'));
					return;
				}
				resolve({
					accepted: result.accepted,
					interrupted: result.interrupted === true,
				});
			} catch (parseError) {
				reject(new Error('DeepSeek Harness returned an invalid stop response.', {
					cause: parseError,
				}));
			}
		};
		const timer = setTimeout(() => {
			finish(new Error('DeepSeek Harness did not answer the stop request in time.'));
		}, timeoutMs);
		socket.setEncoding('utf8');
		socket.once('connect', () => {
			socket.write(`${JSON.stringify({ sessionId })}\n`);
		});
		socket.on('data', chunk => {
			response += chunk;
		});
		socket.once('error', error => finish(error));
		socket.once('end', () => finish());
	});
}

/** Create one private control socket per runtime capability. */
function createRuntimeSocketPath(name: string): string {
	const unique = randomUUID();
	return process.platform === 'win32'
		? `\\\\.\\pipe\\seekdock-${name}-${process.pid}-${unique}`
		: join(tmpdir(), `seekdock-${name}-${process.pid}-${unique.slice(0, 12)}.sock`);
}
