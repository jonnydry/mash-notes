import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC_ROOT = join(import.meta.dirname, '..');
const TAILWIND_TRANSLATE_UTILITY = /^-?translate(?:-[xyz])?-/;
const TRANSFORM_TRANSLATE_OR_NONE = /^(?:none\b|translate[xyz3d]*\s*\()/i;

interface CssRuleBlock {
	file: string;
	selector: string;
	declarations: Map<string, string>;
}

interface Violation {
	file: string;
	selector: string;
	rule: 'no-paired-translate-transform' | 'must-reset-tailwind-translate';
	message: string;
}

function stripCssComments(css: string): string {
	return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function parseDeclarations(body: string): Map<string, string> {
	const map = new Map<string, string>();
	for (const part of body.split(';')) {
		const match = /^\s*([a-z-]+)\s*:\s*([\s\S]+?)\s*$/i.exec(part);
		if (!match) continue;
		map.set(match[1].toLowerCase(), match[2].trim());
	}
	return map;
}

function collectCssBlocks(css: string, file: string): CssRuleBlock[] {
	const cleaned = stripCssComments(css);
	const blocks: CssRuleBlock[] = [];

	function walk(source: string): void {
		let i = 0;
		const n = source.length;
		while (i < n) {
			while (i < n && /[\s;]/.test(source[i])) i++;
			if (i >= n) break;

			const headerStart = i;
			while (i < n && source[i] !== '{' && source[i] !== ';') {
				if (source[i] === '"' || source[i] === "'") {
					const quote = source[i++];
					while (i < n && source[i] !== quote) {
						if (source[i] === '\\') i++;
						i++;
					}
				}
				i++;
			}
			if (i >= n) break;
			if (source[i] === ';') {
				i++;
				continue;
			}

			const header = source.slice(headerStart, i).trim();
			const bodyStart = ++i;
			let depth = 1;
			while (i < n && depth > 0) {
				if (source[i] === '"' || source[i] === "'") {
					const quote = source[i++];
					while (i < n && source[i] !== quote) {
						if (source[i] === '\\') i++;
						i++;
					}
				} else if (source[i] === '{') {
					depth++;
				} else if (source[i] === '}') {
					depth--;
				}
				i++;
			}
			const body = source.slice(bodyStart, i - 1);

			if (header.startsWith('@')) {
				walk(body);
			} else if (body.includes('{')) {
				walk(body);
			} else {
				blocks.push({
					file,
					selector: header.replace(/\s+/g, ' '),
					declarations: parseDeclarations(body)
				});
			}
		}
	}

	walk(cleaned);
	return blocks;
}

function extractSvelteStyleBlocks(source: string): string[] {
	const styles: string[] = [];
	const re = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
	for (const match of source.matchAll(re)) {
		styles.push(match[1]);
	}
	return styles;
}

function collectTailwindTranslateClasses(svelteFiles: Array<{ file: string; content: string }>) {
	const byClass = new Map<string, { utilities: Set<string>; files: Set<string> }>();

	for (const { file, content } of svelteFiles) {
		const classAttrRe = /\bclass="([^"]*)"/g;
		for (const match of content.matchAll(classAttrRe)) {
			// Strip Svelte template expressions `{...}` before tokenizing static classes.
			const staticPart = match[1].replace(/\{[^{}]*\}/g, ' ');
			const tokens = staticPart.split(/\s+/).filter(Boolean);
			const utilities = tokens.filter((t) => TAILWIND_TRANSLATE_UTILITY.test(t));
			if (utilities.length === 0) continue;

			for (const token of tokens) {
				if (!/^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(token)) continue;
				if (TAILWIND_TRANSLATE_UTILITY.test(token)) continue;
				let entry = byClass.get(token);
				if (!entry) {
					entry = { utilities: new Set(), files: new Set() };
					byClass.set(token, entry);
				}
				for (const util of utilities) entry.utilities.add(util);
				entry.files.add(file);
			}
		}
	}

	return byClass;
}

function targetClassesForSelector(selectorList: string): string[] {
	const classes = new Set<string>();
	for (const selector of selectorList.split(',')) {
		const trimmed = selector.trim();
		if (!trimmed) continue;
		const subject = trimmed.split(/[\s>+~]+/).pop() ?? '';
		const withoutPseudos = subject.replace(/:+[\w-]+(?:\([^)]*\))?/g, '');
		for (const match of withoutPseudos.matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)) {
			classes.add(match[1]);
		}
	}
	return [...classes];
}

function auditTranslateResets(
	cssSources: Array<{ file: string; content: string }>,
	svelteFiles: Array<{ file: string; content: string }>
): Violation[] {
	const translateClasses = collectTailwindTranslateClasses(svelteFiles);
	const violations: Violation[] = [];

	for (const { file, content } of cssSources) {
		for (const block of collectCssBlocks(content, file)) {
			const hasTranslate = block.declarations.has('translate');
			const transformValue = block.declarations.get('transform');
			const hasTransform = transformValue !== undefined;

			if (hasTranslate && hasTransform) {
				violations.push({
					file,
					selector: block.selector,
					rule: 'no-paired-translate-transform',
					message:
						`${file} (${block.selector}): Do not pair \`translate\` and \`transform\` in the same CSS rule block — ` +
						`Lightning CSS folds them and drops \`translate\`. Use \`translate\` alone when overriding Tailwind v4 \`translate-*\`, ` +
						`or \`transform\` alone when no \`translate-*\` utility is on the element.`
				});
				continue;
			}

			if (hasTransform && !hasTranslate && TRANSFORM_TRANSLATE_OR_NONE.test(transformValue)) {
				for (const cls of targetClassesForSelector(block.selector)) {
					const usage = translateClasses.get(cls);
					if (!usage) continue;
					violations.push({
						file,
						selector: block.selector,
						rule: 'must-reset-tailwind-translate',
						message:
							`${file} (${block.selector}): \`.${cls}\` uses Tailwind v4 \`${[...usage.utilities].join(', ')}\` ` +
							`in ${[...usage.files].join(', ')}, which sets the CSS \`translate\` property (not \`transform\`). ` +
							`Setting \`transform: ${transformValue}\` leaves \`translate\` active; replace it with ` +
							`\`translate: none !important\` (or \`translate: <x> <y> !important\`) alone.`
					});
				}
			}
		}
	}

	return violations;
}

function walkFiles(dir: string): string[] {
	const results: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			results.push(...walkFiles(full));
		} else {
			results.push(full);
		}
	}
	return results;
}

describe('CSS Tailwind v4 translate reset hygiene', () => {
	it('catches transform: none on elements using Tailwind v4 translate utilities (regression from #103)', () => {
		const violations = auditTranslateResets(
			[
				{
					file: 'layout.css',
					content:
						'@media (max-width: 720px) { .mash-selection-bar { transform: none !important; } }'
				}
			],
			[
				{
					file: '+page.svelte',
					content: '<div class="mash-selection-bar absolute left-1/2 -translate-x-1/2"></div>'
				}
			]
		);
		expect(violations).toHaveLength(1);
		expect(violations[0].rule).toBe('must-reset-tailwind-translate');
		expect(violations[0].message).toContain('translate: none !important');
	});

	it('catches transform: translateX(...) leaving Tailwind v4 -translate-y-1/2 active', () => {
		const violations = auditTranslateResets(
			[
				{
					file: 'layout.css',
					content: '@media (max-width: 720px) { .mash-dock-slot { transform: translateX(-50%); } }'
				}
			],
			[
				{
					file: '+page.svelte',
					content: '<div class="mash-dock-slot absolute top-1/2 -translate-y-1/2"></div>'
				}
			]
		);
		expect(violations).toHaveLength(1);
		expect(violations[0].rule).toBe('must-reset-tailwind-translate');
	});

	it('catches pairing translate and transform in the same block (Lightning CSS folds and drops translate)', () => {
		const violations = auditTranslateResets(
			[
				{
					file: 'layout.css',
					content: '.mash-selection-bar { translate: none !important; transform: none !important; }'
				}
			],
			[]
		);
		expect(violations).toHaveLength(1);
		expect(violations[0].rule).toBe('no-paired-translate-transform');
	});

	it('accepts standalone translate resets and unrelated descendant selectors', () => {
		const violations = auditTranslateResets(
			[
				{
					file: 'layout.css',
					content: `
						@media (max-width: 720px) {
							.mash-selection-bar { translate: none !important; }
							.mash-dock-slot { translate: -50% 0 !important; }
							.mash-dock-slot .child { transform: none; }
						}
					`
				}
			],
			[
				{
					file: '+page.svelte',
					content:
						'<div class="mash-selection-bar -translate-x-1/2"></div>' +
						'<div class="mash-dock-slot -translate-y-1/2"></div>'
				}
			]
		);
		expect(violations).toEqual([]);
	});

	it('has no uncancelled Tailwind v4 translate overrides or Lightning CSS translate+transform pairs in src/', () => {
		const files = walkFiles(SRC_ROOT);
		const svelteFiles: Array<{ file: string; content: string }> = [];
		const cssSources: Array<{ file: string; content: string }> = [];

		for (const full of files) {
			const ext = extname(full);
			const rel = relative(SRC_ROOT, full);
			if (ext === '.css') {
				cssSources.push({ file: rel, content: readFileSync(full, 'utf8') });
			} else if (ext === '.svelte') {
				const content = readFileSync(full, 'utf8');
				svelteFiles.push({ file: rel, content });
				for (const style of extractSvelteStyleBlocks(content)) {
					cssSources.push({ file: rel, content: style });
				}
			}
		}

		const violations = auditTranslateResets(cssSources, svelteFiles);
		expect(violations.map((v) => v.message)).toEqual([]);
	});
});
