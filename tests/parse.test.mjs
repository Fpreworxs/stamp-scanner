// Unit test for robust LLM JSON parsing: node tests/parse.test.mjs
import assert from 'node:assert';
globalThis.document = { querySelector: () => ({}) };
const { parseJsonLoose, normalizeResult } = await import('../js/llm.js');
assert.equal(parseJsonLoose('```json\n{"a":1}\n```').a, 1);
assert.equal(parseJsonLoose('Sure! Here: {"a":{"b":"}"},"c":2} thanks').c, 2);
const n = normalizeResult({ value_eur_low: '€50', value_eur_high: 20, condition: { state: 'used', faults: 'none' }, confidence: 7 });
assert.deepEqual([n.value_eur_low, n.value_eur_high, n.confidence], [20, 50, 1]);
assert.ok(n.condition.startsWith('used'));
console.log('parse tests passed');

/* ---- batch parsing ---- */
{
  const { parseBatchResponse, parseJsonAny, batchPrompt, BATCH_SCHEMA } = await import('../js/llm.js');
  const item = (i, extra = {}) => ({ index: i, is_stamp: true, country: 'Sardinia', year: 1850 + i, value_eur_low: i, value_eur_high: i * 2, confidence: 0.8, reasoning: 'r', ...extra });
  const years = (r) => r.map((x) => (x ? Number(x.year) : null));
  // bare array
  assert.deepEqual(years(parseBatchResponse(JSON.stringify([item(1), item(2), item(3)]), 3)), [1851, 1852, 1853]);
  // wrapped objects
  assert.deepEqual(years(parseBatchResponse(JSON.stringify({ stamps: [item(1), item(2)] }), 2)), [1851, 1852]);
  assert.deepEqual(years(parseBatchResponse(JSON.stringify({ results: [item(1), item(2)] }), 2)), [1851, 1852]);
  // mapped by index, not by position (out of order); missing index -> null
  assert.deepEqual(years(parseBatchResponse(JSON.stringify([item(3), item(1)]), 3)), [1851, null, 1853]);
  // out-of-range / duplicate indices are ignored (first wins)
  assert.deepEqual(years(parseBatchResponse(JSON.stringify([item(1), item(1, { year: 1999 }), item(9), item(0)]), 2)), [1851, null]);
  // no index anywhere -> positional
  assert.deepEqual(years(parseBatchResponse(JSON.stringify([{ is_stamp: true, year: 1 }, { is_stamp: true, year: 2 }]), 2)), [1, 2]);
  // malformed items -> null, valid neighbours survive
  assert.deepEqual(years(parseBatchResponse(JSON.stringify([item(1), 'junk', null, { index: 3 }, item(4)]), 4)), [1851, null, null, 1854]);
  // is_stamp false is a valid answer
  assert.equal(parseBatchResponse(JSON.stringify([item(1, { is_stamp: false })]), 1)[0].is_stamp, false);
  // code fences + chatter around the array
  assert.deepEqual(years(parseBatchResponse('Here you go:\n```json\n' + JSON.stringify([item(1), item(2)]) + '\n```\nDone [ok]', 2)), [1851, 1852]);
  // garbage / empty / truncated -> all null, never throws
  for (const bad of ['', 'nope', '[{"index":1,', null, undefined, '{}', '[]']) assert.deepEqual(parseBatchResponse(bad, 2), [null, null]);
  // normalisation applied (value swap, condition string)
  const n = parseBatchResponse(JSON.stringify([item(1, { value_eur_low: 50, value_eur_high: 20, condition: { state: 'used' } })]), 1)[0];
  assert.deepEqual([n.value_eur_low, n.value_eur_high], [20, 50]); assert.ok(n.condition.startsWith('used'));
  assert.deepEqual(parseJsonAny('x [1,[2]] y'), [1, [2]]);
  // prompt + schema shape
  assert.ok(batchPrompt(7).includes('"Stamp #7"') && batchPrompt(7).includes('"index"') && !batchPrompt(7).includes('The image is a photo crop') && batchPrompt(7).includes('JSON array'));
  assert.equal(BATCH_SCHEMA.type, 'ARRAY'); assert.deepEqual(BATCH_SCHEMA.items.required, ['index', 'is_stamp', 'confidence', 'reasoning']);
  assert.equal(BATCH_SCHEMA.items.properties.country.nullable, true);
}
console.log('batch parse tests passed');
