import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { get_encoding } from '@dqbd/tiktoken';
import { createSession, executeQuery, DEFAULT_SETTINGS, validateSettings, markerFor, BardWikiError } from './core.js';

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
const rejects = (action, code) => assert.throws(action, error => error instanceof BardWikiError
    && error.code === code && error.message.length > 0);
const list = (value, offset, callId = `list-${value.calls}`) => executeQuery(value, {
    turn: value.turn, query: '*', ...(offset === undefined ? {} : { offset }),
}, count, { callId });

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
    rejects(() => run(value, '#20'), 'DOCUMENT_LIMIT');
});

test('configured calls include no-match searches, while invalid arguments do not consume successful quota', () => {
    const value = session([doc('a')]);
    assert.equal(JSON.parse(run(value, 'not found')).status, 'no-match');
    rejects(() => run(value, ''), 'INVALID_ARGUMENTS');
    assert.equal(JSON.parse(run(value, 'still missing')).status, 'no-match');
    assert.equal(JSON.parse(run(value, '#1')).stop, true);
    const used = value.tokens;
    rejects(() => run(value, '#1'), 'CALL_LIMIT');
    assert.equal(value.calls, 3);
    assert.equal(value.tokens, used);
});

test('parallel tool requests cannot overrun the call or document limits', async () => {
    const value = session([doc('a'), doc('b'), doc('c')], { maxDocuments: 2, maxCalls: 2 });
    const results = await Promise.allSettled(['#1', '#2', '#3', '#1'].map(async (query, index) => run(value, query, `parallel-${index}`)));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 2);
    assert.ok(results.filter(result => result.status === 'rejected')
        .every(result => result.reason instanceof BardWikiError && result.reason.code === 'CALL_LIMIT'));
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
    rejects(() => run(value, '#2'), 'CALL_LIMIT');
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

test('wrong turn, inactive requests and cancelled tools throw without revealing bodies or consuming quota', () => {
    const value = session([doc('a')]);
    const used = value.tokens;
    rejects(() => executeQuery(value, { turn: 'other', query: '#1' }, count), 'WRONG_TURN');
    const abort = new AbortController(); abort.abort();
    rejects(() => executeQuery(value, { turn: value.turn, query: '#1' }, count, { signal: abort.signal }), 'CANCELLED');
    for (const status of ['awaiting-capture', 'completed', 'disposed']) {
        value.status = status;
        rejects(() => run(value, '#1'), 'REQUEST_INACTIVE');
    }
    assert.equal(value.calls, 0);
    assert.equal(value.tokens, used);
    assert.equal(value.selected.size, 0);
});

test('replayed deliveries keep the original response without consuming another allowance', () => {
    const value = session([doc('a')]);
    const first = run(value, '#1', 'delivery-a');
    const used = value.tokens;
    assert.equal(run(value, '#1', 'delivery-a'), first);
    rejects(() => run(value, '#2', 'delivery-a'), 'REPLAY_CONFLICT');
    assert.equal(value.calls, 1);
    assert.equal(value.tokens, used);
    assert.equal(JSON.parse(run(value, '#1', 'delivery-b')).status, 'excluded');
});

test('too-small token allowance creates no catalogue instead of exceeding the cap', () => {
    const value = session([doc('a')], { maxTokens: 1 });
    assert.equal(value.status, 'budget-too-small');
    assert.equal(value.catalog, '');
    assert.equal(value.tokens, 0);
    rejects(() => run(value, '#1'), 'REQUEST_INACTIVE');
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

test('bounded catalogue can discover omitted titles by paged metadata, then read their stable number', () => {
    const docs = Array.from({ length: 90 }, (_, index) => doc(String(index), `Private body ${index}`, {
        title: `${'Lengthy metadata title '.repeat(8)} ${index}`, aliases: [`hidden-alias-${index}`],
    }));
    const value = session(docs, { maxTokens: 16000, maxCalls: 30 });
    assert.ok(value.catalogDocuments < docs.length);
    assert.ok(count(value.catalog) <= Math.min(6000, Math.floor(value.limits.maxTokens / 4)));
    assert.ok(!value.catalog.includes('hidden-alias-89'));
    let offset = value.catalogDocuments;
    const rows = [];
    do {
        const before = value.tokens;
        const text = list(value, offset);
        const page = JSON.parse(text);
        assert.equal(page.status, 'catalogue');
        assert.deepEqual(page.documents, []);
        assert.deepEqual(page.skipped, []);
        assert.equal(value.selected.size, 0);
        assert.equal(value.tokens, before + count(text));
        assert.equal(page.documentsLeft, value.limits.maxDocuments);
        assert.ok(!text.includes('Private body'));
        assert.ok(page.nextOffset === null || page.nextOffset > offset);
        rows.push(...page.catalogue);
        offset = page.nextOffset;
    } while (offset !== null);
    assert.deepEqual(rows.map(row => row.id),
        Array.from({ length: docs.length - value.catalogDocuments }, (_, index) => index + value.catalogDocuments + 1));
    const hidden = rows.find(row => row.aliases.includes('hidden-alias-89'));
    assert.ok(hidden);
    assert.equal(JSON.parse(run(value, `#${hidden.id}`)).documents[0].content, 'Private body 89');
    assert.ok(value.tokens <= value.limits.maxTokens);
});

test('listing offsets use stable eligible-snapshot positions across body reads and source exclusions', () => {
    const value = session([doc('a'), doc('b'), doc('copy', 'Unique evidence for person b.'), doc('c'), doc('d')], {
        maxCalls: 10,
    }, [{ content: '[source "narrative-memory:wiki:characters/a.md"] excerpt' }]);
    assert.deepEqual(JSON.parse(list(value)).catalogue.map(row => row.id), [2, 4, 5]);
    assert.equal(JSON.parse(run(value, '#2')).documents[0].title, 'Person b');
    const page = JSON.parse(list(value, 1));
    assert.deepEqual(page.catalogue.map(row => row.id), [4, 5]);
    assert.equal(page.availableDocuments, 2);
    assert.equal(page.nextOffset, null);
    assert.equal(value.selected.size, 1);
});

test('out-of-context body keywords are searchable without loading unrelated compiled context', () => {
    const value = session([doc('a', 'The hidden observatory houses a brass astrolabe.'), doc('b', 'Compiled nearby fact.')],
        {}, [{ content: '[source "narrative-memory:wiki:characters/b.md"] Compiled nearby' }]);
    const result = JSON.parse(run(value, 'astrolabe'));
    assert.equal(result.status, 'ok');
    assert.deepEqual(result.documents.map(document => document.id), [1]);
    assert.equal(result.documents[0].content, value.entries[0].content);
});

test('no-match and excluded results distinguish absent facts from provenance and repeated bodies', () => {
    const value = session([doc('a'), doc('b')], { maxCalls: 5 },
        [{ content: '[source "narrative-memory:wiki:characters/a.md"] excerpt' }]);
    const missing = JSON.parse(run(value, 'nonexistent'));
    assert.equal(missing.status, 'no-match');
    assert.deepEqual(missing.skipped, []);
    const present = JSON.parse(run(value, '#1'));
    assert.equal(present.status, 'excluded');
    assert.deepEqual(present.skipped, [{ id: 1, reason: 'already-in-prompt' }]);
    run(value, '#2');
    const repeated = JSON.parse(run(value, '#2'));
    assert.equal(repeated.status, 'excluded');
    assert.deepEqual(repeated.skipped, [{ id: 2, reason: 'already-returned' }]);
});

test('argument contract rejects missing strings, additional fields and offsets outside metadata listing', () => {
    const value = session([doc('a')]);
    const invalid = [
        null, {}, { turn: value.turn }, { turn: value.turn, query: 1 },
        { turn: value.turn, query: ' '.repeat(2) }, { turn: value.turn, query: 'x'.repeat(4097) },
        { turn: value.turn, query: '#1', offset: 0 }, { turn: value.turn, query: '*', offset: -1 },
        { turn: value.turn, query: '*', offset: 0.5 }, { turn: value.turn, query: '*', offset: '0' },
        { turn: value.turn, query: '#1', extra: true },
    ];
    for (const args of invalid) rejects(() => executeQuery(value, args, count), 'INVALID_ARGUMENTS');
    assert.equal(value.calls, 0);
    assert.equal(value.selected.size, 0);
});

test('listing spends the shared call quota and replay does not spend it again', () => {
    const value = session([doc('a')], { maxCalls: 1 });
    const text = list(value, 0, 'metadata');
    const result = JSON.parse(text);
    assert.equal(result.stop, true);
    assert.equal(result.stopReason, 'call-limit');
    assert.equal(value.selected.size, 0);
    assert.equal(value.calls, 1);
    const tokens = value.tokens;
    assert.equal(list(value, undefined, 'metadata'), text);
    assert.equal(value.tokens, tokens);
    rejects(() => list(value, 1, 'metadata'), 'REPLAY_CONFLICT');
    rejects(() => run(value, '#1'), 'CALL_LIMIT');
});

test('an unfittable result is an explicit token error with no partial accounting', () => {
    const value = session([doc('a', 'Long evidence '.repeat(200))]);
    value.tokens = value.limits.maxTokens - 1;
    const used = value.tokens;
    rejects(() => run(value, '#1'), 'TOKEN_BUDGET_EXHAUSTED');
    rejects(() => list(value, 0), 'TOKEN_BUDGET_EXHAUSTED');
    assert.equal(value.tokens, used);
    assert.equal(value.calls, 0);
    assert.equal(value.selected.size, 0);
    assert.equal(value.responses.size, 0);
});

test('final partial evidence carries stop metadata within the cap and later attempts are explicit errors', () => {
    const value = session([doc('a', 'Long evidence 한국어 😀 '.repeat(3000))], { maxTokens: 4000, maxCalls: 10 });
    const before = value.tokens;
    const text = run(value, '#1', 'partial');
    const result = JSON.parse(text);
    assert.equal(result.documents[0].partial, true);
    assert.equal(result.stop, true);
    assert.equal(result.stopReason, 'token-limit');
    assert.equal(value.tokens, before + count(text));
    assert.ok(value.tokens <= value.limits.maxTokens);
    assert.equal(run(value, '#1', 'partial'), text);
    rejects(() => run(value, '#1', 'later'), 'TOKEN_BUDGET_EXHAUSTED');
});

test('sessions snapshot their documents, scope and limits without cross-chat deduplication', () => {
    const source = doc('a', 'Original private evidence.');
    const scope = { chatId: 'chat-a' };
    const value = createSession({ turn: 'snapshot', key: 'a', scope, documents: [source],
        messages: [], settings: DEFAULT_SETTINGS }, count);
    value.status = 'active';
    source.content = 'Changed later.';
    source.aliases.push('Changed alias');
    scope.chatId = 'chat-b';
    assert.equal(value.scope.chatId, 'chat-a');
    assert.ok(!value.entries[0].aliases.includes('Changed alias'));
    assert.equal(JSON.parse(run(value, '#1')).documents[0].content, 'Original private evidence.');
    const other = session([doc('a', 'Other chat evidence.')]);
    assert.equal(JSON.parse(run(other, '#1')).documents[0].content, 'Other chat evidence.');
});

test('original titles and stable numbers work without inventing transliteration matches', () => {
    const value = session([doc('kinuhata', '窒素を操る能力者。', { title: '絹旗最愛', aliases: ['絹旗'] })],
        { maxCalls: 5 });
    assert.equal(JSON.parse(run(value, 'kinuhata saiai')).status, 'no-match');
    const metadata = JSON.parse(list(value)).catalogue[0];
    assert.equal(metadata.title, '絹旗最愛');
    assert.deepEqual(metadata.aliases, ['絹旗']);
    assert.equal(JSON.parse(run(value, `#${metadata.id}`)).documents[0].title, '絹旗最愛');
    assert.equal(JSON.parse(run(session([doc('original', '窒素を操る能力者。', {
        title: '絹旗最愛', aliases: ['絹旗'],
    })]), '絹旗最愛')).documents[0].content, '窒素を操る能力者。');
});

test('body and metadata overhead cannot turn an unfittable match into an empty success', () => {
    const value = session([doc('a', 'Long evidence '.repeat(100), {
        title: 'Very expensive title '.repeat(100), aliases: ['Costly alias '.repeat(100)],
    })]);
    const minimal = JSON.stringify({
        status: 'no-match', documents: [], skipped: [], callsLeft: 2, documentsLeft: 16,
        stop: true, stopReason: 'token-limit',
    });
    value.tokens = value.limits.maxTokens - count(minimal) - 5;
    rejects(() => run(value, '#1'), 'TOKEN_BUDGET_EXHAUSTED');
    rejects(() => list(value), 'TOKEN_BUDGET_EXHAUSTED');
    assert.equal(value.calls, 0);
    assert.equal(value.selected.size, 0);
});
