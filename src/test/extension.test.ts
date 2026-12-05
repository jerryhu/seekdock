import * as assert from 'node:assert';
import { homedir, tmpdir } from 'node:os';

// You can import and use all API from the 'vscode' module
// as well as import your extension to test it
import * as vscode from 'vscode';
import { resolveDshRuntime } from '../host/dsh-runtime.ts';
import { TodoCodeLensProvider, TODO_COMMAND_ID } from '../host/todo-code-lens.ts';
import { sameWorkspacePath } from '../host/workspace-selection.ts';
import type { WorkspaceOption } from '../shared/workspaces.ts';

const VIEW_ID = 'seekdock.chatView';
const CONTAINER_COMMAND_ID = 'workbench.view.extension.seekdockChat';

/** Polls until the predicate holds, waiting at most timeoutMs. */
async function waitFor(
	predicate: () => Promise<boolean>,
	timeoutMs = 10000,
	intervalMs = 200
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) {
			return true;
		}
		await new Promise(resolve => setTimeout(resolve, intervalMs));
	}
	return false;
}

interface Diagnostics {
	chatViewResolved?: boolean;
	settingsPanelResolved?: boolean;
	openPath?: 'none' | 'focusView' | 'containerFallback';
	dataRoot?: string;
	workspaceCwd?: string;
	workspaceCurrentId?: string;
	workspaceOptions?: readonly WorkspaceOption[];
	migratedFrom?: string;
}

/** Reads the state of the running extension instance (the module imported here is not the instance loaded by the host). */
async function readDiagnostics(): Promise<Diagnostics> {
	try {
		const result = await vscode.commands.executeCommand<Diagnostics>('seekdock._diagnostics');
		return result ?? {};
	} catch {
		return {};
	}
}

suite('Extension Test Suite', () => {
	vscode.window.showInformationMessage('Start all tests.');

	test('Sample test', () => {
		assert.strictEqual(-1, [1, 2, 3].indexOf(5));
		assert.strictEqual(-1, [1, 2, 3].indexOf(0));
	});

	test('extension can be activated', async () => {
		// package.json declares no publisher, so look the extension up by package name instead of hardcoding an ID.
		const extension = vscode.extensions.all.find(
			item => item.packageJSON?.name === 'seekdock'
		);
		assert.ok(extension, 'seekdock extension not found; make sure it is loaded as a development extension');
		await extension.activate();
		assert.ok(extension.isActive, 'extension failed to activate');
	});

	test('keeps durable data outside the extension storage directory', async () => {
		const expected = process.env.SEEKDOCK_DATA_HOME;
		assert.ok(expected, 'the test host does not set SEEKDOCK_DATA_HOME; check .vscode-test.mjs');

		const diagnostics = await readDiagnostics();
		assert.strictEqual(
			diagnostics.dataRoot,
			expected,
			'the extension did not use the configured data root',
		);
		assert.ok(
			!diagnostics.dataRoot?.includes('globalStorage'),
			'durable data is still stored inside the extension storage, which VS Code deletes on uninstall',
		);
	});

	test('compares working-directory paths canonically', () => {
		assert.ok(sameWorkspacePath('/repo/one/', '/repo/./one'));
		assert.ok(!sameWorkspacePath('/repo/one', '/repo/two'));
	});

	test('reports one working directory that matches the picker options', async () => {
		const diagnostics = await readDiagnostics();
		assert.ok(diagnostics.workspaceCwd, 'no working directory in the diagnostics');
		assert.ok(
			diagnostics.workspaceOptions !== undefined
				&& diagnostics.workspaceOptions.length > 0,
			'the picker has no working-directory options',
		);

		const current = diagnostics.workspaceOptions?.find(
			option => option.id === diagnostics.workspaceCurrentId,
		);
		assert.ok(current, 'the current option is missing from the picker');
		assert.strictEqual(current.path, diagnostics.workspaceCwd);

		const folders = vscode.workspace.workspaceFolders ?? [];
		if (folders.length === 0) {
			assert.strictEqual(
				diagnostics.workspaceCwd,
				homedir(),
				'without a workspace folder the fallback must be the user home',
			);
		}
	});

	test('sidebar view and container command are registered', async () => {
		const commands = await vscode.commands.getCommands(true);

		// The view ID itself is not a command, but VS Code generates `<viewId>.focus` for every view.
		assert.ok(
			commands.includes(`${VIEW_ID}.focus`),
			`view focus command ${VIEW_ID}.focus was not generated; check that contributes.views declares this view`
		);
		assert.ok(
			commands.includes(CONTAINER_COMMAND_ID),
			`container open command ${CONTAINER_COMMAND_ID} is not registered; check contributes.viewsContainers`
		);
		assert.ok(
			commands.includes('seekdock.openSidebar'),
			'open-sidebar command is not registered'
		);
		assert.ok(
			commands.includes('seekdock.newChat'),
			'new-chat command is not registered'
		);
		assert.ok(
			commands.includes('seekdock.openSettings'),
			'open-settings command is not registered'
		);
		assert.ok(
			commands.includes(TODO_COMMAND_ID),
			'the TODO CodeLens command is not registered'
		);
	});

	test('offers the TODO action above leading // TODO comments only', async () => {
		const extension = vscode.extensions.all.find(
			item => item.packageJSON?.name === 'seekdock'
		);
		await extension?.activate();

		const file = vscode.Uri.joinPath(
			vscode.Uri.file(tmpdir()),
			`seekdock-todo-codelens-${Date.now()}.ts`,
		);
		await vscode.workspace.fs.writeFile(file, Buffer.from([
			'// TODO: implement user authentication',
			'export function login(): void {',
			'\t// todo add logging',
			'}',
			'// TODOLIST is not a marker',
			'const value = 1; // TODO: trailing comments are not matched',
		].join('\n'), 'utf8'));
		try {
			const document = await vscode.workspace.openTextDocument(file);
			const provider = new TodoCodeLensProvider();
			const lenses = provider.provideCodeLenses(document);
			assert.strictEqual(lenses.length, 2, 'expected one action per leading TODO');
			const titles = lenses.map(lens => lens.command?.command);
			assert.deepStrictEqual(titles, [TODO_COMMAND_ID, TODO_COMMAND_ID]);
			assert.strictEqual(
				lenses[0].command?.title,
				'Implement with DeepSeek via SeekDock',
				'the action does not use the documented title',
			);
			assert.deepStrictEqual(
				lenses.map(lens => lens.range.start.line),
				[0, 2],
				'the actions are not anchored to their own lines',
			);
			const target = lenses[0].command?.arguments?.[0];
			assert.ok(target instanceof vscode.Uri, 'the action does not carry its document');
			assert.strictEqual(target.fsPath, file.fsPath);
			assert.strictEqual(
				lenses[1].command?.arguments?.[1],
				2,
				'the action does not carry the 0-based editor row',
			);

			const disabled = new TodoCodeLensProvider(() => false);
			assert.deepStrictEqual(
				disabled.provideCodeLenses(document),
				[],
				'seekdock.todo.enabled=false must hide the actions',
			);
			disabled.dispose();
			provider.dispose();
		} finally {
			await vscode.workspace.fs.delete(file);
		}
	});

	test('extension icon and editor title bar icon resources are complete', async () => {
		const extension = vscode.extensions.all.find(
			item => item.packageJSON?.name === 'seekdock'
		);
		assert.ok(extension, 'seekdock extension not found');

		const extensionIcon = extension.packageJSON?.icon;
		assert.strictEqual(
			extensionIcon,
			'resources/seekdock-icon.png',
			'extension icon does not point to resources/seekdock-icon.png',
		);

		type MenuEntry = { command?: string };
		const menus = (extension.packageJSON?.contributes?.menus ?? {}) as Record<string, MenuEntry[]>;
		const titleEntries = menus['editor/title'] ?? [];
		const viewTitleEntries = menus['view/title'] ?? [];
		assert.ok(
			titleEntries.some(entry => entry.command === 'seekdock.openSidebar'),
			'contributes.menus["editor/title"] does not declare seekdock.openSidebar, so no entry icon appears in the tab bar'
		);
		assert.ok(
			!viewTitleEntries.some(entry => entry.command === 'seekdock.openSettings'),
			'the extension-level view title bar still declares a settings entry; settings should only be opened from the Webview header icon'
		);
		const commands = (extension.packageJSON?.contributes?.commands ?? []) as Array<{
			command?: string;
			icon?: string;
		}>;
		assert.deepStrictEqual(
			commands.find(entry => entry.command === 'seekdock.openSettings')?.icon,
			'$(settings-gear)',
			'settings entry does not use the settings-gear icon',
		);

		const iconPaths = [
			extensionIcon,
			'resources/seekdock.svg',
			'resources/seekdock-light.svg',
			'resources/seekdock-dark.svg',
		];
		for (const iconPath of iconPaths) {
			const stat = await vscode.workspace.fs.stat(
				vscode.Uri.joinPath(extension.extensionUri, iconPath)
			);
			assert.ok(stat.size > 0, `${iconPath} is missing or empty`);
		}
	});

	test('running the open command actually creates the sidebar view', async () => {
		// The view may not be instantiated before it is opened.
		await vscode.commands.executeCommand('seekdock.openSidebar');

		const resolved = await waitFor(async () => {
			const diagnostics = await readDiagnostics();
			return diagnostics.chatViewResolved === true;
		});

		assert.ok(
			resolved,
			'WebviewViewProvider was not called after running seekdock.openSidebar; the sidebar view did not actually open'
		);

		// The primary path (focusing the view) should be used, not the container fallback.
		const diagnostics = await readDiagnostics();
		assert.strictEqual(
			diagnostics.openPath,
			'focusView',
			`opening the sidebar took an unexpected branch: ${diagnostics.openPath}, which means ${VIEW_ID}.focus failed`
		);
	});

	test('settings command creates a standalone settings panel', async () => {
		await vscode.commands.executeCommand('seekdock.openSettings');

		const resolved = await waitFor(async () => {
			const diagnostics = await readDiagnostics();
			return diagnostics.settingsPanelResolved === true;
		});

		assert.ok(resolved, 'no standalone settings panel was created after running seekdock.openSettings');
	});

	test('host runtime is bundled with the extension and resolvable', () => {
		const extension = vscode.extensions.all.find(
			item => item.packageJSON?.name === 'seekdock'
		);
		assert.ok(extension, 'seekdock extension not found');

		// Preparing the runtime only fetches the current host's target, so
		// resolve the platform and architecture the extension actually runs on.
		const runtime = resolveDshRuntime(extension.extensionUri.fsPath, process.platform, process.arch);
		const compatibility = extension.packageJSON?.dshCompatibility as { runtime?: string } | undefined;
		assert.strictEqual(
			runtime.version,
			compatibility?.runtime,
			`bundled ${runtime.target} runtime ${runtime.version} does not match dshCompatibility.runtime`,
		);
	});
});
