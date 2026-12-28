import prettier from 'eslint-config-prettier';
import path from 'node:path';
import { includeIgnoreFile } from '@eslint/compat';
import js from '@eslint/js';
import svelte from 'eslint-plugin-svelte';
import { defineConfig } from 'eslint/config';
import globals from 'globals';
import ts from 'typescript-eslint';
import { loadConfig } from '@sveltejs/load-config';

const svelteConfig = (await loadConfig('./', { traverse: false }))?.config;

const gitignorePath = path.resolve(import.meta.dirname, '.gitignore');

const REPLACE_CANVAS_FNS = new Set([
	'replaceCanvasItemSubset',
	'replaceCanvasEdges',
	'replaceCanvasElements'
]);

const RAW_DB_NOTE_WRITE_METHODS = new Set(['put', 'bulkPut', 'add', 'bulkAdd', 'update']);

const CANVAS_CHILD_TABLE_NAMES = new Set([
	'canvasItems',
	'canvasEdges',
	'canvasElements',
	'deskDeletions'
]);

const mashPlugin = {
	rules: {
		'no-raw-reactive-db-note-write': {
			meta: {
				type: 'problem',
				docs: {
					description:
						'Require reactive Svelte modules to write notes through plain-cloning #lib/db.js helpers'
				},
				schema: []
			},
			create(context) {
				return {
					CallExpression(node) {
						const callee = node.callee;
						if (
							callee.type !== 'MemberExpression' ||
							callee.computed ||
							callee.property.type !== 'Identifier' ||
							!RAW_DB_NOTE_WRITE_METHODS.has(callee.property.name)
						) {
							return;
						}
						const table = callee.object;
						if (
							table.type !== 'MemberExpression' ||
							table.computed ||
							table.object.type !== 'Identifier' ||
							table.object.name !== 'db' ||
							table.property.type !== 'Identifier' ||
							table.property.name !== 'notes'
						) {
							return;
						}
						context.report({
							node,
							message: `Do not call db.notes.${callee.property.name}() directly in reactive Svelte files — IndexedDB cannot structured-clone Svelte $state proxies. Use putNote(), putNotes(), startNoteUpdate(), or updateNote() from #lib/db.js.`
						});
					}
				};
			}
		},
		'no-raw-canvas-cascade-delete': {
			meta: {
				type: 'problem',
				docs: {
					description:
						'Require canvas cascade deletes to go through clearCanvasChildren() or deleteCanvasPermanently() in #lib/db.js'
				},
				schema: []
			},
			create(context) {
				return {
					CallExpression(node) {
						const callee = node.callee;
						if (callee.type !== 'MemberExpression' || callee.computed) return;
						if (callee.property.type !== 'Identifier') return;

						if (
							(callee.property.name === 'delete' || callee.property.name === 'bulkDelete') &&
							callee.object.type === 'MemberExpression' &&
							!callee.object.computed &&
							callee.object.object.type === 'Identifier' &&
							callee.object.object.name === 'db' &&
							callee.object.property.type === 'Identifier' &&
							callee.object.property.name === 'canvases'
						) {
							context.report({
								node,
								message: `Do not delete canvases directly via db.canvases.${callee.property.name}(). Use deleteCanvasPermanently() from #lib/db.js so every canvas-scoped table (including deskDeletions) is cleared atomically.`
							});
							return;
						}

						if (callee.property.name !== 'delete') return;
						const equalsCall = callee.object;
						if (
							equalsCall.type !== 'CallExpression' ||
							equalsCall.callee.type !== 'MemberExpression' ||
							equalsCall.callee.computed ||
							equalsCall.callee.property.type !== 'Identifier' ||
							equalsCall.callee.property.name !== 'equals'
						) {
							return;
						}
						const whereCall = equalsCall.callee.object;
						if (
							whereCall.type !== 'CallExpression' ||
							whereCall.callee.type !== 'MemberExpression' ||
							whereCall.callee.computed ||
							whereCall.callee.property.type !== 'Identifier' ||
							whereCall.callee.property.name !== 'where' ||
							whereCall.arguments.length !== 1 ||
							whereCall.arguments[0].type !== 'Literal' ||
							whereCall.arguments[0].value !== 'canvasId'
						) {
							return;
						}
						const table = whereCall.callee.object;
						if (
							table.type === 'MemberExpression' &&
							!table.computed &&
							table.object.type === 'Identifier' &&
							table.object.name === 'db' &&
							table.property.type === 'Identifier' &&
							CANVAS_CHILD_TABLE_NAMES.has(table.property.name)
						) {
							context.report({
								node,
								message: `Do not hand-roll canvasId cascade deletes via db.${table.property.name}.where('canvasId').equals(...).delete(). Use clearCanvasChildren() or deleteCanvasPermanently() from #lib/db.js.`
							});
						}
					}
				};
			}
		},
		'no-discarded-canvas-replace': {
			meta: {
				type: 'problem',
				docs: {
					description:
						'Require callers of replaceCanvas* to capture the persisted records returned from IndexedDB'
				},
				schema: []
			},
			create(context) {
				return {
					CallExpression(node) {
						if (node.callee.type !== 'Identifier' || !REPLACE_CANVAS_FNS.has(node.callee.name)) {
							return;
						}
						const fnName = node.callee.name;
						// Allow pure delete-only calls that pass an empty literal array (`[]`).
						const desiredArg =
							fnName === 'replaceCanvasItemSubset' ? node.arguments[2] : node.arguments[1];
						if (desiredArg?.type === 'ArrayExpression' && desiredArg.elements.length === 0) {
							return;
						}
						const container =
							node.parent?.type === 'AwaitExpression' ? node.parent.parent : node.parent;
						if (
							container?.type === 'ExpressionStatement' ||
							(container?.type === 'UnaryExpression' && container.operator === 'void')
						) {
							context.report({
								node,
								message: `Do not discard the return value of ${fnName}(). Assign the returned persisted records to session state so in-memory modified/created timestamps stay in sync with IndexedDB after undo or replace.`
							});
						}
					}
				};
			}
		}
	}
};

export default defineConfig(
	includeIgnoreFile(gitignorePath),
	js.configs.recommended,
	ts.configs.recommended,
	svelte.configs.recommended,
	prettier,
	svelte.configs.prettier,
	{
		languageOptions: { globals: { ...globals.browser, ...globals.node } },
		rules: {
			// typescript-eslint strongly recommend that you do not use the no-undef lint rule on TypeScript projects.
			// see: https://typescript-eslint.io/troubleshooting/faqs/eslint/#i-get-errors-from-the-no-undef-rule-about-global-variables-not-being-defined-even-though-there-are-no-typescript-errors
			'no-undef': 'off'
		}
	},
	{
		files: ['**/*.svelte', '**/*.svelte.ts', '**/*.svelte.js'],
		languageOptions: {
			parserOptions: {
				projectService: true,
				extraFileExtensions: ['.svelte'],
				parser: ts.parser,
				svelteConfig
			}
		}
	},
	{
		// Override or add rule settings here, such as:
		// 'svelte/button-has-type': 'error'
		rules: {}
	},
	{
		files: ['src/**/*.{ts,js,svelte}'],
		ignores: ['src/lib/canvas-layout-queue.ts', 'src/lib/db.ts', '**/*.spec.ts'],
		rules: {
			'no-restricted-imports': [
				'error',
				{
					patterns: [
						{
							regex: '(?:^|/)db(?:\\.js)?$',
							importNames: ['updateCanvasItemPosition', 'bulkUpdateCanvasItemPositions'],
							message:
								'Route canvas position/size writes through createCanvasLayoutQueue() in #lib/canvas-layout-queue.js so they cannot pass an in-flight bump or restore.'
						}
					]
				}
			]
		}
	},
	{
		files: ['src/**/*.{ts,js,svelte}'],
		ignores: ['**/*.spec.ts'],
		plugins: { mash: mashPlugin },
		rules: {
			'mash/no-discarded-canvas-replace': 'error'
		}
	},
	{
		files: ['src/**/*.svelte', 'src/**/*.svelte.ts', 'src/**/*.svelte.js'],
		ignores: ['**/*.spec.ts'],
		plugins: { mash: mashPlugin },
		rules: {
			'mash/no-raw-reactive-db-note-write': 'error'
		}
	},
	{
		files: ['src/**/*.{ts,js,svelte}'],
		ignores: ['src/lib/db.ts', '**/*.spec.ts'],
		plugins: { mash: mashPlugin },
		rules: {
			'mash/no-raw-canvas-cascade-delete': 'error'
		}
	}
);
