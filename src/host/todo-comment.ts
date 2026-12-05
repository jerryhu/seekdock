/**
 * Recognition and prompt text for the TODO CodeLens feature.
 *
 * The scan is deliberately a line-text match instead of a syntax parse: a CodeLens
 * provider runs on every document edit, so it must not cost more than one regex per
 * line. The trade-off is a known false positive — a line inside a template literal
 * that happens to start with `// TODO` is indistinguishable from a comment, which
 * the first version of the feature accepts.
 */

/** A line whose only leading comment is a TODO; `\b` keeps `TODOLIST` out. */
const TODO_LINE = /^\s*\/\/\s*TODO\b/i;

/** Everything the implementation prompt states about the clicked TODO. */
export interface TodoTarget {
	/** Absolute path of the file that holds the comment. */
	filePath: string;
	/** 1-based line number, as a reader counts; the editor's own numbering is 0-based. */
	lineNumber: number;
	/** Complete text of the TODO comment line, without surrounding indentation. */
	comment: string;
}

/**
 * @param line - one line of document text, without its terminator.
 * @returns whether the line starts with a `// TODO` comment.
 */
export function isTodoCommentLine(line: string): boolean {
	return TODO_LINE.test(line);
}

/**
 * Build the prompt submitted to the chat for one TODO comment.
 *
 * The wording asks for a focused change and for removing the comment afterwards,
 * which is the only signal the agent gets that the TODO is done.
 *
 * @param target - file path, 1-based line number, and comment text.
 * @returns prompt ready to send through the existing chat submission path.
 */
export function buildTodoImplementationPrompt(target: TodoTarget): string {
	return `Implement the code described by the TODO comment in ${target.filePath}:${target.lineNumber}.

The TODO comment is:
${target.comment}

Requirements:
1. Understand the surrounding code and implement what the TODO describes.
2. Replace the TODO comment with the implementation.
3. Keep the change focused and consistent with the existing code style.
4. Remove the TODO comment once the implementation is complete.

Optimize for speed. Avoid unnecessary exploration and verification. Only inspect what is necessary to complete the implementation.`;
}
