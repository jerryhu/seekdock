import * as vscode from 'vscode';
import { basename } from 'node:path';
import { translate, type Language } from '../shared/i18n/index.ts';
import { buildTodoImplementationPrompt, isTodoCommentLine } from './todo-comment.ts';

/**
 * Turn one TODO CodeLens click into a prompt, re-reading the document first.
 *
 * Both the argument pair and the document are re-validated because the click may
 * arrive long after the lens was computed: the line can be edited away, and a dirty
 * document must reach disk before the agent reads it.
 *
 * @param uri - document the lens belongs to; treated as untrusted input.
 * @param line - 0-based editor row the lens was created for.
 * @param language - interface language used for the warnings raised here.
 * @returns the prompt to submit, or undefined when the click no longer applies.
 */
export async function prepareTodoPrompt(
	uri: unknown,
	line: unknown,
	language: Language,
): Promise<string | undefined> {
	if (!(uri instanceof vscode.Uri)
		// The prompt names a filesystem path the agent reads directly, so virtual
		// documents are out of scope together with the `file`-only lens selector.
		|| uri.scheme !== 'file'
		|| typeof line !== 'number'
		|| !Number.isInteger(line)
		|| line < 0) {
		console.warn('SeekDock: ignored a TODO action invoked with invalid arguments');
		return undefined;
	}

	let document: vscode.TextDocument;
	try {
		document = await vscode.workspace.openTextDocument(uri);
	} catch (error) {
		console.warn('SeekDock: cannot open the document behind a TODO action', error);
		await vscode.window.showWarningMessage(translate(language, 'todoCommandStale'));
		return undefined;
	}

	if (line >= document.lineCount || !isTodoCommentLine(document.lineAt(line).text)) {
		await vscode.window.showWarningMessage(translate(language, 'todoCommandStale'));
		return undefined;
	}

	if (!await saveDocument(document, language)) {
		return undefined;
	}

	return buildTodoImplementationPrompt({
		filePath: document.uri.fsPath,
		lineNumber: line + 1,
		comment: document.lineAt(line).text.trim(),
	});
}

/**
 * Persist a dirty document so the agent reads what the editor shows instead of
 * stale disk content.
 *
 * @returns whether the document's content is on disk.
 */
async function saveDocument(document: vscode.TextDocument, language: Language): Promise<boolean> {
	if (!document.isDirty) {
		return true;
	}
	let saved = false;
	try {
		saved = await document.save();
	} catch (error) {
		console.error('SeekDock: failed to save the document behind a TODO action', error);
	}
	if (saved) {
		return true;
	}
	await vscode.window.showWarningMessage(translate(language, 'todoCommandSaveFailed', {
		file: basename(document.uri.fsPath),
	}));
	return false;
}
