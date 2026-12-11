import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
import { startViteServer, withViteServer, VITE_TEST_CACHE_PREFIX } from './vite-test-server';

const ROOT = resolve(import.meta.dirname, '../../..');
const OPTIONS = {
	server: { middlewareMode: true, watch: null, hmr: false },
	appType: 'custom',
	logLevel: 'silent'
} as const;

// An optimizer run still going when the server closed writes into its cache
// seconds later, so a directory gone at close can come back.
async function assertStayGone(dirs: string[]) {
	for (const wait of [0, 3000]) {
		await sleep(wait);
		assert.deepEqual(
			dirs.filter(existsSync),
			[],
			`a cache directory outlived its server after ${wait} ms`
		);
	}
}

const isVite = (node: ts.Node) => ts.isStringLiteralLike(node) && node.text === 'vite';
const mentionsVite = (node: ts.Node): boolean =>
	isVite(node) || !!ts.forEachChild(node, (c) => mentionsVite(c) || undefined);
const unwrap = (node: ts.Node | undefined): ts.Node | undefined => {
	while (
		node &&
		(ts.isAwaitExpression(node) ||
			ts.isParenthesizedExpression(node) ||
			ts.isAsExpression(node) ||
			ts.isNonNullExpression(node))
	)
		node = node.expression;
	return node;
};
const dynamicVite = (node: ts.Node | undefined): boolean => {
	node = unwrap(node);
	return (
		!!node &&
		ts.isCallExpression(node) &&
		node.expression.kind === ts.SyntaxKind.ImportKeyword &&
		mentionsVite(node.arguments[0])
	);
};
const memberName = (node: ts.Node | undefined): string | undefined => {
	if (node && ts.isComputedPropertyName(node)) node = node.expression;
	return node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) ? node.text : undefined;
};

/**
 * Lines (1-based) where `source` reaches Vite's `createServer` other than through the helper.
 *
 * Origin is tracked per binding, not per name: TypeScript's binder resolves each identifier to
 * its declaration, so hoisted imports, `var` and function hoisting, and a block-local binding that
 * shadows a Vite namespace all follow JavaScript's own scoping. The origin set is grown to a
 * fixpoint before any use is judged, so a use above the binding's assignment is still seen.
 */
function viteCreateServerLines(file: string, source: string): number[] {
	const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
	const host = ts.createCompilerHost({});
	host.getSourceFile = () => sf;
	const checker = ts
		.createProgram([file], { noLib: true, noResolve: true, allowJs: true, types: [] }, host)
		.getTypeChecker();
	const origins = new Set<ts.Symbol>();
	const mark = (name: ts.Node | undefined) => {
		const symbol = name && checker.getSymbolAtLocation(name);
		if (symbol) origins.add(symbol);
	};
	const isNamespace = (node: ts.Node | undefined): boolean => {
		const inner = unwrap(node);
		if (!inner) return false;
		if (ts.isIdentifier(inner)) {
			const symbol = checker.getSymbolAtLocation(inner);
			return !!symbol && origins.has(symbol);
		}
		return dynamicVite(inner);
	};
	const hits: number[] = [];
	const hit = (node: ts.Node) =>
		hits.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);

	// A destructuring target reached from a Vite namespace: `createServer` is a use, and a rest
	// element (`...rest`) carries the namespace's origin to its own binding.
	const pattern = (node: ts.Node, judge: boolean) => {
		if (ts.isObjectBindingPattern(node))
			for (const el of node.elements) {
				if (el.dotDotDotToken) mark(el.name);
				else if (judge && memberName(el.propertyName ?? el.name) === 'createServer') hit(el);
			}
		else if (ts.isObjectLiteralExpression(node))
			for (const el of node.properties) {
				if (ts.isSpreadAssignment(el)) mark(unwrap(el.expression));
				else if (
					judge &&
					(ts.isShorthandPropertyAssignment(el) || ts.isPropertyAssignment(el)) &&
					memberName(el.name) === 'createServer'
				)
					hit(el);
			}
	};

	const visit = (node: ts.Node, judge: boolean) => {
		if (ts.isImportDeclaration(node) && isVite(node.moduleSpecifier)) {
			const clause = node.importClause;
			const bindings = clause?.namedBindings;
			if (bindings && ts.isNamespaceImport(bindings)) mark(bindings.name);
			if (clause?.name) mark(clause.name);
			if (judge && bindings && ts.isNamedImports(bindings) && !clause?.isTypeOnly)
				for (const el of bindings.elements)
					if ((el.propertyName ?? el.name).text === 'createServer' && !el.isTypeOnly) hit(el);
		}
		if (ts.isVariableDeclaration(node) && isNamespace(node.initializer)) {
			if (ts.isIdentifier(node.name)) mark(node.name);
			else pattern(node.name, judge);
		}
		if (
			ts.isBinaryExpression(node) &&
			node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
			isNamespace(node.right)
		) {
			const left = unwrap(node.left);
			if (left && ts.isIdentifier(left)) mark(left);
			else if (left) pattern(left, judge);
		}
		if (
			judge &&
			((ts.isPropertyAccessExpression(node) && node.name.text === 'createServer') ||
				(ts.isElementAccessExpression(node) &&
					memberName(node.argumentExpression) === 'createServer')) &&
			isNamespace(node.expression)
		)
			hit(node);
		ts.forEachChild(node, (child) => visit(child, judge));
	};
	let known = -1;
	while (known !== origins.size) {
		known = origins.size;
		visit(sf, false);
	}
	visit(sf, true);
	return hits;
}

function testFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true, recursive: true })
		.filter((e) => e.isFile() && /\.test\.(ts|mts|mjs)$/.test(e.name))
		.map((e) => join(e.parentPath, e.name))
		.filter((f) => !relative(ROOT, f).split(sep).includes('node_modules'));
}

test('the guard recognizes every way a file reaches Vite createServer, and nothing else', () => {
	const flagged = (src: string) => viteCreateServerLines('sample.ts', src);
	assert.deepEqual(flagged(`import { createServer } from 'vite';`), [1]);
	assert.deepEqual(flagged(`import {\n\tbuild,\n\tcreateServer as cs\n} from "vite";`), [3]);
	assert.deepEqual(flagged(`import * as vite from 'vite';\nawait vite.createServer({});`), [2]);
	assert.deepEqual(flagged(`const { createServer } = await import('vite');`), [1]);
	assert.deepEqual(
		flagged(`const { createServer } = await import(pathToFileURL(require.resolve('vite')).href);`),
		[1]
	);
	assert.deepEqual(flagged(`export {};\nawait (await import('vite')).createServer({});`), [2]);
	assert.deepEqual(flagged(`import { createServer } from 'node:http';`), []);
	assert.deepEqual(
		flagged(`import { createServer } from 'node:net';\nconst s = net.createServer();`),
		[]
	);
	assert.deepEqual(flagged(`import { createServer } from 'node:https';`), []);
	assert.deepEqual(flagged(`import { build, type ViteDevServer } from 'vite';`), []);
	assert.deepEqual(
		flagged(`const { startViteServer } = await import('$lib/server/vite-test-server');`),
		[]
	);
});

for (const [name, source] of [
  ['dynamic namespace', "const vite = await import('vite');\nconst { createServer } = vite;"],
  ['namespace destructuring', "import * as vite from 'vite';\nconst { createServer } = vite;"],
  ['namespace element access', "import * as vite from 'vite';\nawait vite['createServer']({});"]
]) {
  test(`R3: the guard follows ${name}`, () => {
    assert.deepEqual(viteCreateServerLines('sample.ts', source), [2]);
  });
}

test('R3: assignment destructuring keeps the Vite origin', () => {
  const source = "const vite = await import('vite');\nlet createServer;\n({ createServer } = vite);";
  assert.deepEqual(viteCreateServerLines('sample.ts', source), [3]);
});
test('R3: static namespace imports are visible above their declaration', () => {
  const source = "function start() { return vite.createServer({}); }\nimport * as vite from 'vite';";
  assert.deepEqual(viteCreateServerLines('sample.ts', source), [1]);
});
test('R3: a Node namespace may shadow the Vite namespace name', () => {
  const source = "import * as vite from 'vite';\nasync function nodeServer() {\n  const vite = await import('node:http');\n  return vite.createServer();\n}";
  assert.deepEqual(viteCreateServerLines('sample.ts', source), []);
});

test('no test under src/ or scripts/ starts a Vite server except through the helper', () => {
	const files = [...testFiles(join(ROOT, 'src')), ...testFiles(join(ROOT, 'scripts'))];
	assert.ok(files.length > 100, `found only ${files.length} test files`);
	const offenders = files.flatMap((f) =>
		viteCreateServerLines(f, readFileSync(f, 'utf8')).map((line) => `${relative(ROOT, f)}:${line}`)
	);
	assert.deepEqual(
		offenders,
		[],
		'start the server with startViteServer from src/lib/server/vite-test-server.ts, which gives it a cache of its own'
	);
});

test('four servers started at once each optimize into a cache of their own, removed on close', async () => {
	const servers = await Promise.all([1, 2, 3, 4].map(() => startViteServer(OPTIONS)));
	const dirs = servers.map((s) => s.config.cacheDir);
	try {
		await Promise.all(servers.map((s) => s.ssrLoadModule('/src/lib/components/Combobox.svelte')));
		assert.equal(new Set(dirs).size, dirs.length, `shared cache: ${dirs}`);
		const shared = resolve(ROOT, 'node_modules/.vite');
		for (const dir of dirs) {
			assert.ok(relative(shared, dir).startsWith('..'), `${dir} is under ${shared}`);
			assert.ok(dir.startsWith(join(tmpdir(), VITE_TEST_CACHE_PREFIX)), dir);
		}
		for (const dir of dirs) {
			const metadata = join(dir, 'deps', '_metadata.json');
			for (let i = 0; i < 600 && !existsSync(metadata); i++) await sleep(100);
			assert.ok(existsSync(metadata), `the optimizer never wrote ${metadata}`);
		}
	} finally {
		await Promise.all(servers.map((s) => s.close()));
	}
	await assertStayGone(dirs);
});

test('close removes the cache when the test body throws', async () => {
	let dir = '';
	await assert.rejects(
		withViteServer(OPTIONS, async (server) => {
			dir = server.config.cacheDir;
			assert.ok(existsSync(dir));
			throw new Error('test body failed');
		}),
		/test body failed/
	);
	assert.ok(dir);
	await assertStayGone([dir]);
});

test('R2: a runner timeout removes the helper cache without hiding cancellation', async () => {
  const { spawnSync } = await import('node:child_process');
  const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const fixtureDir = mkdtempSync(join(tmpdir(), 'b1-timeout-test-'));
  const record = join(fixtureDir, 'cache-path');
  const fixture = join(fixtureDir, 'timeout.test.mjs');
  const helper = pathToFileURL(resolve('src/lib/server/vite-test-server.ts')).href;
  let cache: string | undefined;
  try {
    writeFileSync(fixture, `
import { test } from 'node:test';
import { writeFileSync } from 'node:fs';
const { startViteServer } = await import(${JSON.stringify(helper)});
test('a timed out Vite test', async () => {
  const server = await startViteServer({
    configFile: false,
    appType: 'custom',
    server: { middlewareMode: true, watch: null, hmr: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    logLevel: 'silent'
  });
  writeFileSync(${JSON.stringify(record)}, server.config.cacheDir);
  try {
    await new Promise(() => { setInterval(() => {}, 1000); });
  } finally {
    await server.close();
  }
});
`);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const child = spawnSync(process.execPath, [
      '--import', 'tsx', '--test', '--test-timeout=3000', fixture
    ], { env, encoding: 'utf8', timeout: 15000 });
    assert.equal(child.error, undefined);
    assert.equal(child.status, 1, child.stdout + child.stderr);
    assert.match(child.stdout, /test timed out after 3000ms/);
    assert.match(child.stdout, /# cancelled 1/);
    cache = readFileSync(record, 'utf8');
    console.log(JSON.stringify({ cache, existsAfterRunnerExit: existsSync(cache) }));
    assert.equal(existsSync(cache), false, 'timed-out test left its helper cache behind');
  } finally {
    if (cache) rmSync(cache, { recursive: true, force: true });
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});
