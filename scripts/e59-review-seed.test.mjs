import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire, registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, mock, test } from 'node:test';

const require = createRequire(resolve('package.json'));
const pg = require('pg');
const file = p => pathToFileURL(resolve(p)).href;
const { personaAdminSubjects } = await import(file('src/lib/server/personas.ts'));
const schema = 'e59_review_' + randomBytes(4).toString('hex');
const url = new URL(process.env.AUDIT_TEST_DATABASE_URL);
const adminSubjects = personaAdminSubjects().join(',');
const pool = new pg.Pool({ connectionString: url.href, options: `-c search_path=${schema},public` });
let groupId;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '$env/dynamic/private') return {url: 'data:text/javascript,' + encodeURIComponent('export const env = ' + JSON.stringify({ADMIN_SUBJECTS:adminSubjects})), shortCircuit:true};
    return next(specifier, context);
  }
});
mock.module(file('src/lib/server/postgres.ts'), {namedExports:{query:(sql, values) => pool.query(sql, values)}});
const { isAdmin } = await import(file('src/lib/server/admin.ts'));
const { isGroupAdmin } = await import(file('src/lib/server/groups.ts'));

before(async () => {
  // Extensions land in the first schema on the path, so public is migrated
  // first: a private schema owning citext would drop it for every suite.
  const { migrate } = await import(file('src/lib/server/migrations.ts'));
  const shared = new pg.Pool({connectionString:url.href, max:1});
  await migrate(shared);
  await shared.end();
  const setup = new pg.Client({connectionString:url.href});
  await setup.connect();
  await setup.query(`CREATE SCHEMA ${schema}`);
  await setup.end();
  const seeded = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/seed.ts', '--personas'], {
    encoding:'utf8', env:{...process.env,
      POSTGRES_HOST:url.hostname, POSTGRES_PORT:url.port,
      POSTGRES_DATABASE:url.pathname.slice(1), POSTGRES_USER:url.username,
      POSTGRES_PASSWORD:url.password, POSTGRES_SSL:'false',
      PGOPTIONS:`-c search_path=${schema},public`, ADMIN_SUBJECTS:adminSubjects}
  });
  assert.equal(seeded.status, 0, seeded.stdout + seeded.stderr);
  groupId = (await pool.query('SELECT id FROM "group"')).rows[0].id;
});
after(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await pool.end();
});

test('R8: the real seed creates Test Admin and Test Member', async () => {
  const rows = (await pool.query("SELECT email::text, name FROM member WHERE email IN ('admin@example.test', 'member@example.test') ORDER BY email")).rows;
  assert.deepEqual(rows, [{email:'admin@example.test', name:'Test Admin'}, {email:'member@example.test', name:'Test Member'}]);
});

test('R8: seeded login accounts pass exactly the required admin checks', async () => {
  const grants = (await pool.query('SELECT ident_subject FROM group_admin WHERE group_id=$1 ORDER BY ident_subject',[groupId])).rows.map(r=>r.ident_subject);
  const actual = {
    grants,
    admin: {superadmin:isAdmin('email:admin@example.test'), groupAdmin:await isGroupAdmin(groupId, 'email:admin@example.test')},
    member: {superadmin:isAdmin('email:member@example.test'), groupAdmin:await isGroupAdmin(groupId, 'email:member@example.test')}
  };
  assert.deepEqual(actual, {
    grants:['email:admin@example.test'],
    admin:{superadmin:true, groupAdmin:true},
    member:{superadmin:false, groupAdmin:false}
  });
});
