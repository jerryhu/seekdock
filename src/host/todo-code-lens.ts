import * as vscode from 'vscode';
import { isTodoCommentLine } from './todo-comment.ts';

/** Command the CodeLens action runs; the composition root registers it. */
export const TODO_COMMAND_ID = 'seekdock.implementTodo';

/** Product branding, so it stays English instead of following the UI language. */
const TODO_COMMAND_TITLE = 'Implement with DeepSeek via SeekDock';

/** Installed packages hold third-party TODOs that are not the user's to implement. */
const DEPENDENCY_SEGMENT = '/node_modules/';

/**
 * Offer the TODO action above every `// TODO` comment.
 *
 * The provider only reads text the editor already holds: no file access, no agent
 * runtime, no network. VS Code recomputes lenses on document changes, so an explicit
 * refresh is needed only when a setting changes the answer for every document.
 */
export class TodoCodeLensProvider implements vscode.CodeLensProvider, vscode.Disposable {
	private readonly changeEmitter = new vscode.EventEmitter<void>();

	readonly onDidChangeCodeLenses: vscode.Event<void> = this.changeEmitter.event;

	/** @param isEnabled - reports whether the user kept the feature on; injectable for tests. */
	constructor(private readonly isEnabled: () => boolean = () => true) {}

	/** Recompute every visible document's lenses, e.g. after the setting changed. */
	refresh(): void {
		this.changeEmitter.fire();
	}

	/**
	 * @param document - document being decorated, already filtered to the `file` scheme.
	 * @returns one lens above each TODO comment, or none when the feature is off.
	 */
	provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
		if (!this.isEnabled() || document.uri.path.includes(DEPENDENCY_SEGMENT)) {
			return [];
		}
		const lenses: vscode.CodeLens[] = [];
		for (let line = 0; line < document.lineCount; line += 1) {
			if (!isTodoCommentLine(document.lineAt(line).text)) {
				continue;
			}
			// The action re-reads this line when it runs, so the 0-based editor row
			// is the only argument that has to survive the click.
			lenses.push(new vscode.CodeLens(new vscode.Range(line, 0, line, 0), {
				title: TODO_COMMAND_TITLE,
				command: TODO_COMMAND_ID,
				arguments: [document.uri, line],
			}));
		}
		return lenses;
	}

	dispose(): void {
		this.changeEmitter.dispose();
	}
}
