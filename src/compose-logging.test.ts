import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';

const compose = parse(readFileSync('docker-compose.yml', 'utf8'), { merge: true }) as {
	services: Record<string, { logging?: { driver?: string; options?: Record<string, string> } }>;
};

for (const name of ['lorem-host', 'postgres', 'redis']) {
	test(`${name} logs to journald under the community- tag the host's rsyslog rule drops`, () => {
		const logging = compose.services[name]?.logging;
		assert.equal(logging?.driver, 'journald');
		assert.match(logging?.options?.tag ?? '', /^community-/);
	});
}

// A tag is a pointer its publisher can move; the digest is the image. The tag
// stays beside it so a reader can tell what the digest is meant to be.
const DIGEST_PINNED = /^[^\s@]+:[^\s@]+@sha256:[0-9a-f]{64}$/;

function composeImages(path: string): string[] {
	const file = parse(readFileSync(path, 'utf8'), { merge: true }) as {
		services: Record<string, { image?: string }>;
	};
	return Object.values(file.services).flatMap((s) => (s.image ? [s.image] : []));
}

// Every FROM that pulls from a registry: `scratch` pulls nothing, and a FROM
// naming an earlier stage reuses that stage.
function dockerfileImages(path: string): string[] {
	const stages = new Set<string>(['scratch']);
	const images: string[] = [];
	for (const [, ref, stage] of readFileSync(path, 'utf8').matchAll(
		/^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?\s*$/gim
	)) {
		if (!stages.has(ref.toLowerCase())) images.push(ref);
		if (stage) stages.add(stage.toLowerCase());
	}
	return images;
}

test('E55 R5: the digest check refuses an image reference with no digest', () => {
	assert.doesNotMatch('postgres:17.4-alpine', DIGEST_PINNED);
	assert.doesNotMatch(`postgres@sha256:${'0'.repeat(64)}`, DIGEST_PINNED);
	assert.match(`postgres:17.4-alpine@sha256:${'0'.repeat(64)}`, DIGEST_PINNED);
});

for (const [path, images] of [
	['docker-compose.yml', composeImages('docker-compose.yml')],
	['docker-compose.dev.yml', composeImages('docker-compose.dev.yml')],
	['Dockerfile', dockerfileImages('Dockerfile')]
] as const) {
	test(`E55 R5: every image ${path} pulls is pinned name:tag@sha256`, () => {
		assert.ok(images.length > 0, `${path} names no image where this looks`);
		for (const image of images) assert.match(image, DIGEST_PINNED, `${path}: ${image}`);
	});
}
