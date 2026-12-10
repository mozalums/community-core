// Test support: the in-process Vite server a test renders components through.
//
// `node --test` runs every test file in its own process at once, and a Vite
// server left on the default `cacheDir` runs the dependency optimizer against
// the shared `node_modules/.vite/deps`, deleting and recreating it while
// another process reads it (ENOTEMPTY on rmdir). Each server started here gets
// a cache directory nothing else uses, removed when the server closes.

import { rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type InlineConfig, type ViteDevServer } from 'vite';

/** The prefix of every cache directory under `os.tmpdir()` a test server uses. */
export const VITE_TEST_CACHE_PREFIX = 'vite-test-cache-';

/** What a test may configure; the cache directory is always the helper's. */
export type TestViteOptions = Omit<InlineConfig, 'cacheDir'>;

const live = new Set<string>();
function removeLive() {
	for (const dir of live) {
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		} catch {
			// Nothing to report to: the process is already exiting.
		}
	}
}
// A closed server can still be written to (see optimizerSettled), so every
// directory goes again when the process exits. A test canceled by timeout
// never reaches its `finally`: the runner ends the file with SIGTERM, which
// skips 'exit' listeners. The signal handler removes the caches and re-raises
// the same signal so the runner still sees the file killed, not passing.
process.once('exit', removeLive);
const TERMINATING = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
function onTerminate(signal: NodeJS.Signals) {
	for (const s of TERMINATING) process.off(s, onTerminate);
	removeLive();
	if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
}
for (const s of TERMINATING) process.on(s, onTerminate);

// Vite 7.3's close does not stop the optimizer from writing. A dependency scan
// still running starts its esbuild run after close has looked for one to
// cancel, and esbuild's cancel can resolve before an in-flight rebuild writes
// its output; either one recreates deps_temp_* in a cache already removed. So
// close waits for the scan, then for every dependency it found to be committed.
// The cap keeps an optimizer that never finishes from turning a test's own
// failure into a timeout; the exit handler removes whatever it writes later.
const OPTIMIZER_SETTLE_MS = 30_000;
async function optimizerSettled(server: ViteDevServer): Promise<void> {
	const optimizers = Object.values(server.environments).flatMap((env) => env.depsOptimizer ?? []);
	const settled = (async () => {
		await Promise.allSettled(optimizers.map((o) => o.scanProcessing));
		await Promise.allSettled(
			optimizers.flatMap((o) => Object.values(o.metadata.discovered).map((dep) => dep.processing))
		);
	})();
	let timer: NodeJS.Timeout | undefined;
	await Promise.race([
		settled,
		new Promise((done) => (timer = setTimeout(done, OPTIMIZER_SETTLE_MS)))
	]);
	clearTimeout(timer);
}

/**
 * A middleware-mode Vite server with a dependency cache of its own. Its
 * `close` shuts the server down and then removes that cache, even when
 * shutting down throws.
 */
export async function startViteServer(options: TestViteOptions = {}): Promise<ViteDevServer> {
	const cacheDir = await mkdtemp(join(tmpdir(), VITE_TEST_CACHE_PREFIX));
	live.add(cacheDir);
	const remove = () => rm(cacheDir, { recursive: true, force: true, maxRetries: 5 });
	let server: ViteDevServer;
	try {
		server = await createServer({
			...options,
			server: { middlewareMode: true, ...options.server },
			cacheDir
		});
	} catch (err) {
		await remove();
		throw err;
	}
	const close = server.close.bind(server);
	server.close = async () => {
		try {
			await optimizerSettled(server);
			await close();
		} finally {
			await remove();
		}
	};
	return server;
}

/** Runs `body` against a fresh server and closes it, whether or not `body` throws. */
export async function withViteServer<T>(
	options: TestViteOptions,
	body: (server: ViteDevServer) => Promise<T>
): Promise<T> {
	const server = await startViteServer(options);
	try {
		return await body(server);
	} finally {
		await server.close();
	}
}
