import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { get_encoding } from '@dqbd/tiktoken';
import { createSession, executeQuery, DEFAULT_SETTINGS, validateSettings, markerFor } from './core.js';

const encoder = get_encoding('cl100k_base');
const count = text => encoder.encode(text, [], []).length;
after(() => encoder.free());
const doc = (id, content = `Unique evidence for person ${id}.`, extra = {}) => ({
    id, title: `Person ${id}`, aliases: [`Alias ${id}`], status: 'active', type: 'character',
    contextMode: 'auto', relativePath: `characters/${id}.md`, content, ...extra,
});
function session(documents, settings = {}, messages = []) {
    const value = createSession({ turn: 'turn123', key: 'key', scope: { chatId: 'chat-a' },
        documents, messages, settings: { ...DEFAULT_SETTINGS, ...settings } }, count);
    if (value.catalog) value.status = 'active';
    return value;
}
const run = (value, query, callId = `call-${value.calls}`) => executeQuery(value, { turn: value.turn, query }, count, { callId });

test('catalogue supplies titles, aliases and request token without document bodies', () => {
    const value = session([doc('a', 'secret evidence not in the title')]);
    assert.ok(value.catalog.includes('Person a'));
    assert.ok(value.catalog.includes('Alias a'));
    assert.ok(value.catalog.includes(markerFor(value.turn)));
    assert.ok(!value.catalog.includes('secret evidence'));
    const result = JSON.parse(run(value, 'Alias a'));
    assert.equal(result.documents[0].content, 'secret evidence not in the title');
    assert.equal(result.documents[0].title, 'Person a');
});

test('existing partial source markers and identical copies are never returned again', () => {
    const value = session([
        doc('a', 'Whole document A, more than its excerpt.'),
        doc('copy', 'Whole document A, more than its excerpt.'),
        doc('b', 'Another body.'),
    ], {}, [{ content: '[source "narrative-memory:wiki:characters/a.md"] Whole document A' }]);
    const result = JSON.parse(run(value, '#1 #2 #3'));
    assert.deepEqual(result.documents.map(item => item.title), ['Person b']);
    assert.equal(value.selected.size, 1);
    assert.ok(!value.catalog.includes('Person a'));
    assert.equal(result.skipped.length, 2);
});

test('deduplicates complete unmarked bodies, aliases, and repeated reads', () => {
    const value = session([doc('a'), doc('b'), doc('c', 'Unique evidence for person b.')], {}, [{ content: 'Unique evidence for person a.' }]);
    assert.deepEqual(JSON.parse(run(value, 'Person a')).documents, []);
    const first = JSON.parse(run(value, 'Alias b'));
    assert.deepEqual(first.documents.map(item => item.title), ['Person b']);
    const again = JSON.parse(run(value, '#2 #3'));
    assert.deepEqual(again.documents, []);
    assert.equal(value.selected.size, 1);
});

test('returned source markers prevent reinjection on a later request', () => {
    const docs = [doc('a')];
    const first = JSON.parse(run(session(docs), '#1')).documents[0];
    const next = session(docs, {}, [{ content: first.source + '\n' + first.content }]);
    assert.deepEqual(JSON.parse(run(next, '#1')).documents, []);
});

test('default 16-document limit is cumulative across calls, not per call', () => {
    const value = session(Array.from({ length: 20 }, (_, index) => doc(String(index + 1))));
    assert.equal(JSON.parse(run(value, '#1 #2 #3 #4 #5 #6 #7 #8 #9 #10')).documents.length, 10);
    const next = JSON.parse(run(value, 'Person'));
    assert.equal(next.documents.length, 6);
    assert.equal(next.stop, true);
    assert.equal(value.selected.size, 16);
    assert.equal(run(value, '#20'), '');
});

test('configured calls include empty and invalid searches, stop after three by default', () => {
    const value = session([doc('a')]);
    assert.equal(JSON.parse(run(value, 'not found')).status, 'no-new-documents');
    assert.equal(JSON.parse(run(value, '')).status, 'invalid-query');
    assert.equal(JSON.parse(run(value, '#1')).stop, true);
    const used = value.tokens;
    assert.equal(run(value, '#1'), '');
    assert.equal(value.calls, 3);
    assert.equal(value.tokens, used);
});

test('parallel tool requests cannot overrun the call or document limits', async () => {
    const value = session([doc('a'), doc('b'), doc('c')], { maxDocuments: 2, maxCalls: 2 });
    const results = await Promise.all(['#1', '#2', '#3', '#1'].map(async (query, index) => run(value, query, `parallel-${index}`)));
    assert.equal(results.filter(Boolean).length, 2);
    assert.equal(value.calls, 2);
    assert.equal(value.selected.size, 2);
});

test('default 30000-token cap includes catalogue, schema and JSON output; oversized documents are marked partial', () => {
    const value = createSession({ turn: 'large', key: 'large', scope: { chatId: 'a' },
        documents: [doc('huge', 'Evidence 한국어 emoji 😀 <|endoftext|> '.repeat(4500))],
        messages: [], settings: DEFAULT_SETTINGS, schemaTokens: 200 }, count);
    value.status = 'active';
    const initial = value.tokens;
    const text = run(value, 'Evidence');
    const result = JSON.parse(text);
    assert.equal(result.documents[0].partial, true);
    assert.ok(result.documents[0].content.length < value.entries[0].content.length);
    assert.equal(value.tokens, initial + count(text));
    assert.ok(value.tokens <= 30000);
    assert.ok(value.tokens > 29000);
    assert.ok(!result.documents[0].content.includes('\uFFFD'));
});

test('limits are configurable and frozen in each request', () => {
    const settings = { ...DEFAULT_SETTINGS, maxTokens: 4000, maxDocuments: 1, maxCalls: 1 };
    const value = session([doc('a'), doc('b')], settings);
    settings.maxDocuments = 100;
    const result = JSON.parse(run(value, 'Person'));
    assert.equal(result.documents.length, 1);
    assert.equal(value.limits.maxDocuments, 1);
    assert.equal(value.limits.maxCalls, 1);
    assert.ok(value.tokens <= 4000);
    assert.equal(run(value, '#2'), '');
    assert.throws(() => validateSettings({ maxTokens: 0 }));
    assert.throws(() => validateSettings({ maxDocuments: 1.5 }));
    assert.throws(() => validateSettings({ maxCalls: NaN }));
});

test('catalogue truncation does not hide uncatalogued documents from keyword search', () => {
    const docs = Array.from({ length: 90 }, (_, index) => doc(String(index), `Evidence ${index}`, {
        title: `${'A very lengthy title '.repeat(8)} ${index}`, aliases: [`unique-alias-${index}`],
    }));
    const value = session(docs, { maxTokens: 4000 });
    assert.ok(value.catalogDocuments < docs.length);
    assert.ok(!value.catalog.includes('unique-alias-89'));
    const result = JSON.parse(run(value, 'unique-alias-89'));
    assert.equal(result.documents[0].content, 'Evidence 89');
    assert.ok(value.tokens <= 4000);
});

test('never/superseded/retracted documents cannot leak through title or full text search', () => {
    const value = session([
        doc('a', 'forbidden alpha', { contextMode: 'never' }),
        doc('b', 'forbidden beta', { status: 'superseded' }),
        doc('c', 'forbidden gamma', { status: 'retracted' }),
        doc('d', 'safe'),
    ]);
    assert.equal(value.entries.length, 1);
    assert.deepEqual(JSON.parse(run(value, 'forbidden')).documents, []);
});

test('wrong turn, expired requests and cancelled tools reveal nothing and consume no quota', () => {
    const value = session([doc('a')]);
    assert.equal(executeQuery(value, { turn: 'other', query: '#1' }, count), '');
    const abort = new AbortController(); abort.abort();
    assert.equal(executeQuery(value, { turn: value.turn, query: '#1' }, count, { signal: abort.signal }), '');
    value.status = 'completed';
    assert.equal(run(value, '#1'), '');
    assert.equal(value.calls, 0);
});

test('replayed deliveries keep the original response without consuming another allowance', () => {
    const value = session([doc('a')]);
    const first = run(value, '#1', 'delivery-a');
    assert.equal(run(value, '#1', 'delivery-a'), first);
    assert.equal(run(value, '#2', 'delivery-a'), '');
    assert.equal(value.calls, 1);
    assert.deepEqual(JSON.parse(run(value, '#1', 'delivery-b')).documents, []);
});

test('too-small token allowance creates no catalogue instead of exceeding the cap', () => {
    const value = session([doc('a')], { maxTokens: 1 });
    assert.equal(value.status, 'budget-too-small');
    assert.equal(value.catalog, '');
    assert.equal(value.tokens, 0);
    assert.equal(run(value, '#1'), '');
});

test('configured limits can exceed the initial defaults without retaining hidden 16-document or 3-call caps', () => {
    const value = session(Array.from({ length: 20 }, (_, index) => doc(String(index))), {
        maxTokens: 40000, maxDocuments: 20, maxCalls: 4,
    });
    for (const query of ['missing-one', 'missing-two', 'missing-three']) run(value, query);
    const fourth = JSON.parse(run(value, 'Person'));
    assert.equal(fourth.documents.length, 20);
    assert.equal(value.calls, 4);
    assert.equal(value.selected.size, 20);
    assert.ok(value.tokens <= 40000);
});

test('an alias on an identical copy resolves to one canonical body, not an unrelated document', () => {
    const value = session([doc('a', 'Same evidence.'), doc('b', 'Same evidence.', { aliases: ['Other spelling'] }), doc('c')]);
    const result = JSON.parse(run(value, 'Other spelling'));
    assert.deepEqual(result.documents.map(item => item.title), ['Person a']);
    assert.equal(value.selected.size, 1);
});
