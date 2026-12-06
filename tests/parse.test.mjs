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
