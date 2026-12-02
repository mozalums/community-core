import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// docs/features.md is the reference for who may change a member's photo and
// what a removal leaves behind, so the statements a reader acts on are held here.
const features = readFileSync(new URL('../docs/features.md', import.meta.url), 'utf8');
const bullet = (name: string) => {
	const line = features.split('\n').find((l) => l.startsWith(`- **${name}**`));
	assert.ok(line, `docs/features.md has no "${name}" bullet`);
	return line;
};
const removal = () => {
	const para = features.split('\n').find((l) => l.startsWith('The deletion row also finishes the removal.'));
	assert.ok(para, 'docs/features.md has no removal paragraph');
	return para;
};

test('B40.5: docs/features.md says a photo belongs to the person and who may change it', () => {
	const avatars = bullet('Avatars');
	assert.match(avatars, /A photo belongs to the person, not to the group/);
	assert.match(avatars, /The person can replace or remove it, and so can a superadmin/);
	assert.match(avatars, /A group admin can only while no other group has a member row for that address, and is refused with `403`/);
	assert.match(avatars, /inside its own transaction/);
	assert.match(avatars, /`member\.avatar-replaced` or `member\.avatar-removed` audit row/);
});

test('B40.5: docs/features.md says a removal keeps the photo and sessions another group still uses', () => {
	const para = removal();
	assert.match(para, /belong to the person rather than to this membership/);
	assert.match(para, /the removal leaves both, the requester's current session included/);
	assert.match(para, /stays signed in for the others/);
	assert.doesNotMatch(para, /ends only the requester's current session/);
	assert.match(bullet('Profile editing'), /the last two only when no other group has the address/);
});
