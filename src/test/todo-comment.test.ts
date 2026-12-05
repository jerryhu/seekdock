import * as assert from 'node:assert';
import {
	buildTodoImplementationPrompt,
	isTodoCommentLine,
} from '../host/todo-comment.ts';

suite('TODO comment recognition', () => {
	test('recognizes the single-line comment forms the action supports', () => {
		assert.ok(isTodoCommentLine('// TODO: implement user authentication'));
		assert.ok(isTodoCommentLine('//TODO implement user authentication'));
		assert.ok(isTodoCommentLine('// todo: lowercase still counts'));
		assert.ok(isTodoCommentLine('\t\t// TODO: indented with tabs'));
		assert.ok(isTodoCommentLine('// TODO(owner): assign this later'));
	});

	test('ignores text that is not a leading // TODO comment', () => {
		assert.ok(!isTodoCommentLine('// TODOLIST is not a TODO marker'));
		assert.ok(!isTodoCommentLine('// TODO_ITEMS are not a TODO marker'));
		assert.ok(!isTodoCommentLine('/* TODO: block comments are not supported yet */'));
		assert.ok(!isTodoCommentLine('# TODO: shell and Python comments are not supported yet'));
		assert.ok(!isTodoCommentLine('const value = 1; // TODO: trailing comments are not matched'));
		assert.ok(!isTodoCommentLine('// Returns the todo list.'));
	});

	test('documents the template-literal false positive of a text-only scan', () => {
		// A line inside a multi-line string is indistinguishable from a comment
		// without a parser, which the first version of the feature accepts.
		assert.ok(isTodoCommentLine('// TODO: this line lives inside a template literal'));
	});
});

suite('TODO implementation prompt', () => {
	const prompt = buildTodoImplementationPrompt({
		filePath: '/repo/src/login.ts',
		lineNumber: 12,
		comment: '// TODO: implement user authentication',
	});

	test('names the absolute path and the 1-based line', () => {
		assert.ok(prompt.includes('/repo/src/login.ts:12'), prompt);
	});

	test('quotes the comment the action read', () => {
		assert.ok(prompt.includes('// TODO: implement user authentication'), prompt);
	});

	test('asks for a focused change that removes the TODO comment', () => {
		assert.ok(/remove the TODO comment/i.test(prompt), prompt);
		assert.ok(/keep the change focused/i.test(prompt), prompt);
	});

	test('keeps the request in English regardless of the interface language', () => {
		// The prompt reaches the model, so it must not follow the UI language.
		assert.ok(prompt.startsWith('Implement the code described by the TODO comment'), prompt);
	});
});
