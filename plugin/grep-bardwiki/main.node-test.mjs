import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { get_encoding } from '@dqbd/tiktoken';
import { startGrepBardWiki } from './main.js';
import { requestMarkers } from './core.js';

const encoder = get_encoding('cl100k_base');
after(() => encoder.free());
const count = text => encoder.encode(text, [], []).length;
const deferred = () => {
    let resolve;
    const promise = new Promise(yes => { resolve = yes; });
    return { promise, resolve };
};
async function fixture(t, overrides = {}) {
    const data = new Map();
    let sequence = 0;
    const chats = [
        { id: 'chat-a', message: [{ role: 'user', data: 'Alice?', chatId: 'a-user' }] },
        { id: 'chat-b', message: [{ role: 'user', data: 'Bob?', chatId: 'b-user' }] },
    ];
    const state = { chatIndex: 0, characterIndex: 0, chats, data, removals: [], documentsRead: 0, clock: 1000 };
    const api = {
        async getLocalPluginStorage() { return { getItem: key => data.get(key), setItem: (key, value) => data.set(key, structuredClone(value)) }; },
        async getCurrentCharacterIndex() { return state.characterIndex; },
        async getCurrentChatIndex() { return state.chatIndex; },
        async getChatFromIndex(characterIndex, chatIndex) { return structuredClone(chats[chatIndex]); },
        bardWiki: { async getDocuments() {
            state.documentsRead++;
            const who = state.chatIndex === 0 ? 'Alice' : 'Bob';
            return [1, 2, 3, 4].map(id => ({ id: `${who}-${id}`, title: `${who} ${id}`, aliases: [who],
                relativePath: `${who}/${id}.md`, content: `${who} evidence number ${id}.`, type: 'character', status: 'active', contextMode: 'auto' }));
        } },
        async requestPluginPermission() { return true; },
        async addRisuReplacer(type, callback) { state.capture = callback; },
        async removeRisuReplacer(type, callback) { state.removals.push('replacer'); },
        async addRisuChatListener(type, callback) { state.output = callback; },
        async removeRisuChatListener(type, callback) { state.removals.push('output'); },
        async onUnload(callback) { state.unload = callback; },
    };
    Object.assign(api, overrides.api);
    const plugin = await startGrepBardWiki(api, {
        now: () => state.clock, makeId: () => `turn-${++sequence}`,
        loadTokenizer: async () => ({ count, dispose() { state.tokenizerDisposed = true; } }),
        createBridge: (host, callbacks) => {
            state.hooks = callbacks;
            callbacks.onStatus({ state: 'connected', message: 'Registered' });
            return { ready: Promise.resolve(true), async reconnect() { return true; }, async dispose() { state.bridgeDisposed = true; } };
        },
        registerSettings: async (host, controller) => {
            state.controller = controller;
            if (overrides.uiError) throw new Error('UI registration failed');
            return { async dispose() { state.uiDisposed = true; } };
        },
    });
    t.after(() => plugin.dispose());
    state.plugin = plugin;
    state.api = api;
    state.messages = () => [{ role: 'system', content: 'Character and lore.' },
        { role: 'user', content: chats[state.chatIndex].message[0].data, memo: chats[state.chatIndex].message[0].chatId }];
    state.prepare = async (messages = state.messages()) => {
        const captured = await state.capture(messages, 'model');
        const turn = requestMarkers(captured)[0];
        const prompt = await state.hooks.preHook(captured, { source: 'risuai', callId: `hook-${turn}` });
        return { turn, prompt, captured };
    };
    state.call = (turn, query, callId = `call-${++sequence}`) => state.hooks.onTool({ turn, query }, { callId });
    return state;
}

test('captures matching message provenance, injects catalogue and returns only the bound wiki', async t => {
    const f = await fixture(t);
    const prepared = await f.prepare();
    assert.ok(prepared.prompt[0].content.includes('Alice'));
    assert.ok(!prepared.prompt[0].content.includes('evidence number'));
    assert.equal(prepared.prompt.at(-1).memo, 'a-user');
    assert.equal(JSON.parse(await f.call(prepared.turn, '#1')).documents[0].content, 'Alice evidence number 1.');
    const report = JSON.parse(f.controller.exportDebug());
    assert.equal(report.sessions[0].documents, 1);
    assert.ok(!JSON.stringify(report).includes('Alice evidence number 1.'));
});

test('tab switches and concurrent chats use independent immutable snapshots and quotas', async t => {
    const f = await fixture(t);
    const alice = await f.prepare();
    f.chatIndex = 1;
    const bob = await f.prepare();
    assert.notEqual(alice.turn, bob.turn);
    const results = await Promise.all([f.call(alice.turn, '#1'), f.call(bob.turn, '#1')]);
    assert.equal(JSON.parse(results[0]).documents[0].content, 'Alice evidence number 1.');
    assert.equal(JSON.parse(results[1]).documents[0].content, 'Bob evidence number 1.');
    assert.equal(f.documentsRead, 2);
});

test('wrong selected chat, provenance-free auxiliary calls and non-main modes never attach a wiki', async t => {
    const f = await fixture(t);
    const original = f.messages();
    f.chatIndex = 1;
    assert.equal(await f.capture(original, 'model'), original);
    const auxiliary = [{ role: 'user', content: 'Analyze a wiki.' }];
    assert.equal(await f.capture(auxiliary, 'model'), auxiliary);
    const memoryMessages = f.messages();
    assert.equal(await f.capture(memoryMessages, 'memory'), memoryMessages);
});

test('scope switching while documents load discards the snapshot without injecting another chat', async t => {
    const f = await fixture(t);
    const gate = deferred();
    const readDocuments = f.api.bardWiki.getDocuments;
    f.api.bardWiki.getDocuments = async () => { const docs = await readDocuments(); await gate.promise; return docs; };
    const original = f.messages();
    const request = f.capture(original, 'model');
    await new Promise(resolve => setImmediate(resolve));
    f.chatIndex = 1;
    gate.resolve();
    assert.equal(await request, original);
    assert.equal(f.controller.getSnapshot().sessions.length, 0);
    assert.ok(f.controller.getSnapshot().events.some(event => event.event === 'scope-changed-during-capture'));
});

test('retry/fallback and duplicate captures share quotas; committed output permits a fresh generation', async t => {
    const f = await fixture(t);
    const original = f.messages();
    const [a, b] = await Promise.all([f.prepare(original), f.prepare(original)]);
    assert.equal(a.turn, b.turn);
    assert.equal(f.documentsRead, 1);
    await f.call(a.turn, '#1');
    const retried = await f.prepare(original);
    assert.equal(retried.turn, a.turn);
    assert.deepEqual(JSON.parse(await f.call(retried.turn, '#1')).documents, []);
    const markedAgain = await f.capture(a.captured, 'model');
    assert.equal(markedAgain, a.captured);
    await f.output({ chat: f.chats[0] });
    assert.equal(await f.call(a.turn, '#2'), '');
    const next = await f.prepare(original);
    assert.notEqual(next.turn, a.turn);
    assert.equal(JSON.parse(await f.call(next.turn, '#1')).documents.length, 1);
});

test('settings persist and apply to next request, not an in-flight request', async t => {
    const f = await fixture(t);
    const initial = await f.prepare();
    await f.controller.saveSettings({ enabled: true, maxTokens: 4000, maxDocuments: 1, maxCalls: 1, debug: false });
    assert.equal(JSON.parse(await f.call(initial.turn, '#1 #2')).documents.length, 2);
    f.chatIndex = 1;
    const changed = await f.prepare();
    const result = JSON.parse(await f.call(changed.turn, '#1 #2'));
    assert.equal(result.documents.length, 1);
    assert.equal(result.stop, true);
    assert.equal(await f.call(changed.turn, '#3'), '');
    assert.equal([...f.data.values()][0].maxTokens, 4000);
    await assert.rejects(f.controller.saveSettings({ maxCalls: -1 }), /maxCalls/);
    assert.equal(f.controller.getSnapshot().settings.maxCalls, 1);
});

test('disabling affects only future requests and existing snapshots keep their original allowance', async t => {
    const f = await fixture(t);
    const current = await f.prepare();
    await f.controller.saveSettings({ ...f.controller.getSnapshot().settings, enabled: false });
    assert.equal(JSON.parse(await f.call(current.turn, '#1')).documents.length, 1);
    const original = f.messages();
    assert.equal(await f.capture(original, 'model'), original);
});

test('failed wiki reads leave the ordinary prompt intact and report the failure', async t => {
    const f = await fixture(t);
    f.api.bardWiki.getDocuments = async () => { throw new Error('wiki storage unavailable'); };
    const original = f.messages();
    assert.equal(await f.capture(original, 'model'), original);
    assert.ok(f.controller.getSnapshot().events.some(event => event.event === 'capture-failed'));
});

test('expiry, missing PM hook and foreign turn codes cannot read a snapshot', async t => {
    const f = await fixture(t);
    const marked = await f.capture(f.messages(), 'model');
    const turn = requestMarkers(marked)[0];
    assert.equal(await f.call(turn, '#1'), '');
    assert.equal(await f.call('foreign', '#1'), '');
    f.clock += 16 * 60_000;
    const processed = await f.hooks.preHook(marked, { source: 'risuai' });
    assert.equal(requestMarkers(processed).length, 0);
    assert.equal(await f.call(turn, '#1'), '');
});

test('permission denial remains diagnosable and unloading removes hooks and tokenizer', async t => {
    const denied = await fixture(t, { api: { async requestPluginPermission() { return false; } } });
    assert.equal(denied.capture, undefined);
    assert.ok(denied.controller.getSnapshot().events.some(event => event.event === 'request-hook-permission-denied'));
    const f = await fixture(t);
    await f.prepare();
    await f.plugin.dispose();
    assert.deepEqual(f.removals, ['replacer', 'output']);
    assert.ok(f.bridgeDisposed && f.uiDisposed && f.tokenizerDisposed);
    assert.equal(await f.call('turn-1', '#1'), '');
});
