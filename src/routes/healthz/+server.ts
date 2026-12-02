import type { RequestHandler } from './$types';

// The body names the commit the image was built from, so a promotion can prove
// dev runs the commit it is about to put on production. A build with no stamp
// answers a bare `ok`. `process.env` on the terms the group layout reads it.
export const GET: RequestHandler = () => {
	const sha = (process.env.LOREM_BUILD_SHA || '').trim().replace(/^unknown$/, '');
	return new Response(sha ? `ok ${sha}` : 'ok', {
		status: 200,
		headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }
	});
};
