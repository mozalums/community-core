import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { PLACES_FIELDS, fieldSchemaWith } from '../field-schema-fake';

mock.module('$lib/server/field-schema', {
  namedExports: fieldSchemaWith(PLACES_FIELDS.map(f => f.options ? { ...f, visibility: 'private' as const } : f))
});
const { updateMemberIn, SELECT_FOR_UPDATE_SQL } = await import('../member-write-core');
const { AUDIT_INSERT_SQL } = await import('../audit-core');

test('review BRANCH-REGRESSION: private places do not leak their ids into redacted audit events', async () => {
  const audits: unknown[][] = [];
  const client = { query: async (sql: string, values: unknown[] = []) => {
    if (sql === AUDIT_INSERT_SQL) audits.push(values);
    return { rows: sql === SELECT_FOR_UPDATE_SQL ? [{
      email: 'ada@example.org', ident_subject: 'email:ada@example.org', name: 'Ada', city: 'Paris',
      data: { fullName: 'Ada' }, private_data: { town: 'Paris', land: 'France' }, place_id: 2988507
    }] : [], rowCount: 1 };
  }};
  await updateMemberIn(client as never, {
    group: {id:'g',slug:'example'}, memberId:'m', actor: {actorSubject:'email:ada@example.org',actorEmail:'ada@example.org'},
    authority: {admin:false}, writer:'form', recordPrivateValues:false,
    patch:{town:'Toronto',land:'Canada'}, placeId:6167865
  });
  assert.equal(audits.length,1);
  assert.doesNotMatch(JSON.stringify(audits[0]), /2988507|6167865|Paris|Toronto|France|Canada/);
});
