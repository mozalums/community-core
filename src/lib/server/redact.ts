import { createHmac, randomBytes } from 'node:crypto';

const STACK_MAX = 2000;
const REDACT_DEPTH_MAX = 6;

export function normalizeKey(key: string): string {
	return key.replace(/[_-]/g, '').toLowerCase();
}

// The first pass. Context keys whose values are credentials (anything a holder
// can present to gain access with no second factor), plus member addresses,
// which present nothing and are still the fact this directory exists to
// protect. redactText then catches any address the list misses. Redaction
// lives here rather than at the call sites because the call site that leaks is
// always the one written next, by someone debugging the very subsystem that owns
// the secret. The logger and the audit trail both import this one set, so a key
// added for either sink is covered in the other.
//
// Written in the form the code uses; matched with `_`/`-` stripped and case
// folded, so `sessionId`, `session_id` and `SESSION-ID` are one entry.
export const DENIED_KEYS = new Set(
	[
		'sessionId',
		'sid',
		'community_session',
		// The session cookie's name before it became SESSION_COOKIE_NAME. Browsers
		// that signed in under it still send it.
		'_lorem_s',
		'cookie',
		'authorization',
		'token',
		'magicToken',
		'accessToken',
		'idToken',
		'refreshToken',
		'MAILGUN_PRIVATE',
		'mailgunKey',
		'apiKey',
		'secret',
		// Normalisation strips `_`/`-` but does not split words, so a prefixed key
		// is its own entry: `SMTP_PASSWORD` folds to `smtppassword`, which the bare
		// `password` entry does not cover.
		'password',
		'SMTP_PASSWORD',
		'GOOGLE_SA_KEY',
		'GOOGLE_SA_PRIVATE_KEY',
		'privateKey',
		// Two of the sites that log an address sit on the sign-in path, so a
		// plaintext stream reconstructs the roster and who signed in when. The
		// digest keeps the property the field was there for: following one person
		// across events. `email.ts` spells the same value three other ways, and
		// folding does not split words, so each spelling is its own entry.
		'email',
		'toEmail',
		'fromEmail',
		'requesterEmail',
		// The session subject is `email:<addr>` (magic-link.ts), so it is an address
		// wearing another name and `auth.session.loaded` was writing it in clear.
		// Its digest covers a different string than the bare address, so the two
		// never match for one person; correlate within a field, not across them.
		// `email.ts` also calls a mail subject line `subject`. Nothing logs one
		// today, and over-redacting one if something ever does is the harmless
		// direction for this list to be wrong in.
		'subject'
	].map(normalizeKey)
);

// For a key whose name is configuration rather than code: session-store.ts
// registers whatever SESSION_COOKIE_NAME resolved to.
export function denyKey(key: string): void {
	DENIED_KEYS.add(normalizeKey(key));
}

// A digest of the credential, never the credential. The retained 48 bits are
// far short of the 122 in a session UUID or the 256 in a magic-link token, so
// nothing here reconstructs a value `getSession` accepts, and the digest itself
// is not a key Redis holds. Keyed, because an address is guessable where a
// token is not: an unkeyed hash of every roster address is a lookup table for
// the whole log. The key comes from the deployment so a digest still follows
// one person across container restarts; unset, a per-process key keeps the
// digest irreversible and gives up only that cross-restart correlation.
const PROCESS_KEY = randomBytes(32);

function digestKey(): string | Buffer {
	return process.env.LOG_DIGEST_KEY || PROCESS_KEY;
}

export function digest(value: unknown): string {
	const raw = typeof value === 'string' ? value : JSON.stringify(value);
	const mac = createHmac('sha256', digestKey()).update(String(raw)).digest('hex');
	return `sha256:${mac.slice(0, 12)}`;
}

// The key list cannot name a key nobody has written yet, and an error message
// has no key at all ("550 rejected bob@x"), so every string is also searched
// for addresses, in the syntax RFC 5322 and RFC 6531 give them: a dot-atom
// local part (non-ASCII allowed) or a quoted one, then a hostname or an
// address literal in brackets. The match must be the whole address, because a
// digest of a fragment leaves the rest in clear and never equals the digest
// the key pass gives the same address, so no part of it is length-capped.
//
// A scanner rather than one regex, because a backtracking engine tries a
// quoted local part at every `"`, and each escaped quote is a `"` whose
// attempt runs to the same closing quote as the one before it: quadratic in a
// string of `\"` pairs. Here every code unit is visited a bounded number of
// times. A dot-atom may only start where a run of local-part characters
// starts; a quoted part's closing quote depends only on where its content
// starts, so one right-to-left pass answers it for every opening quote; and a
// domain is matched once per `@`, however many openers lead to it. Matches are
// taken leftmost first, quoted before dot-atom, as the regex alternation was.
const LOCAL = String.raw`[A-Za-z0-9.!#$%&'*+/=?^_\x60{|}~\-]|[^\x00-\x7F\s]`;
const LOCAL_UNIT = new RegExp(String.raw`^(?:${LOCAL})$`, 'u');
const LOCAL_RUN = new RegExp(String.raw`(?:${LOCAL})+`, 'uy');
const DOMAIN = /\[[^[\]\\\s]+\]|[\p{L}\p{N}\p{M}.-]+/uy;
const LINE_END = new Set(['\n', '\r', ' ', ' ']);

// closes[p] is the index of the quote that ends a quoted local part whose
// content starts at p, or -1 where none can.
function quoteCloses(text: string): Int32Array {
	const closes = new Int32Array(text.length + 2).fill(-1);
	for (let p = text.length - 1; p >= 0; p--) {
		const c = text[p];
		if (c === '"') closes[p] = p;
		else if (c === '\\') closes[p] = p + 1 < text.length && !LINE_END.has(text[p + 1]) ? closes[p + 2] : -1;
		else if (c !== '\r' && c !== '\n') closes[p] = closes[p + 1];
	}
	return closes;
}

function addressEnd(
	text: string,
	p: number,
	closes: Int32Array | null,
	domains: Map<number, number>
): number {
	const domainEnd = (at: number): number => {
		if (text[at] !== '@') return -1;
		let end = domains.get(at);
		if (end === undefined) {
			DOMAIN.lastIndex = at + 1;
			end = DOMAIN.test(text) ? DOMAIN.lastIndex : -1;
			domains.set(at, end);
		}
		return end;
	};
	if (closes && text[p] === '"') {
		const close = closes[p + 1];
		const end = close < 0 ? -1 : domainEnd(close + 1);
		if (end >= 0) return end;
	}
	if (LOCAL_UNIT.test(text[p]) && (p === 0 || !LOCAL_UNIT.test(text[p - 1]))) {
		LOCAL_RUN.lastIndex = p;
		if (LOCAL_RUN.test(text)) return domainEnd(LOCAL_RUN.lastIndex);
	}
	return -1;
}

// A hostname match is greedy, so it can carry the full stop that ends a
// sentence. The final label must hold a letter, so a version pin in a stack
// frame (`kit@2.49.2`) is left readable. `'` is legal in a local part, but an
// address wrapped in single quotes ("rejected 'bob@x'") is far more common than
// one that starts with one, and only the unwrapped reading matches the key pass.
function digestAddress(match: string, offset: number, text: string): string {
	const end = offset + match.length;
	if (match.endsWith(']')) return quoted(match, text[end]);
	const address = match.slice(0, trailingPunctuation(match));
	const tld = address.slice(address.lastIndexOf('@') + 1).split('.').pop() ?? '';
	if (!/\p{L}/u.test(tld)) return match;
	return quoted(address, text[offset + address.length]) + match.slice(address.length);
}

// A backward walk rather than /[.-]+$/, which a backtracking engine retries
// from every `.` or `-` in a long internal run: quadratic in the match.
function trailingPunctuation(match: string): number {
	let end = match.length;
	while (end > 0 && (match[end - 1] === '.' || match[end - 1] === '-')) end--;
	return end;
}

function quoted(address: string, next: string | undefined): string {
	return address.startsWith("'") && next === "'" ? "'" + digest(address.slice(1)) : digest(address);
}

export function redactText(text: string): string {
	if (!text.includes('@')) return text;
	const closes = text.includes('"') ? quoteCloses(text) : null;
	const domains = new Map<number, number>();
	let out = '';
	let last = 0;
	for (let p = 0; p < text.length; ) {
		const end = addressEnd(text, p, closes, domains);
		if (end < 0) {
			p++;
			continue;
		}
		out += text.slice(last, p) + digestAddress(text.slice(p, end), p, text);
		last = p = end;
	}
	return out + text.slice(last);
}

// `seen` tracks the current path, not every object visited, so a value repeated
// across siblings still renders — only a genuine cycle becomes '[circular]'.
export function redactValue(
	key: string,
	value: unknown,
	depth: number,
	seen: Set<object>
): unknown {
	if (value != null && DENIED_KEYS.has(normalizeKey(key))) return digest(value);
	// Each read once and coerced, because a getter may answer a second read
	// differently, and a non-string can carry its own slice.
	if (value instanceof Error) {
		const message: unknown = value.message;
		const stack: unknown = value.stack;
		return {
			message: redactText(String(message)),
			stack: stack === undefined ? undefined : redactText(String(stack)).slice(0, STACK_MAX)
		};
	}
	if (typeof value === 'string') return redactText(value);
	// The output is data and nothing else. A function left in it is a toJSON
	// hook JSON.stringify would run after the scan, free to hand back the very
	// value just redacted, so hooks run here and their result is scanned.
	if (typeof value === 'function') return undefined;
	if (value === null || typeof value !== 'object') return value;
	if (seen.has(value)) return '[circular]';
	if (depth >= REDACT_DEPTH_MAX) return '[truncated]';
	const toJSON = (value as { toJSON?: unknown }).toJSON;
	if (typeof toJSON === 'function') {
		let resolved: unknown;
		try {
			resolved = toJSON.call(value, key);
		} catch {
			return '[unserializable]';
		}
		if (resolved !== value) {
			seen.add(value);
			const out = redactValue(key, resolved, depth + 1, seen);
			seen.delete(value);
			return out;
		}
	}

	// Built here, element by element, rather than by value.map, which is the
	// input's to override and whose species constructor is the input's to pick:
	// either can return raw elements, or an array whose own toJSON
	// JSON.stringify runs after the scan.
	seen.add(value);
	let out: unknown;
	if (Array.isArray(value)) {
		const items: unknown[] = [];
		const length = value.length;
		for (let i = 0; i < length; i++) items[i] = redactValue(String(i), value[i], depth + 1, seen);
		out = items;
	} else {
		out = Object.fromEntries(
			Object.entries(value as Record<string, unknown>).map(([k, v]) => [
				k,
				redactValue(k, v, depth + 1, seen)
			])
		);
	}
	seen.delete(value);
	return out;
}

// Redact every value of a context object, the way the logger flattens one.
export function redactRecord(ctx: Record<string, unknown>): Record<string, unknown> {
	const seen = new Set<object>();
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(ctx)) {
		out[k] = redactValue(k, v, 1, seen);
	}
	return out;
}
