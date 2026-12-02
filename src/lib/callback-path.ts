// Post-sign-in destination policy. Lives apart from magic-link.ts because that
// module imports `$app/environment`, which the test runner cannot resolve — and
// these three are the parts with rules worth pinning.
//
// Universal, not under $lib/server: the group landing page validates `?next=`
// in the browser, and SvelteKit refuses a $lib/server import there. Keep it free
// of $env, $app and node: imports, or that page stops building.

// Where a member lands when no origin was captured, or when the one offered was
// rejected below.
export const DEFAULT_DEST = '/members';

const PLACEHOLDER_ORIGIN = 'https://callback.invalid';
const RECHECK_ORIGIN = 'https://recheck.invalid';

// The decision belongs to the WHATWG parser, because that is what the browser
// runs on the Location header: it strips tab, CR and LF and reads `\` as `/`, so
// `/\t/evil.example` is `//evil.example` to it. A string-prefix check answers a
// different question and every parser quirk is a new way past it.
// The leading slash stays required: a relative value resolves against the
// current page in a browser, not against the placeholder.
//
// Approving the resolved URL is not enough, because the header carries only its
// path, and dropping the origin can change how that path parses: `/a/..//x`
// resolves to the path `//x`, which a browser reads as the host `x`. Against the
// placeholder alone `//callback.invalid//x` would look same-origin too. So the
// returned string is resolved again against a second, different origin and must
// come back unchanged: only an origin-relative path is a fixed point under both.
export function safeLocalPath(cb: string | null | undefined, fallback = DEFAULT_DEST): string {
	if (!cb || typeof cb !== 'string' || !cb.startsWith('/')) return fallback;
	const dest = pathOn(cb, PLACEHOLDER_ORIGIN);
	if (dest === null || pathOn(dest, RECHECK_ORIGIN) !== dest) return fallback;
	return dest;
}

function pathOn(ref: string, origin: string): string | null {
	let resolved: URL;
	try {
		resolved = new URL(ref, origin);
	} catch {
		return null;
	}
	if (resolved.origin !== origin) return null;
	return `${resolved.pathname}${resolved.search}${resolved.hash}`;
}

// The destination is a visitor-supplied path, so its query string is
// visitor-supplied too and a live magic-link token is a legal thing to put
// there. Only the pathname answers the question the log line exists to answer —
// did this member land on the default page or deep-link — so only the pathname
// is emitted. The base is a placeholder: `safeLocalPath` has already guaranteed
// a leading slash, so nothing of it survives into the result.
export function destForLog(dest: string): string {
	return new URL(dest, 'https://callback.invalid').pathname;
}
