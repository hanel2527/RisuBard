import test from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { registerSettings } from './settings.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
};
const defaults = () => ({
    settings: { enabled: true, maxTokens: 30000, maxDocuments: 16, maxCalls: 3, debug: false },
    connection: { state: 'connected', message: 'Registered' },
    sessions: [{
        turn: 'request-one', chatId: 'private-chat-id', createdAt: 1735689600000, status: 'active',
        calls: 1, maxCalls: 3, documents: 2, maxDocuments: 16, tokens: 400, maxTokens: 30000,
        catalogDocuments: 12, totalDocuments: 20, excludedDocuments: 3,
    }],
    events: [],
});

async function fixture(t, { snapshot = defaults(), save, reconnect, register, show, unregister, report } = {}) {
    const window = new Window({ url: 'https://plugin.invalid/' });
    const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', { configurable: true, value: window.document });
    const listeners = new Set();
    const state = {
        snapshot, saved: [], shown: 0, hidden: 0, removed: [], reconnects: 0,
        subscriptions: 0, unsubscriptions: 0, blobs: [], downloads: [], revoked: [], clears: 0,
    };
    const publish = () => {
        for (const listener of listeners) listener(state.snapshot);
    };
    state.publish = publish;
    window.URL.createObjectURL = blob => { state.blobs.push(blob); return `blob:report-${state.blobs.length}`; };
    window.URL.revokeObjectURL = url => { state.revoked.push(url); };
    window.HTMLAnchorElement.prototype.click = function () {
        state.downloads.push({ href: this.href, filename: this.download });
    };
    const api = {
        async registerSetting(...args) {
            state.registration = args;
            await register?.(...args);
            return { id: 'registered-settings' };
        },
        async unregisterUIPart(id) { state.removed.push(id); await unregister?.(); },
        async showContainer(mode) { assert.equal(mode, 'fullscreen'); state.shown++; await show?.(); },
        async hideContainer() { state.hidden++; },
    };
    const controller = {
        getSnapshot: () => state.snapshot,
        subscribe(listener) {
            state.subscriptions++;
            listeners.add(listener);
            return () => { state.unsubscriptions++; listeners.delete(listener); };
        },
        async saveSettings(next) {
            state.saved.push(next);
            if (save) await save(next);
            else for (const key of ['maxTokens', 'maxDocuments', 'maxCalls']) {
                if (!Number.isSafeInteger(next[key]) || next[key] < 1) throw new Error(`${key}: 양의 정수를 입력하세요.`);
            }
            state.snapshot = { ...state.snapshot, settings: { ...next } };
            publish();
        },
        async reconnect() {
            state.reconnects++;
            const result = reconnect ? await reconnect() : true;
            state.snapshot = { ...state.snapshot, connection: { state: result ? 'connected' : 'error', message: 'registration status' } };
            publish();
            return result;
        },
        clearLogs() {
            state.clears++;
            state.snapshot = { ...state.snapshot, events: [] };
            publish();
        },
        exportDebug: () => report ? report() : JSON.stringify(state.snapshot),
    };
    const restore = async () => {
        try { await state.ui?.dispose(); }
        finally {
            if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
            else delete globalThis.document;
            await window.happyDOM.close();
        }
    };
    t.after(restore);
    state.window = window;
    state.doc = window.document;
    state.controller = controller;
    state.create = async () => { state.ui = await registerSettings(api, controller); return state.ui; };
    state.field = name => state.doc.querySelector(`input[name="${name}"]`);
    state.edit = (name, value) => {
        const field = state.field(name);
        if (field.type === 'checkbox') field.checked = value;
        else field.value = String(value);
        field.dispatchEvent(new window.Event('input', { bubbles: true }));
    };
    state.button = text => [...state.doc.querySelectorAll('button')].find(button => button.textContent === text);
    state.status = () => state.doc.querySelector('.gbw-status').textContent;
    return state;
}

test('settings save numeric limits and booleans, announce next-request semantics, and retain frozen request budgets', async t => {
    const f = await fixture(t);
    await f.create();
    await f.ui.open();
    assert.equal(f.doc.querySelector('main').hidden, false);
    assert.equal(f.doc.activeElement, f.field('enabled'));
    assert.deepEqual(['maxTokens', 'maxDocuments', 'maxCalls'].map(name => f.field(name).value), ['30000', '16', '3']);
    for (const name of ['maxTokens', 'maxDocuments', 'maxCalls']) {
        const input = f.field(name);
        assert.equal(input.min, '1');
        assert.equal(input.step, '1');
        assert.ok(f.doc.querySelector(`label[for="${input.id}"]`));
        assert.equal(input.getAttribute('aria-describedby'), 'gbw-next-request');
    }
    assert.match(f.doc.querySelector('#gbw-next-request').textContent, /다음 요청/);
    f.edit('maxTokens', 12000);
    f.edit('maxDocuments', 8);
    f.edit('maxCalls', 2);
    f.edit('enabled', false);
    f.edit('debug', true);
    f.button('저장').click();
    await tick();
    assert.deepEqual(f.saved, [{ enabled: false, maxTokens: 12000, maxDocuments: 8, maxCalls: 2, debug: true }]);
    assert.match(f.status(), /다음 요청부터 적용/);
    assert.match(f.doc.querySelector('tbody').textContent, /400 \/ 30000/);
    assert.match(f.doc.querySelector('tbody').textContent, /1 \/ 3/);
    assert.match(f.doc.querySelector('tbody').textContent, /12 \/ 20/);
    assert.equal(f.doc.querySelector('tbody tr').lastElementChild.textContent, '3');
    assert.equal(f.field('enabled').checked, false);
    assert.equal(f.field('debug').checked, true);
});

test('background status updates preserve an unsaved draft and saving prevents duplicate persistence', async t => {
    const pending = deferred();
    const f = await fixture(t, { save: () => pending.promise });
    await f.create();
    await f.ui.open();
    f.edit('maxTokens', 9000);
    f.snapshot = { ...f.snapshot, connection: { state: 'connecting', message: 'waiting' } };
    f.publish();
    assert.equal(f.field('maxTokens').value, '9000');
    assert.match(f.doc.querySelector('#gbw-connection').textContent, /연결 중/);
    f.button('저장').click();
    assert.equal(f.button('저장').disabled, true);
    assert.equal(f.field('maxTokens').disabled, true);
    f.button('저장').click();
    assert.equal(f.saved.length, 1);
    pending.resolve();
    await tick();
    assert.equal(f.button('저장').disabled, false);
    assert.equal(f.field('maxTokens').disabled, false);
    assert.equal(f.field('maxTokens').value, '9000');
});

test('controller validation and persistence failures remain visible and preserve edits for retry', async t => {
    let fail = true;
    const f = await fixture(t, { save(next) {
        if (fail) throw new Error('저장소를 사용할 수 없습니다');
        assert.equal(next.maxDocuments, 7);
    } });
    await f.create();
    await f.ui.open();
    f.edit('maxDocuments', 7);
    f.button('저장').click();
    await tick();
    assert.match(f.status(), /저장하지 못했습니다.*저장소를 사용할 수 없습니다/);
    assert.equal(f.doc.querySelector('.gbw-status').dataset.error, 'true');
    assert.equal(f.field('maxDocuments').value, '7');
    assert.equal(f.snapshot.settings.maxDocuments, 16);
    assert.equal(f.button('저장').disabled, false);
    fail = false;
    f.button('저장').click();
    await tick();
    assert.equal(f.snapshot.settings.maxDocuments, 7);
    assert.equal(f.doc.querySelector('.gbw-status').dataset.error, 'false');
});

test('invalid positive-integer fields are passed to controller validation instead of silently clamped', async t => {
    const f = await fixture(t);
    await f.create();
    await f.ui.open();
    f.edit('maxCalls', 0);
    f.button('저장').click();
    await tick();
    assert.equal(f.saved[0].maxCalls, 0);
    assert.match(f.status(), /maxCalls: 양의 정수/);
    assert.equal(f.snapshot.settings.maxCalls, 3);
});

test('safe events and exported reports omit prompt, query, wiki, chat IDs, secrets, and arbitrary metadata', async t => {
    const snapshot = defaults();
    snapshot.connection.message = 'PRIVATE_CONNECTION_MESSAGE';
    snapshot.apiKey = 'PRIVATE_API_KEY';
    snapshot.prompt = 'PRIVATE_PROMPT';
    snapshot.sessions[0].body = 'PRIVATE_WIKI_BODY';
    snapshot.events = [{
        time: 1735689600000, level: 'info', event: 'retrieval.complete', tokens: 400,
        documents: 2, excludedDocuments: 3, query: 'PRIVATE_SEARCH', prompt: 'PRIVATE_PROMPT',
        apiKey: 'PRIVATE_API_KEY', document: { body: 'PRIVATE_WIKI_BODY' },
        message: '<img src=x onerror="throw 1">', arbitrary: 'PRIVATE_METADATA',
    }];
    const f = await fixture(t, { snapshot });
    await f.create();
    await f.ui.open();
    const events = f.doc.querySelector('#gbw-events').textContent;
    assert.match(events, /retrieval.complete/);
    assert.match(events, /"excludedDocuments":3/);
    assert.doesNotMatch(events, /PRIVATE_|<img/);
    assert.equal(f.doc.querySelector('img'), null);
    f.button('보고서 내보내기').click();
    await tick();
    assert.deepEqual(f.downloads, [{ href: 'blob:report-1', filename: 'grep-bardwiki-debug.json' }]);
    assert.equal(f.blobs[0].type, 'application/json');
    const text = await f.blobs[0].text();
    assert.doesNotMatch(text, /PRIVATE_|private-chat-id|request-one|<img/);
    const report = JSON.parse(text);
    assert.equal(report.connection.state, 'connected');
    assert.equal(report.sessions[0].maxTokens, 30000);
    assert.equal(report.events[0].event, 'retrieval.complete');
    assert.equal(report.events[0].tokens, 400);
    assert.equal(f.doc.querySelector('a[download]'), null);
    await f.ui.dispose();
    assert.deepEqual(f.revoked, ['blob:report-1']);
});

test('report generation failures show actionable feedback without creating a download', async t => {
    const f = await fixture(t, { report: () => { throw new Error('보고서를 만들 수 없습니다'); } });
    await f.create();
    await f.ui.open();
    f.button('보고서 내보내기').click();
    await tick();
    assert.match(f.status(), /보고서를 내보내지 못했습니다.*보고서를 만들 수 없습니다/);
    assert.equal(f.downloads.length, 0);
    assert.equal(f.doc.querySelector('.gbw-status').dataset.error, 'true');
});

test('reconnect failures recover, and clearing logs refreshes visible diagnostics', async t => {
    let fail = true;
    const snapshot = defaults();
    snapshot.events = [{ time: 1735689600000, level: 'warn', event: 'bridge.error', count: 1 }];
    const f = await fixture(t, { snapshot, reconnect: () => {
        if (fail) throw new Error('Provider Manager 응답 없음');
        return true;
    } });
    await f.create();
    await f.ui.open();
    f.button('다시 연결').click();
    await tick();
    assert.match(f.status(), /다시 연결하지 못했습니다.*Provider Manager 응답 없음/);
    assert.equal(f.button('다시 연결').disabled, false);
    fail = false;
    f.button('다시 연결').click();
    await tick();
    assert.equal(f.reconnects, 2);
    assert.match(f.status(), /모델별 토글도 확인/);
    f.button('기록 지우기').click();
    await tick();
    assert.equal(f.clears, 1);
    assert.match(f.doc.querySelector('#gbw-events').textContent, /기록된 이벤트가 없습니다/);
});

test('closing and reopening reloads saved settings, while disposal unregisters and removes listeners and UI', async t => {
    const f = await fixture(t);
    await f.create();
    assert.equal(f.registration[0], 'grep-bardwiki');
    assert.equal(f.registration[3], 'none');
    assert.equal(f.registration[4], 'grep-bardwiki:settings');
    assert.equal(typeof f.registration[1], 'function');
    await f.registration[1]();
    f.edit('maxCalls', 10);
    f.button('닫기').click();
    await tick();
    assert.equal(f.doc.querySelector('main').hidden, true);
    await f.ui.open();
    assert.equal(f.field('maxCalls').value, '3');
    const staleSave = f.button('저장');
    await Promise.all([f.ui.dispose(), f.ui.dispose()]);
    assert.equal(f.unsubscriptions, 1);
    assert.deepEqual(f.removed, ['registered-settings']);
    assert.equal(f.hidden, 2);
    assert.equal(f.doc.querySelector('main'), null);
    assert.equal(f.doc.querySelector('style'), null);
    staleSave.click();
    await f.ui.open();
    f.publish();
    await tick();
    assert.equal(f.saved.length, 0);
    assert.equal(f.shown, 2);
});

test('disposal waits for an in-flight show then hides it, without leaving an orphan container', async t => {
    const gate = deferred();
    const started = deferred();
    const f = await fixture(t, { show: async () => { started.resolve(); await gate.promise; } });
    await f.create();
    const opening = f.ui.open();
    await started.promise;
    const disposing = f.ui.dispose();
    gate.resolve();
    await Promise.all([opening, disposing]);
    assert.equal(f.hidden, 1);
    assert.equal(f.unsubscriptions, 1);
    assert.equal(f.doc.querySelector('main'), null);
});

test('settings registration failure releases the subscription and partial DOM', async t => {
    const f = await fixture(t, { register: () => { throw new Error('등록 권한 없음'); } });
    await assert.rejects(f.create(), /등록 권한 없음/);
    assert.equal(f.subscriptions, 1);
    assert.equal(f.unsubscriptions, 1);
    assert.equal(f.doc.querySelector('main'), null);
    assert.equal(f.doc.querySelector('style'), null);
    f.publish();
});

test('unregister failure still hides and removes the settings surface', async t => {
    const f = await fixture(t, { unregister: () => { throw new Error('host disconnected'); } });
    await f.create();
    await f.ui.open();
    await assert.rejects(f.ui.dispose(), /host disconnected/);
    assert.equal(f.hidden, 1);
    assert.equal(f.unsubscriptions, 1);
    assert.equal(f.doc.querySelector('main'), null);
    assert.equal(f.doc.querySelector('style'), null);
    // The cached disposal rejection was already observed; avoid awaiting it again in fixture cleanup.
    f.ui = null;
});

test('disposing while persistence is pending prevents a late save result from recreating settings UI', async t => {
    const pending = deferred();
    const f = await fixture(t, { save: () => pending.promise });
    await f.create();
    await f.ui.open();
    f.edit('maxTokens', 10000);
    f.button('저장').click();
    await f.ui.dispose();
    pending.resolve();
    await tick();
    assert.equal(f.snapshot.settings.maxTokens, 10000);
    assert.equal(f.doc.querySelector('main'), null);
    assert.equal(f.doc.querySelector('style'), null);
    assert.equal(f.unsubscriptions, 1);
    assert.equal(f.hidden, 1);
});

test('local diagnostics show selected documents and exclusion reasons without putting them in the shareable report', async t => {
    const snapshot = defaults();
    snapshot.events = [{
        time: 1735689600000, event: 'tool-result', query: 'Alice',
        result: [{ number: 2, title: 'Alice', partial: true, content: 'SECRET_BODY' }],
        skipped: [{ id: 1, reason: 'already-in-prompt' }],
    }];
    const f = await fixture(t, { snapshot });
    await f.create();
    const details = f.doc.querySelector('#gbw-local-details').textContent;
    assert.match(details, /Alice/);
    assert.match(details, /already-in-prompt/);
    assert.doesNotMatch(details, /SECRET_BODY/);
    f.button('보고서 내보내기').click();
    await tick();
    assert.doesNotMatch(await f.blobs[0].text(), /Alice|SECRET_BODY/);
});
