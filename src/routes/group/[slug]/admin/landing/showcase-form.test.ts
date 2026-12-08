import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register, registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compile } from 'svelte/compiler';

// F4.4: the showcase settings are a form of their own on the Landing page
// admin, posting to ?/showcase as a plain HTML form, so a save works and
// reloads with the saved values without JavaScript, and never resubmits the
// Markdown.

register(
	'data:text/javascript,' +
		encodeURIComponent(`
  const stubs = {
    '$app/forms': 'export const enhance = () => ({ destroy() {} });',
    '$app/stores': 'export const page = { subscribe(run) { run({ url: new URL("http://localhost/admin/landing"), params: {} }); return () => {}; } };'
  };
  export async function resolve(specifier, context, next) {
    if (specifier in stubs) return {
      url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]),
      shortCircuit: true
    };
    return next(specifier, context);
  }`)
);
registerHooks({
	load(url, context, nextLoad) {
		if (!url.endsWith('.svelte')) return nextLoad(url, context);
		const filename = fileURLToPath(url);
		const { js } = compile(readFileSync(filename, 'utf8'), { filename, generate: 'server' });
		return { format: 'module', source: js.code, shortCircuit: true };
	}
});

const { render } = await import('svelte/server');
const { default: Page } = await import(
	pathToFileURL(resolve('src/routes/group/[slug]/admin/landing/+page.svelte')).href
);

const DATA = {
	group: { slug: 'example' },
	md: '# Hi',
	preview: '<h1>Hi</h1>',
	showcase: { enabled: true, max: 12 as number | null, random: false },
	optedIn: 12
};

function html(data = DATA, form: unknown = null): string {
	return render(Page, { props: { data, form } as never }).body;
}

// The <form> element whose action is `action`, open tag to close tag.
function formFor(body: string, action: string): string {
	const start = body.indexOf(`action="${action}"`);
	assert.ok(start >= 0, `no form posts to ${action}`);
	const open = body.lastIndexOf('<form', start);
	return body.slice(open, body.indexOf('</form>', start));
}

test('F4.4: the showcase is its own POST form to ?/showcase, apart from the Markdown form', () => {
	const body = html();
	const showcase = formFor(body, '?/showcase');
	const markdown = formFor(body, '?/markdown');
	assert.match(showcase, /method="POST"/);
	assert.match(showcase, /Member showcase/);
	assert.doesNotMatch(showcase, /name="md"/, 'saving the showcase would resubmit the Markdown');
	assert.doesNotMatch(markdown, /name="(enabled|max|random)"/);
});

test('F4.4: the three controls carry the saved values and the opted-in count', () => {
	const showcase = formFor(html(), '?/showcase');
	assert.match(showcase, /<input[^>]*type="checkbox"[^>]*name="enabled"[^>]*checked/);
	assert.match(showcase, /Show members on the public homepage/);
	assert.match(
		showcase,
		/<input[^>]*type="number"[^>]*name="max"[^>]*min="1"[^>]*max="500"[^>]*value="12"/
	);
	assert.match(showcase, /Maximum members shown/);
	assert.match(showcase, /<input[^>]*name="random"(?![^>]*checked)[^>]*>/);
	assert.match(showcase, /Show a random selection on each visit/);
	assert.match(showcase.replace(/\s+/g, ' '), /12 members have opted in/);

	const unlimited = formFor(
		html({ ...DATA, showcase: { enabled: false, max: null, random: true } }),
		'?/showcase'
	);
	assert.match(unlimited, /<input[^>]*name="enabled"(?![^>]*checked)[^>]*>/);
	assert.match(unlimited, /<input[^>]*name="max"[^>]*value=""/);
	assert.match(unlimited, /<input[^>]*name="random"[^>]*checked/);
});

test('F4.4: a refused save shows the range and keeps what the admin typed', () => {
	const body = html(DATA, {
		showcaseError:
			'Maximum members shown must be a whole number from 1 to 500, or blank for no limit.',
		showcaseValues: { enabled: false, max: '501', random: true }
	});
	const showcase = formFor(body, '?/showcase');
	assert.match(showcase, /from 1 to 500/);
	assert.match(showcase, /<input[^>]*name="max"[^>]*value="501"/);
	assert.match(showcase, /<input[^>]*name="random"[^>]*checked/);
	assert.match(formFor(body, '?/markdown'), /# Hi/, 'the Markdown draft was lost');
});

test('F4.7: features.md documents the showcase settings and stops calling the showcase unconditional', () => {
	const doc = readFileSync('docs/features.md', 'utf8');
	const section = doc.split('## Homepage showcase')[1]?.split(/\n## /)[0];
	assert.ok(section, 'no Homepage showcase section');
	for (const phrase of [
		'/admin/landing',
		'Show members on the public homepage',
		'Maximum members shown',
		'Show a random selection on each visit',
		'on by default',
		'blank by default',
		'off by default',
		'`/home`',
		"No member's opt-in changes",
		'random subset'
	]) {
		assert.ok(section.includes(phrase), `the section omits "${phrase}"`);
	}
	assert.doesNotMatch(doc, /registering puts nobody on the public homepage\./);
	assert.match(
		doc,
		/opt-in for the \[homepage showcase\]\(#homepage-showcase\) \(which shows the member only while/
	);
});

test('F4.1: data-model.md describes the three columns, their defaults and NULL as unlimited', () => {
	const doc = readFileSync('docs/data-model.md', 'utf8');
	const group = doc.split('- **`group`**')[1]?.split('\n- **')[0] ?? '';
	for (const col of ['showcase_enabled', 'showcase_max', 'showcase_random']) {
		assert.ok(group.includes(`\`${col}\``), `the group entry omits ${col}`);
	}
	assert.match(group, /default `true`/);
	assert.match(group, /`NULL`, the default, means no limit/);
	assert.match(group, /default `false`/);
});
