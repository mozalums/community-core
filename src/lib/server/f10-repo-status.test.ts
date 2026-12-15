import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

type Caller = { id: string; subject: string; email: string; name: string; image: string };
const moderator: Caller = {
  id: 'moderator', subject: 'email:mod@example.org', email: 'mod@example.org',
  name: 'Moderator', image: ''
};
const group = { id: '00000000-0000-4000-8000-000000000001', slug: 'example', name: 'Example', status: 'active' };
mock.module('$lib/server/admin', { namedExports: { isAdmin: () => false } });
mock.module('$lib/server/postgres', { namedExports: {
  query: async (sql: string) => {
    if (sql.includes('FROM "group"')) return { rows: [group] };
    if (sql.includes('SELECT role FROM group_admin')) return { rows: [{ role: 'moderator' }] };
    if (sql.includes('SELECT 1 AS one FROM group_admin')) {
      return { rows: sql.includes("role = 'admin'") ? [] : [{ one: 1 }] };
    }
    assert.fail(`Unexpected query: ${sql}`);
  }
} });
mock.module('$lib/server/audit', { namedExports: { actorOf: () => ({}) } });
mock.module('$lib/server/members', { namedExports: { resolveMember: async () => ({ member: null }) } });
const forbidden = () => assert.fail('A refused moderator reached repo access');
mock.module('$lib/server/repo-access', { namedExports: {
  REPO_ACCESS: { group: group.slug, repo: 'example/repo', permission: 'pull' },
  failureAction: forbidden, repoAccessOverview: forbidden, syncRepoAccess: forbidden
} });
mock.module('$lib/server/repo-access-requests', { namedExports: {
  approveAccess: forbidden, blockGithub: forbidden, denyAccess: forbidden,
  removeAccess: forbidden, repoAccessAdminView: forbidden, setMode: forbidden, unblockGithub: forbidden
} });
const route = await import(pathToFileURL(resolve('src/routes/group/[slug]/admin/repo-access/+page.server.ts')).href);
for (const action of ['approve', 'deny', 'remove', 'mode', 'block', 'unblock']) {
  test(`F10 R4: moderator POST repo-access ?/${action} returns 403`, async () => {
    const url = new URL(`https://example.org/group/example/admin/repo-access?/${action}`);
    await assert.rejects(() => route.actions[action]({
      params: { slug: group.slug }, locals: { user: moderator }, url,
      request: new Request(url, { method: 'POST', body: new FormData() })
    }), { status: 403 });
  });
}
