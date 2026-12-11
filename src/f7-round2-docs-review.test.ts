import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('F7 R7: place documentation covers the picker, storage, refresh and both backfill sources', () => {
  const skin = readFileSync('docs/skin.md','utf8').split('#### Places')[1]?.split('### Field filters')[0] ?? '';
  assert.match(skin,/options: places/);
  assert.match(skin,/derived/);
  assert.match(skin,/refuses[\s\S]*places[\s\S]*cities/);
  const features = readFileSync('docs/features.md','utf8').split('### Place picker')[1]?.split('\n### ')[0] ?? '';
  for (const text of ['member.place_id','city','country','Without JavaScript','saved as typed','Places: GeoNames']) {
    assert.ok(features.includes(text), `features.md is missing ${text}`);
  }
  const model = readFileSync('docs/data-model.md','utf8');
  for (const text of ['geo_place','geo_place_name','geo_snapshot','place_id']) {
    assert.ok(model.includes(text), `data-model.md is missing ${text}`);
  }
  const operations = readFileSync('docs/operations.md','utf8').split('## Place snapshot')[1]?.split('## Backups')[0] ?? '';
  for (const text of ['pnpm geo:snapshot','loadGeoSnapshot','migration','--apply','--other-field','Other place','town','ambiguous','unmatched','location.backfill']) {
    assert.ok(operations.includes(text), `operations.md is missing ${text}`);
  }
  assert.doesNotMatch(operations,/writes only `member\.place_id`/);
});
